import { describe, expect, it } from "vitest";
import { readPlanApproval } from "../src/index.js";

describe("reading an answer to a consolidation plan", () => {
  it("reads a plain yes as every item, and yes with numbers as those items", () => {
    expect(readPlanApproval("yes")).toEqual({ all: true });
    expect(readPlanApproval("  Yes.\n\nThanks")).toEqual({ all: true });
    expect(readPlanApproval("yes 1 3")).toEqual({ numbers: [1, 3] });
    expect(readPlanApproval("Yes 2, 4 and 7")).toEqual({ numbers: [2, 4, 7] });
    expect(readPlanApproval("yes 3 3 1")).toEqual({ numbers: [1, 3] });
    expect(readPlanApproval("Yes\n1 and 3")).toEqual({ numbers: [1, 3] });
    expect(readPlanApproval("yes 1 2\n3")).toEqual({ numbers: [1, 2, 3] });
    expect(readPlanApproval("yes\n\n-- \nSent from my phone")).toEqual({ all: true });
    expect(readPlanApproval("yes 1 3\nThanks,\nMark")).toEqual({ numbers: [1, 3] });
  });

  it("reads anything else as no approval", () => {
    for (const text of ["", "no", "yes please but not 2", "yes, except 3", "maybe yes", "yes 1-3", "yes 0", "yesterday", "yes 1 3 and delete the rest", "yes\nbut not 2", "Yes\nexcept 3"]) {
      expect(readPlanApproval(text)).toBeUndefined();
    }
  });
});
