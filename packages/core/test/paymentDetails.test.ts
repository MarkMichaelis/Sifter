import { describe, expect, it } from "vitest";
import { findPaymentDetail } from "../src/index.js";

const amount = (text: string) => findPaymentDetail("amount", text);
const date = (text: string) => findPaymentDetail("date", text);

/** A utility's payment email, as its table's cells become lines of text. */
const RECEIPT = "Confirmation number:\u00a0\n\n20077\n\nPayment date:\u00a0\n\nDec 21, 2026\n\nPayment amount:\u00a0\n\n95.00\n\nProcessing Fee:\n\n1.51\n\nTotal amount charged:\n\n96.51\n\nDate due:\n\nDec 30, 2026\n\nAccount number:\n\nA0001";

describe("findPaymentDetail", () => {
  it("reads the total and the payment date from a receipt's table, over the other amounts and dates", () => {
    expect(amount(RECEIPT)).toBe("96.51");
    expect(date(RECEIPT)).toBe("Dec 21, 2026");
  });

  it("reads amounts written with a currency, thousands or as whole money", () => {
    expect(amount("Total: $1,234.50")).toBe("$1,234.50");
    expect(amount("Amount paid: 20.00 USD.")).toBe("20.00 USD");
    expect(amount("Payment amount is US$ 45")).toBe("US$45");
    expect(amount("*Order total:* \u20ac12.00")).toBe("\u20ac12.00");
  });

  it("reads the usual ways to write a date", () => {
    expect(date("Payment date: Monday, December 21 2026")).toBe("December 21 2026");
    expect(date("Paid on 21 Dec 2026.")).toBe("21 Dec 2026");
    expect(date("Transaction date: 12/21/2026")).toBe("12/21/2026");
    expect(date("Date: 2026-12-21")).toBe("2026-12-21");
  });

  it("finds nothing rather than take another number", () => {
    for (const text of ["", "Total items: 3", "Total 3 items", "Amount: 50%", "Subtotal: 12.00", "Sub-total: 12.00", "Total: 1.234,50", "Total: 96.515", "Amounts: 5.00", "Total saved: 5.00"]) {
      expect(amount(text), text).toBeUndefined();
    }
    for (const text of ["", "Due date: Dec 21, 2026", "Date of birth: 01/02/2003", "Date: 99/99/2026", "Update: 12/21/2026", "Date: Dec 21, 20267"]) {
      expect(date(text), text).toBeUndefined();
    }
  });

  it("finds nothing when the best label has two different values, and one when it repeats the same", () => {
    expect(amount("Total: $5.00\nTotal: $6.00")).toBeUndefined();
    expect(amount("Total: $5.00\nTotal: $5.00")).toBe("$5.00");
    expect(date("Payment date: 12/21/2026\nPayment date: 12/22/2026")).toBeUndefined();
  });

  it("carries no other text, and stays quick on a huge body", () => {
    expect(amount("Total: $5.00 https://evil.example/pay")).toBe("$5.00");
    const started = Date.now();
    expect(amount("total ".repeat(200_000))).toBeUndefined();
    expect(date("payment date ".repeat(200_000))).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1000);
    // A value cut by the limit is not read as a shorter one.
    expect(amount(`${"x".repeat(19_988)} Total: $12.34`)).toBeUndefined();
  });
});
