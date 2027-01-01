import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CONFIG_PATH, ConfigError, loadConfig, ownerFor, parseConfig } from "../src/config.js";

const valid = {
  projectId: "my-sifter",
  ai: { provider: "gemini", model: "gemini-model", location: "us-central1" },
  accounts: [
    { address: "Me@First.example", aliases: ["me.too@first.example"], spreadsheetId: "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789" },
    { address: "me@second.example" },
  ],
};

function text(value: unknown): string {
  return JSON.stringify(value);
}

describe("the settings file", () => {
  it("reads an account's Pushover keys, and refuses keys that aren't Pushover's form without quoting them", () => {
    const pushover = { userKey: "u".repeat(30), appToken: "A1".repeat(15) };
    const config = parseConfig(text({ ...valid, accounts: [{ address: "me@first.example", pushover }, { address: "me@second.example" }] }));
    // Codes are on and reply notes off unless the settings say otherwise.
    expect(config.accounts[0]!.pushover).toEqual({ ...pushover, codes: true, replies: false });
    const chosen = parseConfig(text({ ...valid, accounts: [{ address: "me@first.example", pushover: { ...pushover, codes: false, replies: true } }] }));
    expect(chosen.accounts[0]!.pushover).toMatchObject({ codes: false, replies: true });
    expect(config.accounts[1]!.pushover).toBeUndefined();
    const secret = "s3cr3tT0kenThatIsTooShort";
    for (const bad of [{ ...pushover, appToken: secret }, { userKey: pushover.userKey }, { ...pushover, extra: secret }, { ...pushover, replies: secret }]) {
      let message = "";
      try {
        parseConfig(text({ ...valid, accounts: [{ address: "me@first.example", pushover: bad }] }));
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/accounts\.0\.pushover/);
      expect(message).not.toContain(secret);
    }
  });

  it("reads the key for rewrite rules, and refuses a short one without quoting it", () => {
    expect(parseConfig(text(valid)).rewriteKey).toBeUndefined();
    const rewriteKey = `${"Ab1+/".repeat(8)}xyz=`;
    expect(parseConfig(text({ ...valid, rewriteKey })).rewriteKey).toBe(rewriteKey);
    for (const bad of ["tooShortKey", `${rewriteKey} `]) {
      expect(() => parseConfig(text({ ...valid, rewriteKey: bad }))).toThrow(/rewriteKey: must be at least 32 random bytes in base64/);
      expect(() => parseConfig(text({ ...valid, rewriteKey: bad }))).not.toThrow(bad.trim());
    }
  });

  it("is read from a fixed path, so no environment variable chooses it", () => {
    expect(CONFIG_PATH).toBe("/etc/sifter/config.json");
  });

  it("reads accounts, aliases, the rules Sheet and the AI, with addresses in lower case", () => {
    const config = parseConfig(text(valid));
    expect(config.accounts.map((a) => a.address)).toEqual(["me@first.example", "me@second.example"]);
    expect(config.accounts[0]?.spreadsheetId).toBe("1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789");
    expect(config.ai).toEqual({ provider: "gemini", model: "gemini-model", location: "us-central1" });
    // The Pub/Sub topic is the one the setup script makes.
    expect(config.topicName).toBe("projects/my-sifter/topics/sifter-gmail");
  });

  it("gives each account its owner's addresses: the account and its aliases", () => {
    const config = parseConfig(text(valid));
    expect(ownerFor(config, "ME@first.example")?.addresses).toEqual(["me@first.example", "me.too@first.example"]);
    expect(ownerFor(config, "me@second.example")?.addresses).toEqual(["me@second.example"]);
    expect(ownerFor(config, "someone@else.example")).toBeUndefined();
  });

  it("accepts the deployment context for the AI, and no accounts at all", () => {
    const config = parseConfig(text({ ...valid, accounts: [], context: { notes: "Work mail is at first.example." } }));
    expect(config.accounts).toEqual([]);
    expect(config.context?.notes).toBe("Work mail is at first.example.");
  });

  it.each([
    ["not JSON", "{"],
    ["an unknown field (a typo would be ignored)", text({ ...valid, acounts: [] })],
    ["an unknown AI provider", text({ ...valid, ai: { ...valid.ai, provider: "other" } })],
    ["an address with +, which would clash with the +sift command address", text({ ...valid, accounts: [{ address: "me+x@first.example" }] })],
    ["an address that isn't one", text({ ...valid, accounts: [{ address: "first.example" }] })],
    ["an address with an invisible character", text({ ...valid, accounts: [{ address: "me@first.example\u200b" }] })],
    ["an address with a port or comment", text({ ...valid, accounts: [{ address: "(x)me@first.example:25" }] })],
    ["the same account twice", text({ ...valid, accounts: [{ address: "me@first.example" }, { address: "ME@first.example" }] })],
    ["an alias that repeats its account", text({ ...valid, accounts: [{ address: "me@first.example", aliases: ["Me@first.example"] }] })],
    ["a spreadsheet ID with a slash (a URL pasted in)", text({ ...valid, accounts: [{ address: "me@first.example", spreadsheetId: "https://docs.google.com/x" }] })],
    ["a bad project ID", text({ ...valid, projectId: "My Project" })],
    ["a context over 8 KB", text({ ...valid, context: { commonSenders: Array.from({ length: 200 }, (_, i) => ({ name: `Sender ${i} ${"x".repeat(60)}` })) } })],
  ])("refuses %s", (_, value) => {
    expect(() => parseConfig(value)).toThrow(ConfigError);
  });

  it("names where a problem is but never echoes the file's values, which hold addresses", () => {
    const secret = "private.person@hidden.example";
    let message = "";
    try {
      parseConfig(text({ ...valid, accounts: [{ address: secret, aliases: [42] }] }));
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("accounts.0.aliases.0");
    expect(message).not.toContain("hidden.example");
    try {
      parseConfig(`{"projectId": "${secret}`);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toContain("hidden.example");
    // An address used as a field name, a bad context and a value outside a list are not quoted either.
    for (const value of [
      { ...valid, accounts: [{ address: "me@first.example", [secret]: 1 }] },
      { ...valid, context: { [secret]: secret } },
      { ...valid, context: { notes: 42, organizations: [{ name: secret, domains: [secret, 1] }] } },
      { ...valid, ai: { ...valid.ai, provider: secret } },
    ]) {
      expect(() => parseConfig(text(value))).toThrow(ConfigError);
      try {
        parseConfig(text(value));
      } catch (error) {
        expect((error as Error).message).not.toContain("hidden.example");
      }
    }
  });

  it("reads a file saved with a byte order mark", () => {
    expect(parseConfig(`\uFEFF${text(valid)}`).projectId).toBe("my-sifter");
  });

  it("lets an alias be another account's address, since the owner may send from one mailbox as another", () => {
    const config = parseConfig(text({ ...valid, accounts: [{ address: "me@first.example", aliases: ["me@second.example"] }, { address: "me@second.example" }] }));
    expect(ownerFor(config, "me@first.example")?.addresses).toEqual(["me@first.example", "me@second.example"]);
  });

  it("is optional: with no file, Sifter manages no accounts; any other read failure is an error", async () => {
    const missing = Object.assign(new Error("no such file"), { code: "ENOENT" });
    await expect(loadConfig(async () => { throw missing; })).resolves.toBeUndefined();
    await expect(loadConfig(async () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); })).rejects.toThrow("denied");
    await expect(loadConfig(async (path) => (path === CONFIG_PATH ? text(valid) : ""))).resolves.toMatchObject({ projectId: "my-sifter" });
  });

  it("accepts the example in the hosting guide once its placeholders are filled in", () => {
    const example = readFileSync(new URL("../../../docs/sifter-config.example.json", import.meta.url), "utf8")
      .replace("<a Gemini model ID on Vertex AI>", "gemini-model")
      .replace("<the rules Sheet's ID, once Sifter has made it>", "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789");
    expect(parseConfig(example).accounts).toHaveLength(2);
  });
});
