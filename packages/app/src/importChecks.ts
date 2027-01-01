import { createHash } from "node:crypto";
import type { Criteria } from "@sifter/core";
import type { MailProvider } from "@sifter/gmail";
import type { ImportChecks, ImportPlanStore } from "./importPlanStore.js";
import { ImportUnfinishedError } from "./types.js";

const DAY = 24 * 60 * 60 * 1000;
/** A filter that matched no mail received in this long is unused. */
const UNUSED_AFTER_MS = 365 * DAY;
/** How long a result counts when mail was found: a filter that stopped matching is at worst called unused a month late. */
const FOUND_FOR_MS = 30 * DAY;
/** How long it counts when none was: it leads to a proposal to remove the filter, so no longer than a plan itself does. */
const NOT_FOUND_FOR_MS = 7 * DAY;
/** The results are saved after this many searches, so a run that is killed loses little. */
const SAVE_EVERY = 50;

interface CheckDependencies {
  mail: MailProvider;
  /** Where results are kept; without it, each call searches for everything. */
  plans: ImportPlanStore | undefined;
  now: () => number;
}

/** The key of a filter's result: filters with the same criteria share one search. */
export function checkKey(criteria: Criteria): string {
  return createHash("sha256").update(JSON.stringify(criteria)).digest("base64url").slice(0, 22);
}

/**
 * Whether each of `criteria` matches mail received in the last year, Spam and
 * Trash included, by checkKey. Results still good from an earlier call are
 * used again. Past `deadline` it saves what it has and stops with
 * ImportUnfinishedError.
 */
export async function checkForMail(deps: CheckDependencies, account: string, criteria: readonly Criteria[], deadline = Infinity): Promise<ImportChecks> {
  const wanted = new Map(criteria.map((c) => [checkKey(c), c]));
  const kept = Object.entries((await deps.plans?.getChecks(account)) ?? {});
  const fresh = (c: ImportChecks[string]) => deps.now() - c.at < (c.found ? FOUND_FOR_MS : NOT_FOUND_FOR_MS);
  const checks: ImportChecks = Object.fromEntries(kept.filter(([key, check]) => wanted.has(key) && fresh(check)));
  let unsaved = 0;
  const save = async () => {
    if (unsaved) await deps.plans?.saveChecks(account, checks);
    unsaved = 0;
  };
  try {
    for (const [key, one] of wanted) {
      if (checks[key]) continue;
      const at = deps.now();
      if (at >= deadline) throw new ImportUnfinishedError(`with ${Object.keys(checks).length} of ${wanted.size} filters checked for mail`);
      const { ids } = await deps.mail.search(one, { max: 1, receivedSince: at - UNUSED_AFTER_MS, includeSpamTrash: true });
      checks[key] = { at, found: ids.length > 0 };
      if (++unsaved >= SAVE_EVERY) await save();
    }
  } catch (error) {
    // Why it stopped matters more than a failed save, which only costs the next run some searches.
    await save().catch(() => undefined);
    throw error;
  }
  await save();
  return checks;
}
