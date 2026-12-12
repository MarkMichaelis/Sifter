import { describe, expect, it } from "vitest";
import { withoutSignOff } from "../src/index.js";

describe("dropping a sign-off from a short reply", () => {
  it("drops a closing word and the name lines after it", () => {
    expect(withoutSignOff("yes\n\nThanks,\nMark")).toBe("yes");
    expect(withoutSignOff("yes\nThanks,\nMark")).toBe("yes");
    expect(withoutSignOff("Yes.\n\nThank you!\nMark M.")).toBe("Yes.");
    expect(withoutSignOff("undo\n\nBest regards,\nAnne-Marie O'Neil\n")).toBe("undo");
    expect(withoutSignOff("yes\n\nThanks, Mark")).toBe("yes");
    expect(withoutSignOff("yes\n\nCheers")).toBe("yes");
    expect(withoutSignOff("yes\n\nSent from my iPhone")).toBe("yes");
    expect(withoutSignOff("yes\nThanks\nMark\n\nSent from my Pixel")).toBe("yes");
  });

  it("keeps any other words, so an instruction after yes is never dropped", () => {
    expect(withoutSignOff("yes")).toBe("yes");
    expect(withoutSignOff("yes\narchive them too")).toBe("yes\narchive them too");
    expect(withoutSignOff("yes\nMark")).toBe("yes\nMark");
    expect(withoutSignOff("yes\n\nThanks, but also label them Bills")).toBe("yes\n\nThanks, but also label them Bills");
    expect(withoutSignOff("yes\nThanks\nalso archive them\nMark")).toBe("yes\nThanks\nalso archive them\nMark");
    expect(withoutSignOff("yes\nThanks\nMark\nalso archive them")).toBe("yes\nThanks\nMark\nalso archive them");
    expect(withoutSignOff("Thanks")).toBe("Thanks");
    expect(withoutSignOff("yes\n\nThanks, archive them")).toBe("yes\n\nThanks, archive them");
    expect(withoutSignOff("yes\nthanks\narchive them")).toBe("yes\nthanks\narchive them");
  });
});
