import { readFile } from "node:fs/promises";
import { parseDeploymentContext, type DeploymentContext } from "@sifter/ai";
import { z } from "zod";
import type { OwnerConfig } from "./commandIntake.js";

/**
 * Where the settings file is: a Secret Manager secret mounted into Cloud Run
 * as a file (decision 57). It is fixed, so no environment variable chooses it.
 */
export const CONFIG_PATH = "/etc/sifter/config.json";
/** The Pub/Sub topic infra/Setup-GoogleCloud.ps1 creates for Gmail notifications. */
export const TOPIC_ID = "sifter-gmail";

/**
 * What Sifter needs to work on a mailbox: Gmail, its filters, and the Drive
 * files Sifter itself makes (the rules Sheet and filter backups). The owner
 * allows them by signing in, or the Workspace admin through domain-wide
 * delegation (docs/hosting-setup.md).
 */
export const MAILBOX_SCOPES = [
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/gmail.settings.basic",
  "https://www.googleapis.com/auth/drive.file",
] as const;

/** The settings file is missing something or holds something it shouldn't. */
export class ConfigError extends Error {
  constructor(readonly problem: string) {
    super(`The settings file isn't usable: ${problem}`);
    this.name = "ConfigError";
  }
}

// One plain ASCII address, so a pasted invisible character can't make an
// account silently never match, and no "+", since Sifter's own command
// addresses are the account's +sift and +sifter.
const ADDRESS = /^[A-Za-z0-9._%'-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
export const address = z
  .string()
  .max(320)
  .regex(ADDRESS, "must be one plain email address, without +")
  .transform((a) => a.toLowerCase());

export const projectId = z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/, "must be a Google Cloud project ID");

