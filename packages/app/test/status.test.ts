import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { createApp, InMemoryChangeStore, InMemoryRuleStore, type CallerContext, type StatusRow, type StatusWork } from "../src/index.js";

const ACCOUNT = "user@example.com";
const ctx: CallerContext = { account: ACCOUNT, ownerAddresses: [ACCOUNT], channel: "email" };
const BOOKS = "books@else.example";
const FORWARDED = "The email matches the rule. Gmail does the forwarding and doesn't tell Sifter whether it was sent.";

async function setup(input: object, push: { taken: boolean; reason?: string } = { taken: true }) {
  const mail = new FakeMailProvider(ACCOUNT);
  mail.forwardingAddresses.push({ address: BOOKS, accepted: true });
  const rows: StatusRow[] = [];
  const problems: unknown[] = [];
  const waiting: StatusWork[] = [];
  const app = createApp({
    mail,
    changes: new InMemoryChangeStore(),
    rules: new InMemoryRuleStore(),
    notifier: {
      notify: async (_note, failed) => {
        if (push.reason) failed?.(push.reason);
        return push.taken;
      },
    },
    status: (work) => void waiting.push(work),
  });
  await app.planRule(ctx, input, { changeId: "c1", processInbox: false, ownWords: [`Forward it to ${BOOKS}`] });
  await app.apply(ctx, "c1", 1);
  const receive = async (extra: { headers?: Record<string, string>; from?: string; labelIds?: string[]; subject?: string; id?: string } = {}) => {
    const id = mail.addMessage({
      headers: { From: `Acme <${extra.from ?? "billing@acme.example"}>`, To: ACCOUNT, Subject: extra.subject ?? "Private 482913", "Message-ID": extra.id ?? "<m-1@acme.example>", ...extra.headers },
      labelIds: extra.labelIds ?? ["INBOX", "UNREAD"],
      text: extra.subject ?? "Private 482913",
      internalDate: 1_000_000,
    });
    try {
      await app.enforceRules(ctx, id);
    } finally {
      for (const work of waiting.splice(0)) await work(async (row) => void rows.push(row)).catch((error: unknown) => problems.push(error));
    }
    return id;
  };
  return { mail, rows, problems, receive };
}

const forward = { name: "Acme to books", criteria: { from: ["billing@acme.example"] }, actions: { forwardTo: BOOKS } };

describe("the status of an email", () => {
  it("says that a forwarding rule matched, and claims no delivery", async () => {
    const t = await setup(forward);
    const id = await t.receive();
    expect(t.rows).toEqual([
      {
        id: `${id} forward c1`,
        received: 1_000_000,
        from: "billing@acme.example",
        what: `Forward to ${BOOKS}`,
        rule: "Acme to books",
        status: FORWARDED,
        link: "https://mail.google.com/mail/?authuser=user%40example.com#search/rfc822msgid%3Am-1%40acme.example%20in%3Aanywhere",
      },
    ]);
    expect(JSON.stringify(t.rows)).not.toContain("482913");
  });

  it("covers mail that the rule's filter already archived or trashed, but not other mail, spam or the owner's own", async () => {
    const t = await setup(forward);
    await t.receive({ labelIds: ["UNREAD"] });
    await t.receive({ labelIds: ["TRASH"] });
    expect(t.rows).toHaveLength(2);
    await t.receive({ from: "other@acme.example" });
    await t.receive({ labelIds: ["SPAM"] });
    await t.receive({ labelIds: ["SENT"] });
    expect(t.rows).toHaveLength(2);
  });

  it("asks Gmail's search for a condition the headers can't show", async () => {
    const t = await setup({ ...forward, criteria: { from: ["billing@acme.example"], hasWords: "Private" } });
    await t.receive();
    expect(t.rows).toHaveLength(1);
    await t.receive({ subject: "Something else" });
    expect(t.rows).toHaveLength(1);
    // The search covers Trash, where the rule's filter may have put it, and only mail since this one.
    const search = t.mail.search.bind(t.mail);
    const since: unknown[] = [];
    t.mail.search = async (criteria, options) => (since.push(options?.receivedSince), search(criteria, options));
    await t.receive({ labelIds: ["TRASH"] });
    expect(t.rows).toHaveLength(2);
    expect(since).toEqual([999_000]);
  });

  it("searches Gmail only for a rule its headers can't settle", async () => {
    const t = await setup(forward);
    t.mail.search = async () => {
      throw new Error("not needed");
    };
    await t.receive({ from: "other@acme.example" });
    await t.receive();
    expect(t.problems).toEqual([]);
    expect(t.rows).toHaveLength(1);
  });

  it("is recorded even when a rule's own actions fail, whose error still reaches the caller", async () => {
    const t = await setup({ ...forward, actions: { forwardTo: BOOKS, notify: true, trash: true } });
    const broken = new Error("Gmail is down");
    t.mail.applyActions = async () => {
      throw broken;
    };
    await expect(t.receive()).rejects.toBe(broken);
    expect(t.rows.map((r) => r.status)).toEqual([FORWARDED, "Pushover took the notification."]);
  });

  it("keeps a sender's address short enough for a cell", async () => {
    const from = `${"a".repeat(300)}@acme.example`;
    const t = await setup({ ...forward, criteria: { from: [from] } });
    await t.receive({ from });
    expect(t.rows[0]!.from).toHaveLength(254);
  });

  it("lets Gmail's search judge a rule's own header, as its filter does (#33)", async () => {
    const t = await setup({ ...forward, criteria: { ...forward.criteria, header: { name: "X-Kind", value: "invoice" } } });
    await t.receive({ headers: { "X-Kind": "offer" } });
    expect(t.rows).toEqual([]);
    await t.receive({ headers: { "X-Kind": "monthly invoice" }, id: "<m-2@acme.example>" });
    expect(t.rows.map((r) => r.what)).toEqual([`Forward to ${BOOKS}`]);
  });

  it("never fails the message when it can't find out, and says so to the log", async () => {
    const t = await setup({ ...forward, criteria: { from: ["billing@acme.example"], hasWords: "Private" } });
    const broken = new Error("search failed");
    t.mail.search = async () => {
      throw broken;
    };
    await t.receive();
    expect(t.rows).toEqual([]);
    expect(t.problems).toEqual([broken]);
  });

  it("says whether Pushover took a rule's notification, and why not, beside the forward", async () => {
    const both = { ...forward, actions: { forwardTo: BOOKS, notify: true } };
    const taken = await setup(both);
    const id = await taken.receive();
    expect(taken.rows.map((r) => [r.id, r.what, r.rule, r.status])).toEqual([
      [`${id} forward c1`, `Forward to ${BOOKS}`, "Acme to books", FORWARDED],
      [`${id} notification`, "Phone notification", "Acme to books", "Pushover took the notification."],
    ]);
    const refused = await setup(both, { taken: false, reason: "user key is invalid" });
    await refused.receive();
    expect(refused.rows[1]!.status).toBe('Failed: Pushover said "user key is invalid".');
    const silent = await setup(both, { taken: false });
    await silent.receive({ id: "<odd id>" });
    expect(silent.rows[1]!.status).toBe("Failed: Pushover didn't take the notification.");
    expect(silent.rows[1]).not.toHaveProperty("link");
  });
});
