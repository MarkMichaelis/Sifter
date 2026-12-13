/**
 * Imports Sifter's anonymized newsletter fixtures into a Gmail test mailbox,
 * so previews, filters and Sifter-enforced rules can be tried on realistic
 * headers (issue #104).
 *
 *   node scripts/seed-test-mail.ts <project-id> <test-account>
 *
 * - Uses Gmail's messages.import: nothing is sent, and no mail is forwarded.
 * - Signs in as the mailbox through Sifter's own domain-wide delegation: the
 *   gcloud account running it signs a JWT as the runtime service account,
 *   so it needs the Service Account Token Creator role on that account.
 * - Safe to run again: a message already in the mailbox is skipped.
 * - Refuses a mailbox with more mail than a new test account would have.
 * - Never prompts.
 */
import { execFile } from "node:child_process";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

const FIXTURES = fileURLToPath(new URL("../tests/fixtures/newsletter-headers/", import.meta.url));
const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
/** Mail besides the fixtures a new test account may already hold (welcome mail, Sifter's own replies). */
export const MAX_OTHER_MAIL = 50;
/** Only Gmail; importing needs no more. */
const SCOPE = "https://www.googleapis.com/auth/gmail.modify";
const BODY = "Test message imported by Sifter's seed script. Only its headers matter.";

export interface SeedMessage {
  /** The Message-ID without angle brackets, used to find it again. */
  messageId: string;
  /** The whole message, base64url, as Gmail's import takes it. */
  raw: string;
}

/** The group the fixtures' "via group" mail came through, in the test account's domain. */
export function groupAddressFor(account: string): string {
  const [local, domain] = account.toLowerCase().split("@");
  return `${local}-group@${domain}`;
}

/**
 * The fixtures, with the owner's placeholder addresses replaced by the test
 * account and its group, and a short plain-text body.
 */
export function buildSeedMessages(account: string, dir = FIXTURES): SeedMessage[] {
  const owner = account.toLowerCase();
  const group = groupAddressFor(owner);
  return readdirSync(dir)
    .filter((f) => f.endsWith(".headers.eml"))
    .sort()
    .map((file) => {
      const headers = readFileSync(`${dir}${file}`, "utf8")
        .replace(/\r?\n/g, "\r\n")
        .trimEnd()
        // Function replacements, so a "$" in an address is taken literally.
        .replace(/user@example\.com/gi, () => owner)
        .replace(/group@example\.com/gi, () => group)
        .replace(/<group\.example\.com>/gi, () => `<${group.replace("@", ".")}>`);
      const messageId = /^Message-ID:\s*<([^>]+)>/im.exec(headers)?.[1];
      if (!messageId) throw new Error(`${file} has no Message-ID.`);
      const withType = /^Content-Type:/im.test(headers) ? headers : `${headers}\r\nContent-Type: text/plain; charset=UTF-8`;
      return { messageId, raw: Buffer.from(`${withType}\r\n\r\n${BODY}\r\n`, "utf8").toString("base64url") };
    });
}

export interface SeedOptions {
  account: string;
  /** An access token for the mailbox. */
  getToken(): Promise<string>;
  messages: SeedMessage[];
  fetch?: typeof fetch;
  log?: (line: string) => void;
}

