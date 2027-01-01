import { randomUUID } from "node:crypto";
import { ImportUnfinishedError, type App, type CallerContext } from "@sifter/app";
import type { MailProvider } from "@sifter/gmail";
import { COMMAND_TAGS, SIFTER_COMMAND_HEADER, SIFTER_IMPORT_HEADER, SIFTER_KIND_HEADER } from "./commandIntake.js";
import { renderConsolidationPlan } from "./emailAdapter.js";
import { RecordTooLargeError } from "./firestoreStore.js";
import type { ClaimResult } from "./notifications.js";
import type { ReplyKind } from "./pushover.js";
import { log, RetryLaterError } from "./server.js";

/** The change ID of the import Sifter offers on its first run in an account, so planning it again finds the same plan. */
export const FIRST_IMPORT_ID = "first-run";

/**
 * How long one attempt holds an account's first import: well past the daily
 * job's time limit, since an attempt whose request was given up on can still
 * be running, and short enough for the scheduler's later retries to take over
 * from one that died.
 */
export const FIRST_IMPORT_LEASE_MS = 10 * 60 * 1000;

/** Whether the first import was offered in an account (its plan emailed, or the owner told why it can't be), and who is working on it. */
export interface ImportOffers {
  /** Whether it was offered, and when an attempt last started. */
  status(account: string): Promise<{ offered: boolean; attemptedAt?: number }>;
  /** Claims the account for one attempt until `now + leaseMs`: "busy" while another holds it, "done" once offered. */
  claim(account: string, now: number, leaseMs: number): Promise<ClaimResult>;
  /** Ends the claim, unless another attempt has it by now. */
  release(account: string, token: string): Promise<void>;
  markOffered(account: string): Promise<void>;
  /** The backup files the first import made, if it got that far. */
  backupOf(account: string): Promise<string[] | undefined>;
  recordBackup(account: string, fileIds: readonly string[]): Promise<void>;
  /**
   * Opens an offered account for one more offer, whose plan gets the ID
   * `planId` and a backup of its own. Does nothing while an offer is already
   * due, or when `planId` was the last one asked for (the same request again).
   */
  requestPlan(account: string, planId: string): Promise<void>;
  /** The plan ID last asked for; undefined for the first offer. */
  requestedPlan(account: string): Promise<string | undefined>;
}

/** For tests; production keeps them in Firestore. */
export class InMemoryImportOffers implements ImportOffers {
  private readonly records = new Map<string, { offered?: true; attemptedAt?: number; claim?: { token: string; until: number }; backup?: string[]; planId?: string }>();

  async status(account: string): Promise<{ offered: boolean; attemptedAt?: number }> {
    const { offered, attemptedAt } = this.record(account);
    return { offered: offered === true, ...(attemptedAt === undefined ? {} : { attemptedAt }) };
  }

  async claim(account: string, now: number, leaseMs: number): Promise<ClaimResult> {
    const record = this.record(account);
    if (record.offered) return { status: "done" };
    if (record.claim && record.claim.until > now) return { status: "busy" };
    const token = randomUUID();
    record.claim = { token, until: now + leaseMs };
    record.attemptedAt = now;
    return { status: "claimed", token };
  }

  async release(account: string, token: string): Promise<void> {
    const record = this.record(account);
    if (record.claim?.token === token) delete record.claim;
  }

  async markOffered(account: string): Promise<void> {
    this.record(account).offered = true;
  }

  async backupOf(account: string): Promise<string[] | undefined> {
    return this.record(account).backup;
  }

  async recordBackup(account: string, fileIds: readonly string[]): Promise<void> {
    this.record(account).backup = [...fileIds];
  }

  async requestPlan(account: string, planId: string): Promise<void> {
    const record = this.record(account);
    if (!record.offered || record.planId === planId) return;
    delete record.offered;
    delete record.backup;
    record.planId = planId;
  }

  async requestedPlan(account: string): Promise<string | undefined> {
    return this.record(account).planId;
  }

  private record(account: string) {
    const key = account.toLowerCase();
    const record = this.records.get(key) ?? {};
    this.records.set(key, record);
    return record;
  }
}

export interface FirstRunDependencies {
  mail: MailProvider;
  app: Pick<App, "planImport" | "backupFilters" | "unfinishedImport">;
  offers: ImportOffers;
  now: () => number;
  /** When the job's time is over (epoch ms): past it no backup or email is started. */
  deadline: number;
  /** Tells the owner by Pushover that Sifter emailed, when the account has it (spec: Notifications). Never throws. */
  notify?: (kind: ReplyKind) => Promise<void>;
}

