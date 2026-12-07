import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { createApp, InMemoryChangeStore, InMemoryRuleStore, type BackupStore, type CallerContext } from "../src/index.js";

const ctx: CallerContext = { account: "user@example.com", ownerAddresses: ["user@example.com"], channel: "email" };

describe("backing up existing filters", () => {
  it("saves every filter as JSON and as Gmail-importable XML, and says how many forward mail", async () => {
    const mail = new FakeMailProvider("user@example.com");
    await mail.createFilter({ from: ["a@b.example"] }, { skipInbox: true });
    mail.addExistingFilter({ criteria: { query: "invoice" }, addLabels: [], removeLabels: [], forward: "someone@else.example" });
    const saved: Array<{ account: string; name: string; mimeType: string; content: string }> = [];
    const backups: BackupStore = {
      async save(account, name, mimeType, content) {
        saved.push({ account, name, mimeType, content });
        return `file-${saved.length}`;
      },
    };
    const app = createApp({ mail, changes: new InMemoryChangeStore(), rules: new InMemoryRuleStore(), backups, now: () => Date.UTC(2026, 11, 7) });
    const result = await app.backupFilters(ctx);
    expect(result).toEqual({ filters: 2, forwarding: 1, fileIds: ["file-1", "file-2"] });
    expect(saved.map((s) => [s.name, s.mimeType])).toEqual([
      ["Sifter filter backup 2026-12-07T00-00-00Z.json", "application/json"],
      ["Sifter filter backup 2026-12-07T00-00-00Z.xml", "application/xml"],
    ]);
    expect(JSON.parse(saved[0]!.content).filters).toHaveLength(2);
    expect(saved[1]!.content).toContain("forwardTo");
  });

  it("refuses to back up when no backup store is configured", async () => {
    const app = createApp({ mail: new FakeMailProvider("user@example.com"), changes: new InMemoryChangeStore(), rules: new InMemoryRuleStore() });
    await expect(app.backupFilters(ctx)).rejects.toThrow(/backup/i);
  });
});
