import { describe, expect, it } from "vitest";
import { findVerificationCode, looksLikeCodeEmail, verifiedSenderDomain } from "../src/verificationCode.js";
import { headersFromList } from "../src/headers.js";

describe("looksLikeCodeEmail", () => {
  it("spots the usual wordings in a subject or snippet", () => {
    for (const text of ["Your one-time password", "Your single-use code", "Authorization code", "Your temporary code", "Your code is 123456", "Your verification code", "Your one-time code for Acme", "Security code: 123456", "Acme passcode", "Your OTP is 4821", "Your sign-in code", "Use this code to log in", "2FA code"]) {
      expect(looksLikeCodeEmail(text)).toBe(true);
    }
  });
  it("ignores ordinary mail", () => {
    for (const text of ["Your March invoice", "Discount code inside: SAVE20", "Postal code changed", "Code review requested"]) {
      expect(looksLikeCodeEmail(text)).toBe(false);
    }
    for (const text of ["Your discount code is SAVE20"]) {
      expect(looksLikeCodeEmail(text)).toBe(false);
    }
  });
});

describe("findVerificationCode", () => {
  it("finds a digit code after the keyword", () => {
    expect(findVerificationCode("Acme sign-in", "Hello,\nYour verification code is 482913. It expires in 10 minutes.")).toBe("482913");
  });
  it("finds the body's code after a keyword in the subject, wherever that keyword was", () => {
    expect(findVerificationCode("Secret subject words: your verification code", "Your sign-in code is 482913.")).toBe("482913");
  });
  it("finds a code in the subject", () => {
    expect(findVerificationCode("123456 is your Acme verification code", "")).toBe("123456");
  });
  it("keeps one space or hyphen inside a code, without it", () => {
    expect(findVerificationCode("Your code", "Your verification code: 123 456")).toBe("123456");
    expect(findVerificationCode("Your code", "Security code 482-913")).toBe("482913");
  });
  it("finds a letters-and-digits code with at least one digit", () => {
    expect(findVerificationCode("Your code", "Your one-time code is K7QX2M.")).toBe("K7QX2M");
  });
  it("skips years, prices and long numbers near the keyword", () => {
    expect(findVerificationCode("Your code", "© 2026 Acme. Your verification code is 7731.")).toBe("7731");
    expect(findVerificationCode("Your code", "Your verification code expires. Order 1234567890 total $1234")).toBeUndefined();
    expect(findVerificationCode("Your code", "Verification code for your 2026 account")).toBeUndefined();
  });
  it("ignores other numbers later in the email or in a later sentence", () => {
    expect(findVerificationCode("Your code", "Your verification code is 482913. Call (800) 555-0199 for help.")).toBe("482913");
    expect(findVerificationCode("Sign in", "Verification code:\n 482913\n Acme Inc, 1200 Market Street")).toBe("482913");
    expect(findVerificationCode("Sign in", "Your code is 482913. Enter this passcode within 5 minutes. Ref 99812")).toBe("482913");
  });
  it("finds a code just before the keyword, when the subject has none", () => {
    expect(findVerificationCode("Sign in to Acme", "Hello,\n482913 is your verification code.")).toBe("482913");
  });
  it("doesn't push a promo code, even after a code keyword", () => {
    expect(findVerificationCode("Fall sale", "Your code is SAVE20.")).toBeUndefined();
    expect(findVerificationCode("Members", "Use access code VIP2026 at checkout for 20% off.")).toBeUndefined();
    expect(findVerificationCode("Your code is FALL2026 - save now", "")).toBeUndefined();
  });
  it("doesn't cut a code at the edge of the window, and skips an amount in a currency", () => {
    const pad = "x ".repeat(57);
    expect(findVerificationCode("Sign in", `Your verification code ${pad}482913 is ready`)).toBeUndefined();
    expect(findVerificationCode("Sign in", "Passcode: 1234 USD")).toBeUndefined();
  });
  it("stays fast on a huge email full of keywords", () => {
    const started = performance.now();
    expect(findVerificationCode("Your code", "otp ".repeat(100_000))).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(500);
  });
  it("doesn't push a code cut short where a long body is cut", () => {
    const body = `${"x".repeat(19_972)} verification code is 482913. ${"y".repeat(100)}`;
    expect(findVerificationCode("Sign in", body)).toBeUndefined();
    // Nor one that ends just before the cap, whose next characters ("5678", "dollars") were cut off.
    const near = `${"x".repeat(19_973)} verification code is 1234 5678. ${"y".repeat(100)}`;
    expect(findVerificationCode("Sign in", near)).toBeUndefined();
  });
  it("doesn't take the tail of a longer number, or letters glued to a code", () => {
    expect(findVerificationCode("Your code", "Your verification code: 123 4567890")).toBeUndefined();
    expect(findVerificationCode("Your code", "Passcode: 1234usd")).toBeUndefined();
  });
  it("finds a code on its own line above \"use this code to verify\", whatever the layout around it (#194)", () => {
    const body = `Your safety comes first.\nACME\n679817\n${" \n".repeat(60)}Use this code to verify your account. It will expire in 10 minutes.\nP.O. Box 20706`;
    expect(looksLikeCodeEmail("Use this code to verify your account")).toBe(true);
    expect(findVerificationCode("Your Acme® Account Verification Code", body)).toBe("679817");
    expect(findVerificationCode("Hello", "SAVE20\nUse this code to verify your 20% discount")).toBeUndefined();
    expect(findVerificationCode("Hello", "Use this code to verify your account: 679817")).toBe("679817");
    expect(findVerificationCode("Hello", "679817\nUse this code to verify your account ending in 4821.")).toBe("679817");
    expect(findVerificationCode("Hello", "Use this code to verify your account ending in\n  4821:\n\n679817")).toBe("679817");
    // A wrong code is worse than none: a number in running text isn't the code.
    for (const other of ["Customer ID 884422\n\nUse this code to verify your account.\n\n123456", "Hi USER1234,\nUse this code to verify your account.", "Use this code to verify your account ending in 4821.",
      "Customer ID\n884422\n\nUse this code to verify your account:\n123456", "884422\nHello,\nUse this code to verify your account: 123456", "Use this code to verify the account ending in\n4821",
      "Use this code to verify your account for customer number\n884422 today", "Use this code to verify your account for order: 5551234 now, code below"]) {
      expect(findVerificationCode("Hello", other)).toBeUndefined();
    }
    // Numbers on two lines aren't one code.
    expect(findVerificationCode("Verification code", "123\n\n4567\nUse this code to verify your account")).toBe("4567");
  });
  it("finds nothing without a keyword", () => {
    expect(findVerificationCode("Invoice", "Invoice 482913 is attached.")).toBeUndefined();
  });
  it("gives up rather than guess when keywords point to different codes", () => {
    expect(findVerificationCode("Codes", "Your verification code is 111111. Your backup passcode is 222222.")).toBeUndefined();
    expect(findVerificationCode("Security code 111111", "Your security code is 222222.")).toBeUndefined();
  });
});

