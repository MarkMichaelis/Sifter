import { log as serviceLog } from "./server.js";

/** Pushover's message API (https://pushover.net/api). */
export const PUSHOVER_URL = "https://api.pushover.net/1/messages.json";
/** Says whether a user key is valid for an application, without sending anything (https://pushover.net/api#validate). */
export const PUSHOVER_VALIDATE_URL = "https://api.pushover.net/1/users/validate.json";
/** Pushover's limits on each field. */
const LIMITS = { title: 250, message: 1024, url: 512, urlTitle: 100 } as const;
/** Pushover asks clients to wait at least 5 seconds before retrying a server error. */
export const PUSHOVER_RETRY_MS = 5000;
/** How long one call may take, so a slow Pushover can't hold up the account's mail. */
export const PUSHOVER_TIMEOUT_MS = 10_000;

/** One notification: a title, Sifter's own words, and a link. */
export interface PushNote {
  title: string;
  message: string;
  url?: string;
  urlTitle?: string;
  /** Seconds until Pushover deletes the notification from the owner's devices. */
  ttl?: number;
}

/**
 * Sends a notification and says whether Pushover took it. Never throws: a
 * notification is a courtesy, and the email reply is what counts. A rule that
 * notifies reads the answer, so mail it would trash stays put when no push went out.
 */
export interface Notifier {
  /** `failed` is told why Pushover didn't take it, in words that are safe to show: never the keys or the text. */
  notify(note: PushNote, failed?: (reason: string) => void): Promise<boolean>;
}

export interface PushoverOptions {
  appToken: string;
  userKey: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  log?: typeof serviceLog;
}

/**
 * Sends notifications through Pushover (spec: Notifications, decision 66).
 * A refusal (4xx) isn't retried, as Pushover asks; a server error or no
 * answer is retried once after 5 seconds. Failures are logged by status and, for a
 * refusal, Pushover's own reasons, never with the keys or the text, and never thrown.
 */
export function createPushoverNotifier(options: PushoverOptions): Notifier {
  const fetchFn = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const log = options.log ?? serviceLog;
  return {
    async notify(note, failed) {
      const body = new URLSearchParams({
        token: options.appToken,
        user: options.userKey,
        title: cut(note.title, LIMITS.title),
        message: cut(note.message, LIMITS.message),
      });
      if (note.ttl !== undefined) body.set("ttl", String(Math.max(1, Math.floor(note.ttl))));
      if (note.url && note.url.length <= LIMITS.url) {
        body.set("url", note.url);
        if (note.urlTitle) body.set("url_title", cut(note.urlTitle, LIMITS.urlTitle));
      }
      for (let attempt = 1; ; attempt++) {
        let outcome: string;
        try {
          const response = await fetchFn(PUSHOVER_URL, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: body.toString(),
            signal: AbortSignal.timeout(PUSHOVER_TIMEOUT_MS),
          });
          if (response.status >= 400 && response.status < 500) {
            const errors = await refusalReasons(response, [options.appToken, options.userKey, ...[...body].flatMap(([field, value]) => (field === "ttl" ? [] : [value]))]);
            log("WARNING", "Pushover refused a notification; not retried.", { status: response.status, errors });
            failed?.(errors.join("; ") || `status ${response.status}`);
            return false;
          }
          // The answer isn't needed; dropping it frees the connection.
          await response.body?.cancel().catch(() => undefined);
          if (response.ok) return true;
          outcome = `status ${response.status}`;
        } catch (error) {
          outcome = error instanceof Error ? error.name : "error";
        }
        if (attempt >= 2) {
          log("WARNING", "Pushover didn't take a notification; dropped.", { outcome });
          failed?.(outcome);
          return false;
        }
        await sleep(PUSHOVER_RETRY_MS);
      }
    },
  };
}

/**
 * Asks Pushover whether it accepts an account's keys and logs the answer
 * (#197): keys it refuses would otherwise show only once a notification is
 * lost. Sends no notification and never throws.
 */
