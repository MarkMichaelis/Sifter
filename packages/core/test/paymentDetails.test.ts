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
    for (const text of ["", "Total items: 3", "Total 3 items", "Amount: 50%", "Subtotal: 12.00", "Sub-total: 12.00", "Total: 1.234,50", "Total: 96.515", "Amounts: 5.00", "Total saved: 5.00", "Total: $1 234.50", "Total: EUR 1 234,50", "Total: CAD 1\u00a0234,50", "Total: $ 1 000", "Tax total: $1.00", "Discount total: $5.00", "Minimum payment amount: $25.00", "Min. payment amount: $25.00", "Prev. total: $4.00", "% of total: 12.50", "Your minimum\npayment amount is $25.00", "The estimated\n total: $120.00", "Min.\ntotal: $4.00", "the minimum payment\namount of $25.00 by", "Your estimated order\ntotal is $120.00 and", "Total: $9\u034f651.00", "Total: $9\u2800651.00", "Total: $96 51"]) {
      expect(amount(text), text).toBeUndefined();
    }
    for (const text of ["", "Due date: Dec 21, 2026", "Date of birth: 01/02/2003", "Date: 99/99/2026", "Update: 12/21/2026", "Date: Dec 21, 20267", "Next payment date: Jan 21, 2027", "Statement date: Dec 1, 2026", "Expiration date: 12/31/2027", "Due-date: Dec 30, 2026", "Sched. payment date: 1/5/2027", "Date: Dec 21, 2026 - Jan 20, 2027", "Your next\npayment date is January 21, 2027.", "Statement\ndate: 12/01/2026", "Your next payment\ndate is January 21, 2027.", "Your next auto-pay\ndate is January 21, 2027."]) {
      expect(date(text), text).toBeUndefined();
    }
  });

  it("finds nothing when the best label has two different values, and one when it repeats the same", () => {
    expect(amount("Total: $5.00\nTotal: $6.00")).toBeUndefined();
    expect(amount("Total: $5.00\nTotal: $5.00")).toBe("$5.00");
    expect(date("Payment date: 12/21/2026\nPayment date: 12/22/2026")).toBeUndefined();
    expect(amount("Total: $5.00\nYour total: 5.00")).toBe("$5.00");
    expect(amount("Total: $5.00\nTotal: \u20ac5.00")).toBeUndefined();
  });

  it("finds nothing when values stand in a row of their own, away from their labels", () => {
    expect(amount("Subtotal\n\nTax\n\nTotal\n\n$40.00\n\n$5.00\n\n$45.00")).toBeUndefined();
    expect(amount("Subtotal\nPayment date\nTotal\n$40.00\nDec 21, 2026\n$45.00")).toBeUndefined();
    expect(amount("Total | $40.00 | $5.00 | $45.00")).toBeUndefined();
    expect(date("Order date\n\nPayment date\n\nDec 1, 2026\n\nDec 21, 2026")).toBeUndefined();
  });

  it("prefers the total to its parts, and skips a label with another word before it", () => {
    expect(amount("Payment amount: $95.00\nFee: $1.51\nTotal: $96.51")).toBe("$96.51");
    expect(amount("Amount: $95.00\nTotal: $96.51")).toBe("$96.51");
    expect(amount("Subtotal: $10.00\nTax total: $1.00\nTotal due: $11.00")).toBe("$11.00");
    expect(amount("Your payment has been scheduled.\nPayment amount: $50.00")).toBe("$50.00");
    expect(amount("Order summary\nTotal: $45.00")).toBe("$45.00");
    expect(amount("Tax\n\n$1.00\n\nTotal\n\n$45.00")).toBe("$45.00");
    expect(amount("Fee $1.51 Total $96.51")).toBe("$96.51");
    expect(date("Payment date: Dec 21, 2026\nNext payment date: Jan 21, 2027")).toBe("Dec 21, 2026");
    expect(amount("Paid on Dec 21, 2026. Total: $96.51")).toBe("$96.51");
    expect(date("Your bill was paid on Dec 21, 2026.")).toBe("Dec 21, 2026");
  });

  it("returns plain letters and digits, whatever look-alikes the email uses", () => {
    expect(amount("Total: $1,\u200c234.50")).toBe("$1,234.50");
    expect(amount("Total: U\u017fD 5.00")).toBe("UsD 5.00");
    expect(date("Payment date: \u017fept 5, 2026")).toBe("sept 5, 2026");
  });

  it("carries no other text, and stays quick on a huge body", () => {
    expect(amount("Total: $5.00 https://evil.example/pay")).toBe("$5.00");
    const started = Date.now();
    expect(amount("total ".repeat(200_000))).toBeUndefined();
    expect(date("payment date ".repeat(200_000))).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1000);
    // One long run without a space, up to the limit.
    for (let i = 0; i < 20; i++) expect(amount(`${"x".repeat(19_995)} tail tail`)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1000);
    // A value cut by the limit is not read as a shorter one.
    expect(amount(`${"x".repeat(19_988)} Total: $12.34`)).toBeUndefined();
  });
});
