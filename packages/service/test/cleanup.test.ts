import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { COMMAND_LABEL, commandFilter, ensureCommandFilter } from "../src/cleanup.js";

describe("the command filter", () => {
  it("labels mail to every +sift and +sifter address, marks it read and skips the inbox", () => {
    expect(commandFilter({ addresses: ["user@example.com", "User.Two@Example.org"] })).toEqual({
      criteria: { to: ["user+sift@example.com", "user+sifter@example.com", "user.two+sift@example.org", "user.two+sifter@example.org"] },
      actions: { addLabels: [COMMAND_LABEL], skipInbox: true, markRead: true },
    });
  });

  it("refuses an address with no @ rather than building a filter for the wrong address", () => {
    for (const bad of ["not-an-address", "user@", "@example.com", "a@b@example.com"]) {
      expect(() => commandFilter({ addresses: [bad] })).toThrow(bad);
    }
  });

  it("is created once, however often setup runs", async () => {
    const mail = new FakeMailProvider("user@example.com");
    const first = await ensureCommandFilter(mail, { addresses: ["user@example.com"] });
    const again = await ensureCommandFilter(mail, { addresses: ["user@example.com"] });
    expect(again).toBe(first);
    expect(mail.filters.size).toBe(1);
  });
});