export async function checkPushoverKeys(account: string, options: Omit<PushoverOptions, "sleep">): Promise<void> {
  const fetchFn = options.fetch ?? fetch;
  const log = options.log ?? serviceLog;
  let outcome: string;
  try {
    const response = await fetchFn(PUSHOVER_VALIDATE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: options.appToken, user: options.userKey }).toString(),
      signal: AbortSignal.timeout(PUSHOVER_TIMEOUT_MS),
    });
    if (response.status >= 400 && response.status < 500) {
      log("ERROR", "Pushover refused the check of the account's keys; notifications may not arrive.", {
        account,
        status: response.status,
        errors: await refusalReasons(response, [options.appToken, options.userKey]),
      });
      return;
    }
    await response.body?.cancel().catch(() => undefined);
    if (response.ok) {
      log("INFO", "Pushover accepts the account's keys.", { account });
      return;
    }
    outcome = `status ${response.status}`;
  } catch (error) {
    outcome = error instanceof Error ? error.name : "error";
  }
  log("WARNING", "Couldn't check the account's Pushover keys.", { account, outcome });
}

/** Pushover's reasons for a refusal (its `errors` list), short, and without any of `secrets`; none when the answer has no such list. */
async function refusalReasons(response: Response, secrets: readonly string[]): Promise<string[]> {
  const answer = (await response.json().catch(() => undefined)) as { errors?: unknown } | null | undefined;
  if (!Array.isArray(answer?.errors)) return [];
  const reasons = answer.errors.filter((e): e is string => typeof e === "string").slice(0, 5);
  return reasons.map((reason) => cut(secrets.reduce((text, secret) => (secret ? text.replaceAll(secret, "[hidden]") : text), reason), 200));
}

/** Every kind of email Sifter sends the owner. */
export type ReplyKind =
  | "previewed" | "applied" | "undone" | "listed" | "rephrase" | "refused" | "asked"
  | "not-available" | "not-pending" | "waiting" | "too-late" | "failed" | "import-plan" | "import-refused" | "import-requested"
  | "rewrite-paused" | "rewrite-reapprove" | "rewrite-trial";

/** Sifter's own fixed words for each kind, so no text from anyone's email leaves Google. */
const MESSAGES: Record<ReplyKind, string> = {
  previewed: 'Your preview is ready. Reply "yes" in Gmail to apply it.',
  applied: 'Sifter applied your change. Reply "undo" in Gmail to reverse it.',
  undone: "Sifter undid the change.",
  listed: "Your rules are in Gmail.",
  rephrase: "Sifter couldn't read your command. Its question is in Gmail.",
  asked: "Sifter has a question about your command. Answer it in Gmail.",
  refused: "Sifter didn't make that change. The reason is in Gmail.",
  "not-available": "Sifter can't do that by email yet. Details are in Gmail.",
  "not-pending": "That change was already decided. Details are in Gmail.",
  waiting: "Your rule waits for the forwarding address to confirm. Details are in Gmail.",
  "too-late": "That change was already applied, so your reply wasn't used. Details are in Gmail.",
  failed: "Sifter couldn't finish your command. Details are in Gmail.",
  "import-plan": "Sifter has a plan for your existing Gmail filters. Answer it in Gmail.",
  "import-refused": "Sifter backed up and took over your Gmail filters. Details are in Gmail.",
  "import-requested": "Sifter will make a new plan for your Gmail filters. Details are in Gmail.",
  "rewrite-paused": "Sifter paused a rule that changes emails. The reason is in Gmail.",
  "rewrite-trial": "The trial of a rule that moves emails to Trash is over. Sifter's question is in Gmail.",
  "rewrite-reapprove": 'Sifter\'s code for one of your rules changed. Reply "yes" in Gmail to turn it on again.',
};

/**
 * The notification for one of Sifter's emails: the account, a fixed message
 * for its kind, and a link to the account's Gmail inbox, where the email is.
 * The email itself holds the results and their Gmail link; the push carries
 * none of its text, so nothing from anyone's email or the AI leaves Google.
 */
export function pushForReply(account: string, kind: ReplyKind): PushNote {
  return {
    title: `Sifter: ${account}`,
    message: MESSAGES[kind],
    url: `https://mail.google.com/mail/?authuser=${encodeURIComponent(account)}#inbox`,
    urlTitle: "Open Gmail",
  };
}

function cut(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}
