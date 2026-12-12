import { describe, expect, it } from "vitest";
import { withoutSignOff } from "../src/index.js";

describe("dropping a sign-off from a short reply", () => {
  it("drops a closing word and the name lines after it", () => {
    expect(withoutSignOff("yes\n\nThanks,\nAlex")).toBe("yes");
    expect(withoutSignOff("yes\nThanks,\nAlex")).toBe("yes");
    expect(withoutSignOff("Yes.\n\nThank you!\nAlex B.")).toBe("Yes.");
    expect(withoutSignOff("undo\n\nBest regards,\nAnne-Marie O'Neil\n")).toBe("undo");
    expect(withoutSignOff("yes\n\nThanks, Alex")).toBe("yes");
    expect(withoutSignOff("yes\n\nCheers")).toBe("yes");
    expect(withoutSignOff("yes\n\nSent from my iPhone")).toBe("yes");
    expect(withoutSignOff("yes\nThanks\nAlex\n\nSent from my Pixel")).toBe("yes");
    expect(withoutSignOff("yes\nThanks,\u00A0Alex O\u2019Neil")).toBe("yes");
    // A name that is also a verb is still a name.
    expect(withoutSignOff("yes\n\nThanks,\nMark")).toBe("yes");
    expect(withoutSignOff("yes\nThanks, Mark Surname")).toBe("yes");
  });

  it("keeps any other words, so an instruction after yes is never dropped", () => {
    expect(withoutSignOff("yes")).toBe("yes");
    expect(withoutSignOff("yes\narchive them too")).toBe("yes\narchive them too");
    expect(withoutSignOff("yes\nAlex")).toBe("yes\nAlex");
    expect(withoutSignOff("yes\n\nThanks, but also label them Bills")).toBe("yes\n\nThanks, but also label them Bills");
    expect(withoutSignOff("yes\nThanks\nalso archive them\nAlex")).toBe("yes\nThanks\nalso archive them\nAlex");
    expect(withoutSignOff("yes\nThanks\nAlex\nalso archive them")).toBe("yes\nThanks\nAlex\nalso archive them");
    expect(withoutSignOff("Thanks")).toBe("Thanks");
    for (const kept of ["yes\nThanks\nWait", "yes\nThanks\nDon't", "yes\nTHANKS\nNO", "yes\nBest\nNot Bills", "yes\nThanks, But Archive Them", "yes\nBest Buy", "yes\nThanks, Alex\nKeep Them", "yes\nThanks\nNevermind", "yes\nThanks\nWait-No", "yes\nThanks\nInbox Too", "yes\nThanks\nMark Read", "yes\nThanks\nMark Important", "yes\nThanks\nNotify Me", "yes\nThanks\nForward", "undo\nThanks, Yes"]) {
      expect(withoutSignOff(kept)).toBe(kept);
    }
    expect(withoutSignOff("yes\nSent from my bank should be starred too")).toBe("yes\nSent from my bank should be starred too");
    expect(withoutSignOff("yes\n\nThanks, archive them")).toBe("yes\n\nThanks, archive them");
    expect(withoutSignOff("yes\nthanks\narchive them")).toBe("yes\nthanks\narchive them");
  });
});

describe("a sign-off line that is very long", () => {
  it("is read quickly, and kept when it holds more than spacing", () => {
    const long = "yes\nThanks," + " ".repeat(80_000) + "\u2028x";
    const started = Date.now();
    expect(withoutSignOff(long)).toBe(long);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