/**
 * The first run in an account (spec: Importing and consolidating existing
 * filters): backs up and takes over its filters, and emails the
 * consolidation plan to the command address, where a reply answers it.
 * Done once per account, and once more each time the owner asks for a new
 * plan (requestPlan), by one attempt at a time. What an attempt did is
 * kept: the backup, the filters taken over, the searches made and the plan.
 * So one that runs out of time (RetryLaterError) is finished by the next,
 * without a second backup (one that stopped after the email went sends the
 * email again). A plan too large to keep is lasting: the owner is told once,
 * and it isn't tried again. Any other failure is thrown, and the next run
 * tries again.
 */
export async function offerFirstImport(deps: FirstRunDependencies, ctx: CallerContext): Promise<"offered" | "refused" | "expired" | "already" | "waiting"> {
  checkTime(deps);
  const claim = await deps.offers.claim(ctx.account, deps.now(), FIRST_IMPORT_LEASE_MS);
  if (claim.status === "done") return "already";
  if (claim.status === "busy") throw new RetryLaterError("Another attempt is working on the first import.");
  try {
    return await planAndEmail(deps, ctx);
  } catch (error) {
    throw error instanceof ImportUnfinishedError ? new RetryLaterError(error.message) : error;
  } finally {
    await deps.offers.release(ctx.account, claim.token).catch((error: unknown) => {
      // The claim runs out by itself.
      log("WARNING", "Couldn't release the first import.", { account: ctx.account, error: error instanceof Error ? error.message : String(error) });
    });
  }
}

async function planAndEmail(deps: FirstRunDependencies, ctx: CallerContext): Promise<"offered" | "refused" | "expired" | "waiting"> {
  const to = commandAddress(ctx.account);
  const planId = (await deps.offers.requestedPlan(ctx.account)) ?? FIRST_IMPORT_ID;
  // Filters that a half-done apply or undo made so far would be taken for existing ones. The owner was told how to finish it; the offer stays due.
  if (await deps.app.unfinishedImport(ctx)) return "waiting";
  let plan;
  try {
    // The backup is made once and kept: planning may be cut short (by the job's time limit, say) and tried again.
    let backupFileIds = await deps.offers.backupOf(ctx.account);
    if (!backupFileIds) {
      checkTime(deps);
      backupFileIds = (await deps.app.backupFilters(ctx)).fileIds;
      await deps.offers.recordBackup(ctx.account, backupFileIds);
    }
    plan = await deps.app.planImport(ctx, { changeId: planId, backupFileIds, deadline: deps.deadline });
  } catch (error) {
    if (!(error instanceof RecordTooLargeError)) throw error;
    await send(deps, "import-refused", {
      to,
      subject: "Sifter: your existing Gmail filters",
      text: [
        "Sifter backed up your Gmail filters to your Drive (JSON, and Gmail's own XML you can import in Gmail's settings) and took them over as rules.",
        "",
        "You have too many filters for Sifter to keep a consolidation plan for them, so it won't propose one. Nothing else has changed, and your commands work as usual.",
      ].join("\n"),
      headers: { [SIFTER_COMMAND_HEADER]: planId, [SIFTER_KIND_HEADER]: "import-refused" },
    });
    await deps.offers.markOffered(ctx.account);
    return "refused";
  }
  // A plan the owner can no longer answer (sending failed until it expired) isn't sent; it isn't offered again either.
  if (plan.status !== "pending" || plan.expiresAt <= deps.now()) {
    await deps.offers.markOffered(ctx.account);
    return "expired";
  }
  await send(deps, "import-plan", {
    to,
    subject: "Sifter: your existing Gmail filters",
    text: renderConsolidationPlan(plan),
    headers: { [SIFTER_COMMAND_HEADER]: plan.id, [SIFTER_IMPORT_HEADER]: plan.id, [SIFTER_KIND_HEADER]: "import-plan" },
  });
  await deps.offers.markOffered(ctx.account);
  return "offered";
}

async function send(deps: FirstRunDependencies, kind: ReplyKind, message: { to: string; subject: string; text: string; headers: Record<string, string> }): Promise<void> {
  // An attempt whose request was given up on must not email after its retry did.
  checkTime(deps);
  const sent = await deps.mail.send({ ...message, to: [message.to] });
  // The command filter archives mail to the command address; the owner should see this.
  await deps.mail.showInInbox([sent.id]);
  await deps.notify?.(kind);
}

function checkTime(deps: FirstRunDependencies): void {
  if (deps.now() >= deps.deadline) throw new RetryLaterError("The daily job used its time budget; the first import waits for a retry.");
}

/** The account's own `+sift` address. */
function commandAddress(account: string): string {
  const at = account.lastIndexOf("@");
  return `${account.slice(0, at)}+${COMMAND_TAGS[0]}${account.slice(at)}`;
}
