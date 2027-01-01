import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { createApp, InMemoryChangeStore, InMemoryImportPlanStore, InMemoryRuleStore, type BackupStore, type CallerContext, type ImportPlanStore } from "@sifter/app";
import { SIFTER_COMMAND_HEADER, SIFTER_IMPORT_HEADER, SIFTER_KIND_HEADER } from "../src/commandIntake.js";
import { renderConsolidationPlan } from "../src/emailAdapter.js";
import { RecordTooLargeError } from "../src/firestoreStore.js";
import { RetryLaterError } from "../src/server.js";
import { FIRST_IMPORT_ID, FIRST_IMPORT_LEASE_MS, InMemoryImportOffers, offerFirstImport } from "../src/firstRun.js";

const ACCOUNT = "user@example.com";
const ctx: CallerContext = { account: ACCOUNT, ownerAddresses: [ACCOUNT, "alias@example.com"], channel: "email" };
const NOW = Date.UTC(2026, 11, 7);

function setup(plans: ImportPlanStore = new InMemoryImportPlanStore()) {
  const clock = { time: NOW };
  const mail = new FakeMailProvider(ACCOUNT);
  const saved: string[] = [];
  const backups: BackupStore = { save: async (_account, name) => (saved.push(name), `file-${saved.length}`) };
  const app = createApp({ mail, changes: new InMemoryChangeStore(), rules: new InMemoryRuleStore(), backups, importPlans: plans, now: () => clock.time });
  const offers = new InMemoryImportOffers();
  const shown: string[] = [];
  const show = mail.showInInbox.bind(mail);
  mail.showInInbox = async (ids) => (shown.push(...ids), show(ids));
  mail.addExistingFilter({ criteria: { from: "a@one.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
  mail.addExistingFilter({ criteria: { from: "a@one.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
  const deps = { mail, app, offers, now: () => clock.time, deadline: Number.POSITIVE_INFINITY };
  return { mail, app, saved, plans, offers, shown, clock, deps };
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
    expect((await t.offers.status(ACCOUNT)).offered).toBe(true);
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
    const markOffered = t.offers.markOffered.bind(t.offers);
    t.offers.markOffered = async () => {
      throw new Error("Firestore is down");
    };
    await expect(offerFirstImport(t.deps, ctx)).rejects.toThrow(/Firestore/);
    t.offers.markOffered = markOffered;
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
    expect((await t.offers.status(ACCOUNT)).offered).toBe(true);
    expect(await offerFirstImport(t.deps, ctx)).toBe("already");
    expect(t.saved).toHaveLength(2);
  });

  it("sends no plan that is no longer pending, or has expired, and stops offering", async () => {
    const t = setup();
    const markOffered = t.offers.markOffered.bind(t.offers);
    t.offers.markOffered = async () => {};
    await offerFirstImport(t.deps, ctx);
    t.offers.markOffered = markOffered;
    expect(t.mail.sent).toHaveLength(1);
    t.clock.time += 8 * 24 * 60 * 60 * 1000;
    expect(await offerFirstImport(t.deps, ctx)).toBe("expired");
    expect(t.mail.sent).toHaveLength(1);
    expect((await t.offers.status(ACCOUNT)).offered).toBe(true);
  });

  it("leaves the offer for next time when planning fails for a passing reason, and backs up only once", async () => {
    const t = setup();
    const search = t.mail.search.bind(t.mail);
    t.mail.search = async () => {
      throw new Error("Gmail is busy");
    };
    await expect(offerFirstImport(t.deps, ctx)).rejects.toThrow(/busy/);
    expect(t.mail.sent).toHaveLength(0);
    expect((await t.offers.status(ACCOUNT)).offered).toBe(false);
    expect(t.saved).toHaveLength(2);
    // A planning run cut short (by the job's time limit, say) is tried again without another backup.
    t.mail.search = search;
    expect(await offerFirstImport(t.deps, ctx)).toBe("offered");
    expect(t.saved).toHaveLength(2);
    expect((await t.plans.get(ACCOUNT, FIRST_IMPORT_ID))?.backupFileIds).toEqual(["file-1", "file-2"]);
  });

  it("plans an account with 1,000 filters within a few runs of the daily job, with one backup and one email", async () => {
    const t = setup();
    for (let i = 0; i < 998; i++) t.mail.addExistingFilter({ criteria: { from: `s${i}@two.example` }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
    const search = t.mail.search.bind(t.mail);
    t.mail.search = async (criteria, options) => ((t.clock.time += 1000), search(criteria, options));
    const results: string[] = [];
    for (let run = 0; run < 10 && results.at(-1) !== "offered"; run++) {
      const offer = offerFirstImport({ ...t.deps, deadline: t.clock.time + 240_000 }, ctx);
      results.push(await offer.catch((error: unknown) => (error instanceof RetryLaterError ? "later" : String(error))));
      t.clock.time += 60_000;
    }
    expect(results).toEqual(["later", "later", "later", "later", "offered"]);
    expect(t.saved).toHaveLength(2);
    expect(t.mail.sent).toHaveLength(1);
  });

  it("lets only one of two overlapping attempts work, so there is one backup and one email", async () => {
    const t = setup();
    const listFilters = t.mail.listFilters.bind(t.mail);
    let overlapping: unknown;
    t.mail.listFilters = async () => {
      t.mail.listFilters = listFilters;
      overlapping = await offerFirstImport(t.deps, ctx).catch((error: unknown) => error);
      return listFilters();
    };
    expect(await offerFirstImport(t.deps, ctx)).toBe("offered");
    expect(overlapping).toBeInstanceOf(RetryLaterError);
    expect(t.saved).toHaveLength(2);
    expect(t.mail.sent).toHaveLength(1);
  });

  it("takes over from an attempt that died, once its claim has run out", async () => {
    const t = setup();
    await t.offers.claim(ACCOUNT, NOW, FIRST_IMPORT_LEASE_MS);
    await expect(offerFirstImport(t.deps, ctx)).rejects.toThrow(RetryLaterError);
    t.clock.time += FIRST_IMPORT_LEASE_MS;
    expect(await offerFirstImport(t.deps, ctx)).toBe("offered");
  });

  it("starts nothing, a backup or an email, once its time is over, and sends the stored plan next time", async () => {
    const t = setup();
    await expect(offerFirstImport({ ...t.deps, deadline: NOW }, ctx)).rejects.toThrow(RetryLaterError);
    expect(t.saved).toHaveLength(0);
    const backupOf = t.offers.backupOf.bind(t.offers);
    t.offers.backupOf = async (account) => ((t.clock.time += 10_000), backupOf(account));
    await expect(offerFirstImport({ ...t.deps, deadline: NOW + 5_000 }, ctx)).rejects.toThrow(RetryLaterError);
    expect(t.saved).toHaveLength(0);
    t.offers.backupOf = backupOf;
    // Time runs out while the finished plan is stored: an abandoned attempt must not email after its retry did.
    const create = t.plans.createIfAbsent.bind(t.plans);
    t.plans.createIfAbsent = async (plan) => ((t.clock.time += 10_000), create(plan));
    await expect(offerFirstImport({ ...t.deps, deadline: t.clock.time + 5_000 }, ctx)).rejects.toThrow(RetryLaterError);
    expect(t.mail.sent).toHaveLength(0);
    expect(await offerFirstImport(t.deps, ctx)).toBe("offered");
    expect(t.saved).toHaveLength(2);
    expect(t.mail.sent).toHaveLength(1);
  });
});
