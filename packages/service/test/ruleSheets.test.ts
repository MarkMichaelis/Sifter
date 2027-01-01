import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { FirestoreAccountSettingsStore } from "../src/firestoreStore.js";
import { createRuleSheets } from "../src/wiring.js";
import { FakeFirestore } from "./fakeFirestore.js";

const config = parseConfig(
  JSON.stringify({
    projectId: "my-sifter",
    ai: { provider: "gemini", model: "gemini-model", location: "us-central1" },
    accounts: [{ address: "set@example.com", spreadsheetId: "ConfiguredSheet0000000000" }, { address: "User@Example.com" }],
  }),
);

function setup() {
  const fake = new FakeFirestore();
  const settings = new FirestoreAccountSettingsStore({ projectId: "p", getToken: async () => "test-token", fetch: fake.fetch, sleep: async () => {} });
  const created: string[] = [];
  const sheets = createRuleSheets(config, settings, async (account) => {
    created.push(account);
    return `Made${created.length}Sheet000000000000000`;
  });
  return { fake, settings, created, sheets };
}

describe("the rules Sheet of each account", () => {
  it("is the configured one when the settings file names it", async () => {
    const t = setup();
    await t.sheets.prepare("SET@example.com");
    expect(t.sheets.spreadsheetFor("set@example.com")).toBe("ConfiguredSheet0000000000");
    expect(t.created).toEqual([]);
  });

  it("is made by Sifter on first use, kept in Firestore, and made only once", async () => {
    const t = setup();
    expect(t.sheets.spreadsheetFor("user@example.com")).toBeUndefined();
    await Promise.all([t.sheets.prepare("user@example.com"), t.sheets.prepare("USER@example.com")]);
    expect(t.created).toEqual(["user@example.com"]);
    expect(t.sheets.spreadsheetFor("user@example.com")).toBe("Made1Sheet000000000000000");
    expect(await t.settings.getSpreadsheetId("user@example.com")).toBe("Made1Sheet000000000000000");
    // Another instance (or a restart) finds it there rather than making another.
    const again = createRuleSheets(config, t.settings, async () => {
      throw new Error("must not make a second Sheet");
    });
    await again.prepare("user@example.com");
    expect(again.spreadsheetFor("user@example.com")).toBe("Made1Sheet000000000000000");
  });

  it("uses the Sheet another instance stored first, if it lost the race", async () => {
    const t = setup();
    const winner = createRuleSheets(config, t.settings, async () => {
      // The other instance stores its Sheet while this one is making its own.
      await t.settings.setSpreadsheetIdIfAbsent("user@example.com", "WinnerSheet00000000000000");
      return "LoserSheet000000000000000";
    });
    await winner.prepare("user@example.com");
    expect(winner.spreadsheetFor("user@example.com")).toBe("WinnerSheet00000000000000");
  });

  it("tries again after a failure, rather than remembering it", async () => {
    const t = setup();
    let fail = true;
    const sheets = createRuleSheets(config, t.settings, async () => {
      if (fail) throw new Error("Drive unavailable");
      return "Made1Sheet000000000000000";
    });
    await expect(sheets.prepare("user@example.com")).rejects.toThrow("Drive unavailable");
    fail = false;
    await sheets.prepare("user@example.com");
    expect(sheets.spreadsheetFor("user@example.com")).toBe("Made1Sheet000000000000000");
  });

  it("keeps the Sheet's ID apart from the account's history cursor, which is rewritten whole", async () => {
    const t = setup();
    await t.sheets.prepare("user@example.com");
    const names = [...t.fake.docs.keys()];
    expect(names).toEqual(["projects/p/databases/(default)/documents/sifterAccounts/user@example.com/settings/rules"]);
  });
});

describe("whether the first import was offered", () => {
  it("is kept per account in Firestore, in any case, apart from the rules Sheet's ID", async () => {
    const t = setup();
    expect((await t.settings.status("user@example.com")).offered).toBe(false);
    await t.settings.markOffered("User@Example.com");
    expect((await t.settings.status("user@example.com")).offered).toBe(true);
    expect((await t.settings.status("set@example.com")).offered).toBe(false);
    expect(await t.settings.getSpreadsheetId("user@example.com")).toBeUndefined();
  });

  it("keeps the first import's backup, so a retry makes no other", async () => {
    const t = setup();
    expect(await t.settings.backupOf("user@example.com")).toBeUndefined();
    await t.settings.recordBackup("USER@example.com", ["json-1", "xml-1"]);
    expect(await t.settings.backupOf("user@example.com")).toEqual(["json-1", "xml-1"]);
    await t.settings.markOffered("user@example.com");
    expect(await t.settings.backupOf("user@example.com")).toEqual(["json-1", "xml-1"]);
    expect((await t.settings.status("user@example.com")).offered).toBe(true);
  });
});
