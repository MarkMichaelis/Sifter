import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { createApp, InMemoryChangeStore, InMemoryImportPlanStore, InMemoryRuleStore, type BackupStore, type CallerContext, type ImportPlanStore } from "@sifter/app";
import { SIFTER_COMMAND_HEADER, SIFTER_IMPORT_HEADER, SIFTER_KIND_HEADER } from "../src/commandIntake.js";
import { renderConsolidationPlan } from "../src/emailAdapter.js";
import { RecordTooLargeError } from "../src/firestoreStore.js";
import { FIRST_IMPORT_ID, offerFirstImport, type ImportOffers } from "../src/firstRun.js";

const ACCOUNT = "user@example.com";
const ctx: CallerContext = { account: ACCOUNT, ownerAddresses: [ACCOUNT, "alias@example.com"], channel: "email" };
const NOW = Date.UTC(2026, 11, 7);

function setup(plans: ImportPlanStore = new InMemoryImportPlanStore()) {
  const mail = new FakeMailProvider(ACCOUNT);
  const saved: string[] = [];
  const backups: BackupStore = { save: async (_account, name) => (saved.push(name), `file-${saved.length}`) };
  const app = createApp({ mail, changes: new InMemoryChangeStore(), rules: new InMemoryRuleStore(), backups, importPlans: plans, now: () => NOW });
  const marked = new Set<string>();
  const backedUp = new Map<string, string[]>();
  const offers: ImportOffers = {
    wasOffered: async (account) => marked.has(account),
    markOffered: async (account) => void marked.add(account),
    backupOf: async (account) => backedUp.get(account),
    recordBackup: async (account, fileIds) => void backedUp.set(account, [...fileIds]),
  };
  const shown: string[] = [];
  const show = mail.showInInbox.bind(mail);
  mail.showInInbox = async (ids) => (shown.push(...ids), show(ids));
  mail.addExistingFilter({ criteria: { from: "a@one.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
  mail.addExistingFilter({ criteria: { from: "a@one.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
  return { mail, app, saved, plans, offers, marked, shown, deps: { mail, app, offers, now: () => NOW } };
}

describe("offering the first import", () => {
  it("tells the owner by Pushover once the plan email is in the inbox", async () => {
    const t = setup();
    const notes: Array<{ kind: string; shown: number }> = [];
    expect(await offerFirstImport({ ...t.deps, notify: async (kind) => void notes.push({ kind, shown: t.shown.length }) }, ctx)).toBe("offered");
    // Sent once the email is in the inbox, not before.
    expect(notes).toEqual([{ kind: "import-plan", shown: 1 }]);
  });

  it("plans the takeover once and emails the plan to the command address, in the inbox, for a reply to answer", async () => {
    const t = setup();
    expect(await offerFirstImport(t.deps, ctx)).toBe("offered");
    const plan = await t.plans.get(ACCOUNT, FIRST_IMPORT_ID);
    expect(plan?.status).toBe("pending");
    expect(t.mail.sent).toHaveLength(1);
    const sent = t.mail.sent[0]!;
    expect(sent.to).toEqual(["user+sift@example.com"]);
    expect(sent.text).toBe(renderConsolidationPlan(plan!));
    expect(sent.headers).toEqual({ [SIFTER_COMMAND_HEADER]: FIRST_IMPORT_ID, [SIFTER_IMPORT_HEADER]: FIRST_IMPORT_ID, [SIFTER_KIND_HEADER]: "import-plan" });
    // The command filter archives mail to the command address, so the plan is put back in the inbox.
    const stored = await t.mail.getMessage(t.shown[0]!, { headers: [SIFTER_IMPORT_HEADER] });
    expect(stored.headers).toEqual([{ name: SIFTER_IMPORT_HEADER, value: FIRST_IMPORT_ID }]);
    expect(stored.labelIds).toContain("INBOX");
    expect(t.marked.has(ACCOUNT)).toBe(true);
  });

  it("does nothing once the import was offered: no backup, no email", async () => {
    const t = setup();
    await offerFirstImport(t.deps, ctx);
    expect(await offerFirstImport(t.deps, ctx)).toBe("already");
    expect(t.saved).toHaveLength(2);
    expect(t.mail.sent).toHaveLength(1);
  });

  it("sends the plan again, without another backup, when the email went but recording it failed", async () => {
    const t = setup();
    t.offers.markOffered = async () => {
      throw new Error("Firestore is down");
    };
    await expect(offerFirstImport(t.deps, ctx)).rejects.toThrow(/Firestore/);
    t.offers.markOffered = async (account) => void t.marked.add(account);
    expect(await offerFirstImport(t.deps, ctx)).toBe("offered");
    expect(t.saved).toHaveLength(2);
    expect(t.mail.sent).toHaveLength(2);
  });

  it("tells the owner once, and stops offering, when the plan is too large to keep", async () => {
    const plans = new InMemoryImportPlanStore();
    plans.createIfAbsent = async (plan) => {
      throw new RecordTooLargeError(plan.id, 800_000, 750_000);
    };
    const t = setup(plans);
    const notes: string[] = [];
    expect(await offerFirstImport({ ...t.deps, notify: async (kind) => void notes.push(kind) }, ctx)).toBe("refused");
    expect(notes).toEqual(["import-refused"]);
    expect(t.mail.sent).toHaveLength(1);
    expect(t.mail.sent[0]!.text).toMatch(/too many/i);
    expect(t.mail.sent[0]!.text).toMatch(/backed up/i);
    expect(t.mail.sent[0]!.headers?.[SIFTER_IMPORT_HEADER]).toBeUndefined();
    expect(t.marked.has(ACCOUNT)).toBe(true);
    expect(await offerFirstImport(t.deps, ctx)).toBe("already");
    expect(t.saved).toHaveLength(2);
  });

  it("sends no plan that is no longer pending, or has expired, and stops offering", async () => {
    const t = setup();
    await offerFirstImport({ ...t.deps, offers: { ...t.offers, markOffered: async () => {} } }, ctx);
    expect(t.mail.sent).toHaveLength(1);
    expect(await offerFirstImport({ ...t.deps, now: () => NOW + 8 * 24 * 60 * 60 * 1000 }, ctx)).toBe("expired");
    expect(t.mail.sent).toHaveLength(1);
    expect(t.marked.has(ACCOUNT)).toBe(true);
  });

  it("leaves the offer for next time when planning fails for a passing reason, and backs up only once", async () => {
    const t = setup();
    const search = t.mail.search.bind(t.mail);
    t.mail.search = async () => {
      throw new Error("Gmail is busy");
    };
    await expect(offerFirstImport(t.deps, ctx)).rejects.toThrow(/busy/);
    expect(t.mail.sent).toHaveLength(0);
    expect(t.marked.has(ACCOUNT)).toBe(false);
    expect(t.saved).toHaveLength(2);
    // A planning run cut short (by the job's time limit, say) is tried again without another backup.
    t.mail.search = search;
    expect(await offerFirstImport(t.deps, ctx)).toBe("offered");
    expect(t.saved).toHaveLength(2);
    expect((await t.plans.get(ACCOUNT, FIRST_IMPORT_ID))?.backupFileIds).toEqual(["file-1", "file-2"]);
  });
});
