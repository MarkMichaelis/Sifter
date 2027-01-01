import { describe, expect, it } from "vitest";
import { groupMembersLength } from "@sifter/core";
import { InMemoryRuleStore, type RuleStore, type StoredGroup, type StoredRule } from "@sifter/app";
import type { TokenSource } from "@sifter/gmail";
import { createRuleSpreadsheet, SheetsRuleStore, SHEET_TABS, SHEETS_SCOPE } from "../src/index.js";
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

    it("deletes a rule by ID, leaving the others, and deleting it again does nothing", async () => {
      const { store } = await make();
      await store.putRule(ACCOUNT, rule);
      await store.putRule(ACCOUNT, { ...rule, id: "cmd-2", changeId: "cmd-2" });
      await store.deleteRule(ACCOUNT, "cmd-1");
      expect(await store.getRule(ACCOUNT, "cmd-1")).toBeUndefined();
      expect(await store.getRule(ACCOUNT, "cmd-2")).toMatchObject({ id: "cmd-2" });
      await store.deleteRule(ACCOUNT, "cmd-1");
      await store.putRule(ACCOUNT, rule);
      expect(await store.getRule(ACCOUNT, "cmd-1")).toEqual(rule);
    });

    it("lists the account's rules and groups, skipping deleted rules", async () => {
      const { store } = await make();
      await store.putRule(ACCOUNT, rule);
      await store.putRule(ACCOUNT, { ...rule, id: "cmd-2", changeId: "cmd-2" });
      await store.deleteRule(ACCOUNT, "cmd-1");
      expect((await store.listRules(ACCOUNT)).map((r) => r.id)).toEqual(["cmd-2"]);
      await store.putGroup(ACCOUNT, { name: "Auto-archive", actions: { skipInbox: true }, members: [], filterIds: [], adoptedFilterIds: [], staleFilterIds: [] });
      expect((await store.listGroups(ACCOUNT)).map((g) => g.name)).toEqual(["Auto-archive"]);
    });

    it("deletes a group by name, whatever its case, and deleting it again does nothing", async () => {
      const { store } = await make();
      await store.putGroup(ACCOUNT, group);
      await store.putGroup(ACCOUNT, { ...group, name: "Other" });
      await store.deleteGroup(ACCOUNT, "AUTO-archive");
      expect(await store.getGroup(ACCOUNT, "Auto-archive")).toBeUndefined();
      expect((await store.listGroups(ACCOUNT)).map((g) => g.name)).toEqual(["Other"]);
      await store.deleteGroup(ACCOUNT, "Auto-archive");
      await store.putGroup(ACCOUNT, group);
      expect(await store.getGroup(ACCOUNT, "Auto-archive")).toEqual(group);
    });

    it("stores groups by name, whatever its case", async () => {
      const { store } = await make();
      await store.putGroup(ACCOUNT, group);
      expect(await store.getGroup(ACCOUNT, "auto-ARCHIVE")).toEqual(group);
      await store.putGroup(ACCOUNT, { ...group, members: [], filterIds: [], staleFilterIds: [] });
      expect((await store.getGroup(ACCOUNT, "Auto-archive"))?.members).toEqual([]);
    });

    it("stores rewrite rules by ID, and forgets a deleted one", async () => {
      const { store } = await make();
      const rewrite = { id: "rewrite-zillow-listings", name: "Show each Zillow home once", rewriter: "zillow-listings", senderDomains: ["mail.zillow.com", "example.com"], changeId: "cmd-1" };
      expect(await store.listRewrites(ACCOUNT)).toEqual([]);
      await store.putRewrite(ACCOUNT, rewrite);
      await store.putRewrite(ACCOUNT, { ...rewrite, changeId: "cmd-2" });
      expect(await store.listRewrites(ACCOUNT)).toEqual([{ ...rewrite, changeId: "cmd-2" }]);
      await store.deleteRewrite(ACCOUNT, rewrite.id);
      await store.deleteRewrite(ACCOUNT, rewrite.id);
      expect(await store.listRewrites(ACCOUNT)).toEqual([]);
    });

    it("keeps what a personal rewrite rule does beside it", async () => {
      const { store } = await make();
      const definition = { domain: "news.example", markers: ["The Daily Example"], blocks: { kind: "headings" as const }, operation: { kind: "marked" as const, marker: "(Sponsor)" } };
      const rewrite = { id: "rewrite-custom-1", name: "Remove marked parts from news.example", rewriter: "custom-1", senderDomains: ["news.example"], changeId: "cmd-1", definition };
      await store.putRewrite(ACCOUNT, rewrite);
      const changed = { ...rewrite, definition: { ...definition, operation: { kind: "marked" as const, marker: "(Advert)" } } };
      await store.putRewrite(ACCOUNT, changed);
      expect(await store.listRewrites(ACCOUNT)).toEqual([changed]);
      await store.deleteRewrite(ACCOUNT, rewrite.id);
      expect(await store.listRewrites(ACCOUNT)).toEqual([]);
    });

    it("records unmanaged filters by filter ID, replacing one recorded again", async () => {
      const { store } = await make();
      const filter = { id: "f7", criteria: { from: "a@b.example" }, addLabels: [], removeLabels: [], forward: "x@y.example" };
      expect(await store.listUnmanaged(ACCOUNT)).toEqual([]);
      await store.putUnmanaged(ACCOUNT, { filterId: "f7", reason: "It forwards mail.", filter });
      await store.putUnmanaged(ACCOUNT, { filterId: "f7", reason: "It forwards mail, still.", filter });
      expect(await store.listUnmanaged(ACCOUNT)).toEqual([{ filterId: "f7", reason: "It forwards mail, still.", filter }]);
      if (kind === "in memory") expect(await store.listUnmanaged("other@example.com")).toEqual([]);
      else await expect(store.listUnmanaged("other@example.com")).rejects.toThrow(/no rule spreadsheet/i);
    });

    it("stores many rules, log rows and unmanaged filters at once, replacing or skipping those it has", async () => {
      const { store } = await make();
      await store.putRule(ACCOUNT, rule);
      await store.logChange(ACCOUNT, entry);
      const second = { ...rule, id: "cmd-2" };
      const third = { ...rule, id: "cmd-3" };
      await store.putRules(ACCOUNT, [second, { ...rule, name: "Renamed" }, third]);
      expect((await store.listRules(ACCOUNT)).map((r) => [r.id, r.name])).toEqual([["cmd-1", "Renamed"], ["cmd-2", "Acme billing"], ["cmd-3", "Acme billing"]]);
      const other = { ...entry, changeId: "cmd-2" };
      await store.logChanges(ACCOUNT, [entry, other, other]);
      expect((await store.readLog(ACCOUNT)).map((e) => e.changeId)).toEqual(["cmd-1", "cmd-2"]);
      const filter = { id: "f1", criteria: {}, addLabels: [], removeLabels: [] };
      await store.putUnmanaged(ACCOUNT, { filterId: "f1", reason: "Old reason.", filter });
      await store.putAllUnmanaged(ACCOUNT, [{ filterId: "f1", reason: "New reason.", filter }, { filterId: "f2", reason: "Other.", filter: { ...filter, id: "f2" } }]);
      expect((await store.listUnmanaged(ACCOUNT)).map((u) => [u.filterId, u.reason])).toEqual([["f1", "New reason."], ["f2", "Other."]]);
      await store.putRules(ACCOUNT, []);
      expect(await store.listRules(ACCOUNT)).toHaveLength(3);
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
  it("creates the spreadsheet with a header row on each tab, in one call", async () => {
    const { sheets, id } = await sheetsStore();
    expect(sheets.requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual(["POST /v4/spreadsheets"]);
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

  it("refuses a hand-edited row that the rule schema doesn't allow, such as a malformed forwarding address or a group that forwards", async () => {
    const { sheets, id, store } = await sheetsStore();
    await store.putRule(ACCOUNT, rule);
    const row = sheets.tab(id, "Rules")[1]!;
    const actionsColumn = SHEET_TABS.Rules.indexOf("Actions");
    row[actionsColumn] = JSON.stringify({ forwardTo: "a@elsewhere.example, b@elsewhere.example" });
    await expect(store.getRule(ACCOUNT, "cmd-1")).rejects.toMatchObject({ name: "SheetRowError", message: expect.stringMatching(/Rules row 2/) });
    // A forwarding group would forward every sender added to it later.
    await store.putGroup(ACCOUNT, { name: "News", actions: { skipInbox: true }, members: [], filterIds: [], adoptedFilterIds: [], staleFilterIds: [] });
    sheets.tab(id, "Groups")[1]![SHEET_TABS.Groups.indexOf("Actions")] = JSON.stringify({ forwardTo: "someone@elsewhere.example" });
    await expect(store.getGroup(ACCOUNT, "News")).rejects.toThrow(/Groups row 2/);
  });

  it("tolerates hand edits that keep the meaning: a cleared log row, spaces between filter IDs", async () => {
    const { sheets, id, store } = await sheetsStore();
    await store.logChange(ACCOUNT, entry);
    await store.logChange(ACCOUNT, { ...entry, changeId: "cmd-2" });
    sheets.tab(id, "Log")[1] = sheets.tab(id, "Log")[1]!.map(() => "");
    expect((await store.readLog(ACCOUNT)).map((e) => e.changeId)).toEqual(["cmd-2"]);
    await store.putRule(ACCOUNT, rule);
    sheets.tab(id, "Rules")[1]![SHEET_TABS.Rules.indexOf("Filter IDs")] = "f1, f2 ";
    expect((await store.getRule(ACCOUNT, "cmd-1"))?.filterIds).toEqual(["f1", "f2"]);
  });

  it("refuses a log time that isn't an ISO date-time", async () => {
    const { sheets, id, store } = await sheetsStore();
    await store.logChange(ACCOUNT, entry);
    sheets.tab(id, "Log")[1]![SHEET_TABS.Log.indexOf("Time")] = "46000";
    await expect(store.readLog(ACCOUNT)).rejects.toThrow(/Log row 2/);
  });

  it("adds the Unmanaged tab, with its header row, to a spreadsheet made before it existed", async () => {
    const { sheets, id, store } = await sheetsStore();
    sheets.spreadsheets.get(id)!.delete("Unmanaged");
    expect(await store.listUnmanaged(ACCOUNT)).toEqual([]);
    expect(sheets.tab(id, "Unmanaged")[0]).toEqual(SHEET_TABS.Unmanaged);
    const filter = { id: "f7", criteria: { from: "a@b.example" }, addLabels: [], removeLabels: [], forward: "x@y.example" };
    sheets.spreadsheets.get(id)!.delete("Unmanaged");
    await store.putUnmanaged(ACCOUNT, { filterId: "f7", reason: "It forwards mail.", filter });
    expect(await store.listUnmanaged(ACCOUNT)).toEqual([{ filterId: "f7", reason: "It forwards mail.", filter }]);
    // Another writer adding the tab first is fine.
    sheets.spreadsheets.get(id)!.delete("Unmanaged");
    const racing = new SheetsRuleStore({
      tokens,
      fetch: async (input, init) => {
        const response = await sheets.fetch(input as string, init);
        if (String(input).endsWith(":batchUpdate")) return new Response(JSON.stringify({ error: { message: 'Invalid requests[0].addSheet: A sheet with the name "Unmanaged" already exists.' } }), { status: 400 });
        return response;
      },
      spreadsheetFor: () => id,
    });
    expect(await racing.listUnmanaged(ACCOUNT)).toEqual([]);
  });

  it("keeps one Status row per email and kind, as plain text, adding the tab to an older spreadsheet", async () => {
    const { sheets, id, store } = await sheetsStore();
    sheets.spreadsheets.get(id)!.delete("Status");
    const row = { id: "m1 code", received: Date.UTC(2026, 11, 26, 17, 34, 49), from: "a@b.example", what: "Phone notification", rule: "=1+1", status: "Failed.", link: "https://mail.example/#m1" };
    await store.putStatus(ACCOUNT, row);
    await store.putStatus(ACCOUNT, { ...row, status: "Not sent." });
    expect(sheets.tab(id, "Status")[1]![5]).toBe("Not sent.");
    await store.putStatus(ACCOUNT, { ...row, status: "Pushover took the notification." });
    // It went out, whatever a retry says.
    await store.putStatus(ACCOUNT, row);
    const { link: _link, ...other } = row;
    await store.putStatus(ACCOUNT, { ...other, id: "m2 code" });
    expect(sheets.tab(id, "Status")).toEqual([
      ["ID", "Received (UTC)", "From", "What", "Rule", "Status", "Email"],
      ["m1 code", "2026-12-26 17:34:49", "a@b.example", "Phone notification", "=1+1", "Pushover took the notification.", "https://mail.example/#m1"],
      ["m2 code", "2026-12-26 17:34:49", "a@b.example", "Phone notification", "=1+1", "Failed.", ""],
    ]);
  });

  it("adds many new rows with one read and one write, because Sheets allows only about 60 of each a minute", async () => {
    const { sheets, store } = await sheetsStore();
    sheets.requests.length = 0;
    const many = Array.from({ length: 200 }, (_, i) => `cmd-${i}`);
    await store.putRules(ACCOUNT, many.map((id) => ({ ...rule, id })));
    await store.logChanges(ACCOUNT, many.map((changeId) => ({ ...entry, changeId })));
    expect(sheets.requests.map((r) => r.method)).toEqual(["GET", "POST", "GET", "POST"]);
    expect(await store.listRules(ACCOUNT)).toHaveLength(200);
  });

  it("refuses a hand-edited Unmanaged row that isn't a filter", async () => {
    const { sheets, id, store } = await sheetsStore();
    await store.putUnmanaged(ACCOUNT, { filterId: "f7", reason: "It forwards mail.", filter: { id: "f7", criteria: {}, addLabels: [], removeLabels: [] } });
    sheets.tab(id, "Unmanaged")[1]![2] = JSON.stringify({ id: "f7" });
    await expect(store.listUnmanaged(ACCOUNT)).rejects.toThrow(/Unmanaged row 2/);
  });

  it("lists a personal rewrite rule without what it does when its cell holds no definition, and the others as they are", async () => {
    const { sheets, id, store } = await sheetsStore();
    const catalog = { id: "rewrite-zillow-listings", name: "Zillow", rewriter: "zillow-listings", senderDomains: ["mail.zillow.com"], changeId: "cmd-1" };
    const personal = { id: "rewrite-custom-1", name: "News", rewriter: "custom-1", senderDomains: ["news.example"], changeId: "cmd-2" };
    await store.putRewrite(ACCOUNT, catalog);
    await store.putRewrite(ACCOUNT, { ...personal, definition: { domain: "news.example", markers: ["The Daily Example"], blocks: { kind: "headings" }, operation: { kind: "marked", marker: "(Sponsor)" } } });
    for (const cell of ["", "{", `{"domain":"news.example"}`, "null"]) {
      sheets.tab(id, "Rewriters")[1]![1] = cell;
      expect(await store.listRewrites(ACCOUNT)).toEqual([catalog, personal]);
    }
  });

  it("uses the per-file Drive scope that the setup already authorizes", () => {
    expect(SHEETS_SCOPE).toBe("https://www.googleapis.com/auth/drive.file");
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

  it("retries a read or an update that got no answer, but never an append, which may have landed", async () => {
    const sheets = new FakeSheets();
    const id = await createRuleSpreadsheet({ account: ACCOUNT, tokens, fetch: sheets.fetch, title: "Sifter rules" });
    let lost: ((url: string, method: string) => boolean) | undefined;
    const waits: number[] = [];
    const flaky: typeof fetch = async (input, init) => {
      const response = await sheets.fetch(input as string, init);
      if (lost?.(String(input), init?.method ?? "GET")) {
        lost = undefined;
        throw new TypeError("fetch failed");
      }
      return response;
    };
    const store = new SheetsRuleStore({ tokens, fetch: flaky, sleep: async (ms) => void waits.push(ms), spreadsheetFor: () => id });
    await store.putRule(ACCOUNT, rule);
    lost = (_url, method) => method === "GET";
    expect(await store.getRule(ACCOUNT, "cmd-1")).toEqual(rule);
    lost = (_url, method) => method === "PUT";
    await store.putRule(ACCOUNT, { ...rule, name: "Renamed" });
    expect(await store.listRules(ACCOUNT)).toEqual([{ ...rule, name: "Renamed" }]);
    expect(waits).toHaveLength(2);

    lost = (url) => url.includes(":append");
    await expect(store.logChange(ACCOUNT, entry)).rejects.toThrow("fetch failed");
    expect(await store.readLog(ACCOUNT)).toHaveLength(1);
  });

  it("gives up after four tries that got no answer", async () => {
    let calls = 0;
    const store = new SheetsRuleStore({
      tokens,
      fetch: async () => {
        calls++;
        throw new TypeError("fetch failed");
      },
      sleep: async () => undefined,
      spreadsheetFor: () => "sheet-1",
    });
    await expect(store.getRule(ACCOUNT, "cmd-1")).rejects.toThrow("fetch failed");
    expect(calls).toBe(4);
  });

  it("gets a new token once when Sheets rejects the one it has, and reports a second rejection", async () => {
    const sheets = new FakeSheets();
    const id = await createRuleSpreadsheet({ account: ACCOUNT, tokens, fetch: sheets.fetch, title: "Sifter rules" });
    let issued = 1;
    let expired = (url: string) => url.includes(":append");
    const invalidated: string[] = [];
    const renewing: TokenSource = {
      getToken: async () => `token-${issued}`,
      invalidate: (account) => {
        invalidated.push(account);
        issued++;
      },
    };
    const store = new SheetsRuleStore({
      tokens: renewing,
      fetch: async (input, init) =>
        expired(String(input)) && new Headers(init?.headers).get("authorization") !== "Bearer token-2"
          ? Response.json({ error: { message: "Invalid Credentials" } }, { status: 401 })
          : sheets.fetch(input as string, init),
      sleep: async () => undefined,
      spreadsheetFor: () => id,
    });
    // The token expires between reading the log and adding to it. Even the append is sent again, as nothing was written.
    await store.logChange(ACCOUNT, entry);
    expect(await store.readLog(ACCOUNT)).toHaveLength(1);
    expect(invalidated).toEqual([ACCOUNT]);

    issued = 3;
    expired = () => true;
    await expect(store.readLog(ACCOUNT)).rejects.toThrow(/401.*Invalid Credentials/);
    expect(invalidated).toEqual([ACCOUNT, ACCOUNT]);
  });

  it("doesn't count the rejected token as one of its four tries", async () => {
    const answers = [401, 503, 503, 503];
    const store = new SheetsRuleStore({
      tokens,
      fetch: async () => {
        const status = answers.shift();
        return status ? new Response("", { status }) : Response.json({ values: [] });
      },
      sleep: async () => undefined,
      spreadsheetFor: () => "sheet-1",
    });
    expect(await store.getRule(ACCOUNT, "cmd-1")).toBeUndefined();
    expect(answers).toEqual([]);
  });

  it("waits for Sheets' per-minute quota on a rate limit, honouring Retry-After", async () => {
    const sheets = new FakeSheets();
    const id = await createRuleSpreadsheet({ account: ACCOUNT, tokens, fetch: sheets.fetch, title: "Sifter rules" });
    let failures = 2;
    const waits: number[] = [];
    const limited: typeof fetch = async (input, init) => {
      if (failures-- > 0) {
        return new Response(JSON.stringify({ error: { message: "quota" } }), { status: 429, headers: failures === 1 ? { "retry-after": "7" } : {} });
      }
      return sheets.fetch(input as string, init);
    };
    const store = new SheetsRuleStore({ tokens, fetch: limited, sleep: async (ms) => void waits.push(ms), spreadsheetFor: () => id });
    await store.putRule(ACCOUNT, rule);
    expect(waits[0]).toBeGreaterThanOrEqual(7000);
    expect(waits[0]).toBeLessThan(8000);
    // Without Retry-After, a rate limit waits seconds, not the half-second a server error does.
    expect(waits[1]).toBeGreaterThanOrEqual(5000);
    expect(waits.reduce((a, b) => a + b, 0)).toBeLessThan(60_000);
  });
});

describe("rate-limit waits", () => {
  it("end as soon as the work they belong to is told to stop, with the rate limit as the failure", async () => {
    for (const when of ["before the wait", "during it"] as const) {
      const controller = new AbortController();
      let calls = 0;
      let waits = 0;
      const store = new SheetsRuleStore({
        tokens,
        fetch: async () => (calls++, when === "before the wait" && controller.abort(), new Response("{}", { status: 429 })),
        sleep: () => (waits++, setImmediate(() => controller.abort()), new Promise(() => undefined)),
        signal: () => controller.signal,
        spreadsheetFor: () => "sheet",
      });
      await expect(store.listRules(ACCOUNT)).rejects.toMatchObject({ status: 429, rateLimited: true });
      expect([when, calls, waits]).toEqual([when, 1, when === "during it" ? 1 : 0]);
    }
  });

  it("go on as usual while the work may", async () => {
    const answers = [new Response("{}", { status: 429 }), new Response("{}", { status: 200 })];
    const store = new SheetsRuleStore({ tokens, fetch: async () => answers.shift()!, sleep: async () => undefined, signal: () => new AbortController().signal, spreadsheetFor: () => "sheet" });
    expect(await store.listRules(ACCOUNT)).toEqual([]);
  });

  it("waits at least a second for Retry-After: 0, and at most about 30 seconds for a long one", async () => {
    const sheets = new FakeSheets();
    const id = await createRuleSpreadsheet({ account: ACCOUNT, tokens, fetch: sheets.fetch, title: "Sifter rules" });
    const afters = ["0", "600", "soon"];
    const waits: number[] = [];
    const limited: typeof fetch = async (input, init) => {
      const after = afters.shift();
      if (after !== undefined) return new Response("{}", { status: 429, headers: { "retry-after": after } });
      return sheets.fetch(input as string, init);
    };
    const store = new SheetsRuleStore({ tokens, fetch: limited, sleep: async (ms) => void waits.push(ms), spreadsheetFor: () => id });
    await store.putRule(ACCOUNT, rule);
    expect(waits[0]).toBeGreaterThanOrEqual(1000);
    expect(waits[1]).toBeLessThanOrEqual(31_000);
    // A Retry-After that isn't a number of seconds falls back to the usual wait.
    expect(waits[2]).toBeGreaterThanOrEqual(20_000);
  });
});

describe("the rule spreadsheet's size limits", () => {
  it("stores a group right at the limit in one cell Sheets accepts", async () => {
    const sheets = new FakeSheets();
    const id = await createRuleSpreadsheet({ account: ACCOUNT, tokens, fetch: sheets.fetch, title: "Sifter rules" });
    const store = new SheetsRuleStore({ tokens, fetch: sheets.fetch, spreadsheetFor: () => id });
    const members: { kind: "address"; value: string }[] = [];
    for (let i = 0; groupMembersLength([...members, { kind: "address", value: `sender${i}@example.com` }]) <= store.maxGroupMembersLength; i++) {
      members.push({ kind: "address", value: `sender${i}@example.com` });
    }
    expect(members.length).toBeGreaterThan(900);
    await store.putGroup(ACCOUNT, { name: "Big", actions: { skipInbox: true }, members, filterIds: [], adoptedFilterIds: [], staleFilterIds: [] });
    const cells = sheets.tab(id, "Groups").flat();
    expect(Math.max(...cells.map((c) => c.length))).toBeLessThanOrEqual(50_000);
    expect((await store.getGroup(ACCOUNT, "Big"))?.members).toHaveLength(members.length);
  });

  it("tells the app how long a group's member list may be, under Sheets' 50,000-character cell limit", () => {
    const store = new SheetsRuleStore({ tokens, spreadsheetFor: () => "x" });
    expect(store.maxGroupMembersLength).toBeLessThan(50_000);
    expect(store.maxGroupMembersLength).toBeGreaterThan(40_000);
  });
});