const Account = z
  .object({
    address,
    /** The owner's other addresses that send from this mailbox (send-as aliases). */
    aliases: z.array(address).max(20).optional(),
    /** The rules Sheet, made by Sifter in the account's own Drive. */
    spreadsheetId: z.string().regex(/^[A-Za-z0-9_-]{20,100}$/, "must be the ID from the Sheet's URL, not the URL").optional(),
    /** Pushover keys: a notification for each email Sifter sends this account (spec: Notifications). */
    pushover: z
      .object({
        userKey: z.string().regex(/^[A-Za-z0-9]{30}$/, "must be the 30-character Pushover user or group key"),
        appToken: z.string().regex(/^[A-Za-z0-9]{30}$/, "must be the 30-character Pushover application token"),
        /** Push verification codes from new mail. Default on. */
        codes: z.boolean().optional(),
        /** Push a note for each email Sifter puts in the inbox. Default off. */
        replies: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((account, ctx) => {
    const seen = new Set([account.address]);
    for (const [i, alias] of (account.aliases ?? []).entries()) {
      if (seen.has(alias)) ctx.addIssue({ code: "custom", path: ["aliases", i], message: "repeats an address of this account" });
      seen.add(alias);
    }
  });

const Settings = z
  .object({
    /** The Google Cloud project: Firestore and Vertex AI live there. */
    projectId,
    /** The Firestore database. Default "(default)". */
    firestoreDatabase: z.string().regex(/^[a-z][a-z0-9-]{2,61}[a-z0-9]$/).optional(),
    ai: z
      .object({
        provider: z.enum(["gemini", "claude"]),
        model: z.string().regex(/^[a-z0-9][a-z0-9.@_-]{0,99}$/, "must be a Vertex AI model ID"),
        /** The Vertex AI location, such as "us-central1" or "global". */
        location: z.string().regex(/^(global|[a-z]+-[a-z]+\d+)$/, "must be a Vertex AI location"),
      })
      .strict(),
    /** What the AI is told about the deployment (accounts, organizations, common senders). */
    context: z.unknown().optional(),
    /** The key for rewrite rules' hashes (spec: Rewrite rules), made at random; without it, no rewrite rule can be turned on. */
    rewriteKey: z.string().regex(/^[A-Za-z0-9+/=_-]{43,200}$/, "must be at least 32 random bytes in base64").optional(),
    accounts: z.array(Account).max(50),
  })
  .strict()
  .superRefine((settings, ctx) => {
    const seen = new Set<string>();
    for (const [i, account] of settings.accounts.entries()) {
      if (seen.has(account.address)) ctx.addIssue({ code: "custom", path: ["accounts", i, "address"], message: "is listed twice" });
      seen.add(account.address);
    }
  });

export interface AccountSettings {
  address: string;
  aliases: string[];
  spreadsheetId?: string;
  pushover?: { userKey: string; appToken: string; codes: boolean; replies: boolean };
}

export interface SifterConfig {
  projectId: string;
  firestoreDatabase?: string;
  ai: { provider: "gemini" | "claude"; model: string; location: string };
  context?: DeploymentContext;
  rewriteKey?: string;
  accounts: AccountSettings[];
  /** The Pub/Sub topic Gmail pushes notifications to. */
  topicName: string;
}

/** Reads JSON text in the form of `schema`. An error names where the problem is but never quotes the text. */
export function parseSettings<T extends z.ZodType>(schema: T, text: string): z.output<T> {
  let value: unknown;
  try {
    // A byte order mark, as Windows editors write, isn't part of the JSON.
    value = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new ConfigError("it isn't valid JSON.");
  }
  const result = schema.safeParse(value);
  if (!result.success) {
    const problems = result.error.issues.slice(0, 5).map((issue) => `${issue.path.join(".") || "(top)"}: ${safeMessage(issue)}`);
    throw new ConfigError(problems.join("; "));
  }
  return result.data;
}

/**
 * Reads the settings file's text. An error names where the problem is but
 * never quotes the file, which holds the owner's addresses.
 */
export function parseConfig(text: string): SifterConfig {
  const settings = parseSettings(Settings, text);
  let context: DeploymentContext | undefined;
  if (settings.context !== undefined) {
    try {
      context = parseDeploymentContext(settings.context);
    } catch (error) {
      // The size message is safe; a zod error would quote values.
      throw new ConfigError(error instanceof z.ZodError ? "context: doesn't match the deployment context's form." : `context: ${(error as Error).message}`);
    }
  }
  return {
    projectId: settings.projectId,
    ...(settings.firestoreDatabase === undefined ? {} : { firestoreDatabase: settings.firestoreDatabase }),
    ai: settings.ai,
    ...(context === undefined ? {} : { context }),
    ...(settings.rewriteKey === undefined ? {} : { rewriteKey: settings.rewriteKey }),
    accounts: settings.accounts.map((a) => ({
      address: a.address,
      aliases: a.aliases ?? [],
      ...(a.spreadsheetId === undefined ? {} : { spreadsheetId: a.spreadsheetId }),
      ...(a.pushover === undefined ? {} : { pushover: { userKey: a.pushover.userKey, appToken: a.pushover.appToken, codes: a.pushover.codes ?? true, replies: a.pushover.replies ?? false } }),
    })),
    topicName: `projects/${settings.projectId}/topics/${TOPIC_ID}`,
  };
}

/**
 * Reads the settings file. Without one, Sifter manages no accounts and the
 * result is undefined; any other failure is an error, so a broken file stops
 * the service rather than leaving it running without its accounts.
 */
export async function loadConfig(read: (path: string) => Promise<string> = (path) => readFile(path, "utf8")): Promise<SifterConfig | undefined> {
  let text: string;
  try {
    text = await read(CONFIG_PATH);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  return parseConfig(text);
}

/** The owner's own addresses for an account, or undefined when Sifter doesn't manage it. */
export function ownerFor(config: Pick<SifterConfig, "accounts">, account: string): OwnerConfig | undefined {
  const found = config.accounts.find((a) => a.address === account.toLowerCase());
  return found && { addresses: [found.address, ...found.aliases] };
}

/** zod's own messages for type and format issues never quote the input; custom ones are ours. */
function safeMessage(issue: z.core.$ZodIssue): string {
  // A field name is shown only when it is a plain word, so a misplaced address isn't.
  if (issue.code === "unrecognized_keys") return `unknown field ${issue.keys.map((k) => (/^[A-Za-z]{1,40}$/.test(k) ? JSON.stringify(k) : "(not shown)")).join(", ")}`;
  if (issue.code === "invalid_value") return "isn't one of the allowed values";
  return issue.message;
}
