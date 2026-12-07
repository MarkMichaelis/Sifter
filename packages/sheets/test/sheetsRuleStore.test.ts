import { describe, expect, it } from "vitest";
import { InMemoryRuleStore, type RuleStore, type StoredGroup, type StoredRule } from "@sifter/app";
import type { TokenSource } from "@sifter/gmail";
import { createRuleSpreadsheet, SheetsRuleStore, SHEET_TABS } from "../src/index.js";
import { FakeSheets } from "./fakeSheets.js";

const ACCOUNT = "user@example.com";
const tokens: TokenSource = { getToken: async () => "token", invalidate: () => undefined };

const rule: StoredRule = {
  id: "cmd-1",
  name: "Acme billing",
  criteria: { listId: ["billing.acme.example"] },
  actions: { addLabels: ["Receipts"], skipInbox: true },
  enforcement: "gmail",
  filterIds: ["f1", "f2"],
  adoptedFilterIds: ["f2"],
  changeId: "cmd-1",
};
const group: StoredGroup = {
  name: "Auto-archive",
  actions: { skipInbox: true },
  members: [{ kind: "address", value: "a@one.example" }],
  filterIds: ["f3"],
  adoptedFilterIds: [],
  staleFilterIds: ["f0"],
};
const entry = {
  time: Date.UTC(2026, 11, 1),
  changeId: "cmd-1",
  action: "created" as const,
  ruleId: "cmd-1",
  name: "Acme billing",
  criteria: rule.criteria,
  actions: rule.actions,
  filterIds: rule.filterIds,
};

async function sheetsStore() {
  const sheets = new FakeSheets();
  const id = await createRuleSpreadsheet({ account: ACCOUNT, tokens, fetch: sheets.fetch, title: "Sifter rules" });
  const store = new SheetsRuleStore({ tokens, fetch: sheets.fetch, spreadsheetFor: (account) => (account === ACCOUNT ? id : undefined) });
  return { sheets, id, store };
}

// The same contract, for every RuleStore.
for (const [kind, make] of [
  ["in memory", async () => ({ store: new InMemoryRuleStore() as RuleStore })],
  ["Google Sheet", sheetsStore],
] as const) {
  describe(`RuleStore contract: ${kind}`, () => {
    it("stores, reads and replaces a rule by ID", async () => {
      const { store } = await make();
      expect(await store.getRule(ACCOUNT, "cmd-1")).toBeUndefined();
      await store.putRule(ACCOUNT, rule);
      expect(await store.getRule(ACCOUNT, "cmd-1")).toEqual(rule);
      await store.putRule(ACCOUNT, { ...rule, name: "Renamed", filterIds: ["f9"], adoptedFilterIds: [] });
      expect(await store.getRule(ACCOUNT, "cmd-1")).toMatchObject({ name: "Renamed", filterIds: ["f9"], adoptedFilterIds: [] });
    });

    it("stores groups by name, whatever its case", async () => {
      const { store } = await make();
      await store.putGroup(ACCOUNT, group);
      expect(await store.getGroup(ACCOUNT, "auto-ARCHIVE")).toEqual(group);
      await store.putGroup(ACCOUNT, { ...group, members: [], filterIds: [], staleFilterIds: [] });
      expect((await store.getGroup(ACCOUNT, "Auto-archive"))?.members).toEqual([]);
    });

    it("logs a change once, however often it is logged", async () => {
      const { store } = await make();
      await store.logChange(ACCOUNT, entry);
      await store.logChange(ACCOUNT, entry);
      await store.logChange(ACCOUNT, { ...entry, action: "removed" });
      expect(await store.readLog(ACCOUNT)).toEqual([entry, { ...entry, action: "removed" }]);
    });
  });
}

describe("SheetsRuleStore", () => {
  it("creates the spreadsheet with a header row on each tab", async () => {
    const { sheets, id } = await sheetsStore();
    for (const tab of Object.keys(SHEET_TABS)) expect(sheets.tab(id, tab)[0]).toEqual(SHEET_TABS[tab as keyof typeof SHEET_TABS]);
  });

  it("writes every value as plain text, so a cell starting with = is never a formula", async () => {
    const { sheets, store } = await sheetsStore();
    await store.putRule(ACCOUNT, { ...rule, name: "=HYPERLINK(\"x\")" });
    const writes = sheets.requests.filter((r) => r.method !== "GET" && r.url.pathname.includes("/values/"));
    expect(writes.length).toBeGreaterThan(0);
    for (const w of writes) expect(w.url.searchParams.get("valueInputOption")).toBe("RAW");
    expect((await store.getRule(ACCOUNT, "cmd-1"))?.name).toBe("=HYPERLINK(\"x\")");
  });

  it("refuses a hand-edited row that the rule schema doesn't allow, such as forwarding", async () => {
    const { sheets, id, store } = await sheetsStore();
    await store.putRule(ACCOUNT, rule);
    const row = sheets.tab(id, "Rules")[1]!;
    const actionsColumn = SHEET_TABS.Rules.indexOf("Actions");
    row[actionsColumn] = JSON.stringify({ forwardTo: "someone@elsewhere.example" });
    await expect(store.getRule(ACCOUNT, "cmd-1")).rejects.toThrow(/Rules row 2/);
  });

  it("refuses an account with no spreadsheet configured", async () => {
    const { store } = await sheetsStore();
    await expect(store.getRule("other@example.com", "x")).rejects.toThrow(/no rule spreadsheet/i);
  });
});

describe("SheetsRuleStore retries", () => {
  it("retries a rate limit, but never an append that may already have landed", async () => {
    const sheets = new FakeSheets();
    const id = await createRuleSpreadsheet({ account: ACCOUNT, tokens, fetch: sheets.fetch, title: "Sifter rules" });
    let failures = 0;
    let failAppend = false;
    const flaky: typeof fetch = async (input, init) => {
      if (failures > 0) {
        failures--;
        return new Response(JSON.stringify({ error: { message: "slow down" } }), { status: 429 });
      }
      if (failAppend && String(input).includes(":append")) {
        failAppend = false;
        await sheets.fetch(input as string, init);
        return new Response("", { status: 503 });
      }
      return sheets.fetch(input as string, init);
    };
    const store = new SheetsRuleStore({ tokens, fetch: flaky, sleep: async () => undefined, spreadsheetFor: () => id });
    failures = 2;
    await store.putRule(ACCOUNT, rule);
    expect(await store.getRule(ACCOUNT, "cmd-1")).toEqual(rule);
    failAppend = true;
    await expect(store.logChange(ACCOUNT, entry)).rejects.toThrow(/503/);
    // The row did land; logging again finds it rather than adding a second.
    await store.logChange(ACCOUNT, entry);
    expect(await store.readLog(ACCOUNT)).toHaveLength(1);
  });
});