/** Imports each message not already in the mailbox. */
export async function seedTestMail(options: SeedOptions): Promise<{ imported: number; skipped: number }> {
  const fetchFn = options.fetch ?? fetch;
  const log = options.log ?? ((line: string) => console.log(line));
  const token = await options.getToken();
  async function gmail<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (init.body !== undefined) headers["content-type"] = "application/json";
    const response = await fetchFn(`${GMAIL}${path}`, { ...init, headers });
    if (!response.ok) throw new Error(`Gmail ${init.method ?? "GET"} ${path.split("?")[0]} failed (${response.status}): ${(await response.text()).slice(0, 200)}`);
    return (await response.json()) as T;
  }

  const profile = await gmail<{ messagesTotal?: number }>("/profile");
  // Without a count, assume the worst.
  if (typeof profile.messagesTotal !== "number" || profile.messagesTotal > options.messages.length + MAX_OTHER_MAIL) {
    throw new Error(`${options.account} holds ${profile.messagesTotal ?? "an unknown number of"} messages, so it doesn't look like a test account. Nothing was imported.`);
  }
  let imported = 0;
  let skipped = 0;
  for (const message of options.messages) {
    const found = await gmail<{ messages?: unknown[] }>(`/messages?includeSpamTrash=true&q=${encodeURIComponent(`rfc822msgid:${message.messageId}`)}`);
    if (found.messages?.length) {
      skipped++;
      continue;
    }
    await gmail("/messages/import?internalDateSource=dateHeader&neverMarkSpam=true", {
      method: "POST",
      body: JSON.stringify({ raw: message.raw, labelIds: ["INBOX", "UNREAD"] }),
    });
    imported++;
  }
  log(`Imported ${imported} messages into ${options.account}; ${skipped} were already there.`);
  return { imported, skipped };
}

/**
 * A token for the mailbox through domain-wide delegation: the gcloud account
 * signs the JWT as the runtime service account (IAM Credentials signJwt).
 */
export async function delegatedToken(projectId: string, account: string, scope: string = SCOPE): Promise<string> {
  const { stdout } = await promisify(execFile)("gcloud", ["auth", "print-access-token"], { shell: process.platform === "win32" }).catch((error: { code?: unknown; stderr?: string }) => {
    if (error.code === "ENOENT") throw new Error("gcloud isn't installed. Run this in Cloud Shell, or install the Google Cloud CLI.");
    throw new Error(`gcloud couldn't give an access token; run \`gcloud auth login\`. ${String(error.stderr ?? "").trim().slice(0, 200)}`);
  });
  const serviceAccount = `sifter-runtime@${projectId}.iam.gserviceaccount.com`;
  const iat = Math.floor(Date.now() / 1000);
  const payload = JSON.stringify({ iss: serviceAccount, sub: account, scope, aud: TOKEN_URL, iat, exp: iat + 3600 });
  const signed = await fetch(`https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${serviceAccount}:signJwt`, {
    method: "POST",
    headers: { authorization: `Bearer ${stdout.trim()}`, "content-type": "application/json" },
    body: JSON.stringify({ payload }),
  });
  if (!signed.ok) {
    const detail = (await signed.text()).slice(0, 200);
    if (signed.status === 403) {
      throw new Error(
        `Signing as ${serviceAccount} was refused. Your gcloud account needs the Service Account Token Creator role on it (it can take a minute to apply): ` +
          `gcloud iam service-accounts add-iam-policy-binding ${serviceAccount} --member user:<you> --role roles/iam.serviceAccountTokenCreator. ${detail}`,
      );
    }
    throw new Error(`Signing as ${serviceAccount} failed (${signed.status}); check the project ID. ${detail}`);
  }
  const { signedJwt } = (await signed.json()) as { signedJwt: string };
  const exchanged = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: signedJwt }).toString(),
  });
  if (!exchanged.ok) throw new Error(`Domain-wide delegation for ${account} was refused (${exchanged.status}): ${(await exchanged.text()).slice(0, 200)}`);
  return ((await exchanged.json()) as { access_token: string }).access_token;
}

async function main(args: string[]): Promise<void> {
  const [projectId, account] = args;
  if (!projectId || !account || args.length !== 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(account)) {
    throw new Error("Usage: node scripts/seed-test-mail.ts <project-id> <test-account>");
  }
  await seedTestMail({ account, getToken: () => delegatedToken(projectId, account), messages: buildSeedMessages(account) });
}

/** Whether this file is the one Node was asked to run, however its path was written (a symlink, say). */
export function isMain(moduleUrl: string, argv1: string | undefined): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(argv1);
  } catch {
    return false;
  }
}

if (isMain(import.meta.url, process.argv[1])) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