describe("verifiedSenderDomain", () => {
  const headers = (from: string, results: string[]) =>
    headersFromList([{ name: "From", value: from }, ...results.map((value) => ({ name: "Authentication-Results", value }))]);

  it("is the From domain when the receiving server saw it DKIM-signed by that domain", () => {
    expect(verifiedSenderDomain(headers("Acme <no-reply@acme.example>", ["mx.google.com; dkim=pass header.i=@acme.example header.s=s1; spf=pass"]))).toBe("acme.example");
  });
  it("accepts a signature by the From domain's parent, or a subdomain of it", () => {
    expect(verifiedSenderDomain(headers("no-reply@mail.acme.example", ["mx.google.com; dkim=pass header.d=acme.example"]))).toBe("acme.example");
    expect(verifiedSenderDomain(headers("no-reply@acme.example", ["mx.google.com; dkim=pass header.d=mail.acme.example"]))).toBe("mail.acme.example");
  });
  it.each([
    ["a platform's signature for a name on it", "login@shop.myshopify.com", "myshopify.com"],
    ["a signature by a name on a platform for the platform", "support@duckdns.org", "someone.duckdns.org"],
  ])("refuses %s (#231)", (_what, from, signer) => {
    expect(verifiedSenderDomain(headers(from, [`mx.google.com; dkim=pass header.d=${signer}`]))).toBeUndefined();
  });
  it.each([
    ["the name's own", "login@shop.myshopify.com", "shop.myshopify.com"],
    ["the platform's own, for its own mail", "no-reply@myshopify.com", "myshopify.com"],
    ["a subdomain's of a name on a platform", "login@shop.myshopify.com", "mail.shop.myshopify.com"],
  ])("accepts %s signature, also beside the platform's (#231)", (_what, from, signer) => {
    expect(verifiedSenderDomain(headers(from, [`mx.google.com; dkim=pass header.d=myshopify.com; dkim=pass header.d=${signer}`]))).toBe(signer);
  });
  it("refuses an unsigned message, a failed signature, another domain's signature, and a lower forged header", () => {
    expect(verifiedSenderDomain(headers("no-reply@bank.example", []))).toBeUndefined();
    expect(verifiedSenderDomain(headers("no-reply@bank.example", ["mx.google.com; dkim=fail header.d=bank.example"]))).toBeUndefined();
    expect(verifiedSenderDomain(headers("no-reply@bank.example", ["mx.google.com; dkim=pass header.d=evil.example"]))).toBeUndefined();
    expect(verifiedSenderDomain(headers("no-reply@bank.example", ["mx.google.com; dkim=pass header.d=evil.example", "x; dkim=pass header.d=bank.example"]))).toBeUndefined();
    expect(verifiedSenderDomain(headers("no-reply@notbank.example", ["mx.google.com; dkim=pass header.d=bank.example"]))).toBeUndefined();
    // Only Gmail's own stamp: one another server wrote (or a sender, on mail Gmail didn't receive) doesn't count.
    expect(verifiedSenderDomain(headers("no-reply@bank.example", ["attacker.example; dkim=pass header.d=bank.example"]))).toBeUndefined();
  });
});
