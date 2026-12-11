import type { App, CallerContext } from "@sifter/app";
import type { MailProvider } from "@sifter/gmail";
import { COMMAND_TAGS, SIFTER_COMMAND_HEADER, SIFTER_IMPORT_HEADER, SIFTER_KIND_HEADER } from "./commandIntake.js";
import { renderConsolidationPlan } from "./emailAdapter.js";
import { RecordTooLargeError } from "./firestoreStore.js";
import type { ReplyKind } from "./pushover.js";

/** The change ID of the import Sifter offers on its first run in an account, so planning it again finds the same plan. */
export const FIRST_IMPORT_ID = "first-run";

/** Whether the first import was offered in an account (its plan emailed, or the owner told why it can't be). */
export interface ImportOffers {
  wasOffered(account: string): Promise<boolean>;
  markOffered(account: string): Promise<void>;
  /** The backup files the first import made, if it got that far. */
  backupOf(account: string): Promise<string[] | undefined>;
  recordBackup(account: string, fileIds: readonly string[]): Promise<void>;
}

export interface FirstRunDependencies {
  mail: MailProvider;
  app: Pick<App, "planImport" | "backupFilters">;
  offers: ImportOffers;
  now: () => number;
  /** Tells the owner by Pushover that Sifter emailed, when the account has it (spec: Notifications). Never throws. */
  notify?: (kind: ReplyKind, text: string) => Promise<void>;
}

/**
 * The first run in an account (spec: Importing and consolidating existing
 * filters): backs up and takes over its filters, and emails the
 * consolidation plan to the command address, where a reply answers it.
 * Done once per account. The backup is made once and kept, and planning
 * again finds the same plan, so an offer cut short makes no second backup
 * (one that stopped after the email went sends the email again). A plan too large to keep is lasting: the owner is told
 * once, and it isn't tried again. Any other failure is thrown, and the next
 * run tries again.
 */
export async function offerFirstImport(deps: FirstRunDependencies, ctx: CallerContext): Promise<"offered" | "refused" | "expired" | "already"> {
  if (await deps.offers.wasOffered(ctx.account)) return "already";
  const to = commandAddress(ctx.account);
  let plan;
  try {
    // The backup is made once and kept: planning may be cut short (by the job's time limit, say) and tried again.
    let backupFileIds = await deps.offers.backupOf(ctx.account);
    if (!backupFileIds) {
      backupFileIds = (await deps.app.backupFilters(ctx)).fileIds;
      await deps.offers.recordBackup(ctx.account, backupFileIds);
    }
    plan = await deps.app.planImport(ctx, { changeId: FIRST_IMPORT_ID, backupFileIds });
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
      headers: { [SIFTER_COMMAND_HEADER]: FIRST_IMPORT_ID, [SIFTER_KIND_HEADER]: "import-refused" },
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
  const sent = await deps.mail.send({ ...message, to: [message.to] });
  // The command filter archives mail to the command address; the owner should see this.
  await deps.mail.showInInbox([sent.id]);
  await deps.notify?.(kind, message.text);
}

/** The account's own `+sift` address. */
function commandAddress(account: string): string {
  const at = account.lastIndexOf("@");
  return `${account.slice(0, at)}+${COMMAND_TAGS[0]}${account.slice(at)}`;
}
