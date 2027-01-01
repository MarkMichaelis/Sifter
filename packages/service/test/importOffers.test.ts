import { describe, expect, it } from "vitest";
import { FirestoreAccountSettingsStore } from "../src/firestoreStore.js";
import { InMemoryImportOffers, type ImportOffers } from "../src/firstRun.js";
import { FakeFirestore } from "./fakeFirestore.js";

const ACCOUNT = "user@example.com";
const NOW = Date.UTC(2026, 11, 7);

function firestore() {
  const fake = new FakeFirestore();
  return { fake, store: new FirestoreAccountSettingsStore({ projectId: "p", getToken: async () => "test-token", fetch: fake.fetch, sleep: async () => {} }) };
}

describe.each([
  ["in memory", (): ImportOffers => new InMemoryImportOffers()],
  ["Firestore", (): ImportOffers => firestore().store],
])("the first-import offers (%s)", (_, make) => {
  it("give one attempt at a time the claim, until it is released or runs out", async () => {
    const offers = make();
    const first = await offers.claim(ACCOUNT, NOW, 1000);
    expect(first.status).toBe("claimed");
    expect(await offers.claim("User@Example.com", NOW + 999, 1000)).toEqual({ status: "busy" });
    expect((await offers.claim("other@example.com", NOW, 1000)).status).toBe("claimed");
    const second = await offers.claim(ACCOUNT, NOW + 1000, 1000);
    expect(second.status).toBe("claimed");
    // The first attempt lost its claim, so its release frees nothing.
    await offers.release(ACCOUNT, (first as { token: string }).token);
    expect(await offers.claim(ACCOUNT, NOW + 1001, 1000)).toEqual({ status: "busy" });
    await offers.release(ACCOUNT, (second as { token: string }).token);
    expect((await offers.claim(ACCOUNT, NOW + 1002, 1000)).status).toBe("claimed");
  });

  it("give no claim once offered, and remember when the last attempt started", async () => {
    const offers = make();
    expect(await offers.status(ACCOUNT)).toEqual({ offered: false });
    const claim = await offers.claim(ACCOUNT, NOW, 1000);
    await offers.recordBackup(ACCOUNT, ["json", "xml"]);
    await offers.release(ACCOUNT, (claim as { token: string }).token);
    expect(await offers.status(ACCOUNT)).toEqual({ offered: false, attemptedAt: NOW });
    // The next attempt's claim keeps the backup, or each run would make another.
    const again = await offers.claim(ACCOUNT, NOW, 1000);
    expect(await offers.backupOf(ACCOUNT)).toEqual(["json", "xml"]);
    await offers.release(ACCOUNT, (again as { token: string }).token);
    await offers.markOffered(ACCOUNT);
    expect(await offers.claim(ACCOUNT, NOW + 5000, 1000)).toEqual({ status: "done" });
    expect(await offers.status(ACCOUNT)).toEqual({ offered: true, attemptedAt: NOW });
    expect(await offers.backupOf(ACCOUNT)).toEqual(["json", "xml"]);
  });
});

describe("the first-import offers in Firestore", () => {
  it("find their own claim when its commit landed but the answer was lost", async () => {
    const t = firestore();
    t.fake.loseNextCommitReply = true;
    expect((await t.store.claim(ACCOUNT, NOW, 1000)).status).toBe("claimed");
  });
});
