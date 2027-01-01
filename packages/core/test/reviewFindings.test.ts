/**
 * Regression tests for the independent review of the core package (issue #8).
 * Each block reproduces a finding before the fix.
 */
import { describe, expect, it } from "vitest";
import { parseAddress, parseAddressList, parseHeaderBlock, parseListId } from "../src/headers.js";
import { identifySender } from "../src/senderIdentity.js";
import { suggestMatch } from "../src/matchSelection.js";
import { Actions, Criteria } from "../src/rules.js";
import { toGmailFilterCriteria, toGmailSearchQuery } from "../src/gmailQuery.js";
import { extractCommand, extractCommandText, readCommandOptions } from "../src/commandText.js";
import { OWNER } from "./fixtures.js";

const headers = (...lines: string[]) => parseHeaderBlock(lines.join("\r\n"));

describe("finding 7: an unconfigured group's own List-ID", () => {
  it("is never used as the match", () => {
    const identity = identifySender(
      headers(
        "From: \"'Some Newsletter' via Other Group\" <othergroup@example.org>",
        "To: othergroup@example.org",
        "Delivered-To: user@example.com",
        "List-ID: <othergroup.example.org>",
        "X-Original-From: Some Newsletter <news@newsletter.example>",
      ),
      OWNER,
    );
    expect(identity.listId).toBeUndefined();
    const suggestion = suggestMatch(identity);
    expect(suggestion.criteria.listId).toBeUndefined();
    expect(suggestion.criteria.from).not.toContain("othergroup.example.org");
  });
});

describe("finding 8: owner detection", () => {
  it("treats the owner's plus aliases as the owner", () => {
    const identity = identifySender(
      headers("From: Me <user+news@example.com>", "To: user@example.com", "Reply-To: News <news@sender.example>"),
      OWNER,
    );
    expect(identity.appearsFromOwner).toBe(true);
    expect(identity.address).toBe("news@sender.example");
  });

  it("does not trust a To header that merely repeats the sender", () => {
    const identity = identifySender(
      headers("From: Acme <news@acme.example>", "To: news@acme.example", "Delivered-To: user@example.com"),
      OWNER,
    );
    expect(identity.appearsFromOwner).toBe(false);
    expect(identity.address).toBe("news@acme.example");
    expect(suggestMatch(identity).criteria).toEqual({ from: ["news@acme.example"] });
  });

  it("still treats a group that rewrites From as the owner when it is the delivery address", () => {
    const identity = identifySender(
      headers("From: Group <family@example.org>", "Delivered-To: family@example.org", "Reply-To: Shop <deals@shop.example>"),
      OWNER,
    );
    expect(identity.appearsFromOwner).toBe(true);
    expect(identity.address).toBe("deals@shop.example");
  });
});

describe("finding 9: confirm and apply", () => {
  it.each([
    "Apply the Receipts label to these",
    "Don't apply yet, show me a preview",
    "Archive mail asking me to confirm my subscription",
    "Label these 'Order confirmed'",
  ])("does not skip the preview for %j", (text) => {
    expect(readCommandOptions(text).applyWithoutPreview).toBe(false);
  });

  it.each(["Archive these. Confirm.", "Archive these\nconfirm", "Label these Receipts. Apply!", "Archive these. Please confirm."])(
    "skips the preview for a standalone instruction %j",
    (text) => {
      expect(readCommandOptions(text, { quoteRemoved: true }).applyWithoutPreview).toBe(true);
    },
  );

  it("fails closed when a reply's quoted text could not be found", () => {
    const { text, quoteFound } = extractCommand("Archive these\n\nApply now to win a prize!\nApply");
    expect(quoteFound).toBe(false);
    expect(readCommandOptions(text, { quoteRemoved: quoteFound }).applyWithoutPreview).toBe(false);
  });

  it("strips German Outlook quoted headers", () => {
    const body = "Archive these\n\nVon: Shop <deals@shop.example>\nGesendet: Montag\nApply now!";
    expect(extractCommandText(body)).toBe("Archive these");
  });

  it("strips a three-line Gmail attribution", () => {
    const body = "Archive these\n\nOn Mon, Dec 7, 2026 at 9:00 AM Some Very Long Newsletter Name\n<news@sender.example>\nwrote:\n> hi";
    expect(extractCommandText(body)).toBe("Archive these");
  });

  it("recognizes more ways of saying new mail only", () => {
    for (const text of ["Archive these, do not process my inbox", "archive this sender, don't process existing mail", "new mail only"]) {
      expect(readCommandOptions(text).newMailOnly, text).toBe(true);
    }
  });

  it("recognizes from-now-on and future-mail ways of saying new mail only (#84)", () => {
    for (const text of [
      "future mail only, do the inbox too", "going forward only and do the inbox", "not retroactively, include the inbox", "just new mail from now on. inbox too",
      "Archive these, future mail only", "only future messages", "only incoming mail", "upcoming emails only", "just new messages",
      "from now on only", "only from now on", "Label these going forward only", "only going forward", "from here on out only",
      "don't apply it retroactively", "do not apply this retroactively", "not retroactive", "non-retroactive please", "never retroactively",
      // Review round 1: singular "email", "apply to", "on", "retro-active", "make it retroactive", "forwards".
      "new email only", "only new email", "only apply to new mail", "only on new mail", "not retro-active", "don't make it retroactive", "only going forwards",
    ]) {
      expect(readCommandOptions(text), text).toMatchObject({ newMailOnly: true, includeInbox: false });
    }
    // "From now on" alone says what the rule does, not that the inbox is left alone.
    for (const text of ["From now on, archive these", "Going forward, label these Receipts", "archive future mail from this sender", "label new mail from them", "is it retroactive?", "apply it retroactively",
      // Review round 1: a negated "only" or "just", and "only" that leads into what the rule does.
      "Not just new mail, do the inbox too", "not only future mail - the inbox as well", "not just going forward, existing mail too", "not only from now on", "isn't just for new mail",
      "From now on only archive mail from Acme", "going forward only label these if they have attachments", "I'm just going forward this to you"]) {
      expect(readCommandOptions(text).newMailOnly, text).toBe(false);
    }
    // Long runs of spaces around the words are read quickly.
    const started = Date.now();
    for (const hostile of [`not${" ".repeat(100_000)}only`, `from now on only${" ".repeat(100_000)}x`, `${"not just ".repeat(20_000)}x`, `${"from here on ".repeat(20_000)}only x`, `${"only ".repeat(30_000)}going`]) readCommandOptions(hostile);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("doesn't read a negated only as new mail only, reads a question about not retroactive, and a few more phrasings (#94)", () => {
    for (const text of [
      "only applies to new mail", "only apply the label to new mail", "only affect new mail", "from now on only - thanks", "from now on only thanks", 'Archive these "from now on only"',
      "Archive these. Not retroactive.",
      // Review round 1: wrapped lines, tag questions, two-word objects, "the new mail", "aint"/"mustnt" aren't negations of these.
      "this is not\nretroactive", "Archive these. Do not apply it\nretroactively.", "archive these, not retroactively, ok?", "Not retroactive!?", "Not retroactive\nIs that ok?",
      "only apply the receipts label to new mail", "only apply this rule to incoming emails", "only applies to the new mail", "from now on only.",
      // Review round 2: a request written as a question, curly quotes, Windows line breaks.
      "Could you archive these, not retroactively?", "Can you archive mail from Acme, but not retroactively?", "Can you make this not retroactive?",
      "Will you archive these - not retroactively?", "Do not apply it retroactively, ok?", "Do not make this retroactive?", 'Archive these “from now on only”', "this is not\r\nretroactive",
      // Review round 3: "just" with no object or a pronoun still counts; a word ending in "not" isn't a negation.
      "just apply it to new mail", "just apply to new mail", "just apply this to new mail", "just apply them to new mail", "just apply for new mail", "just apply this on future mail", "Archive mail from Whatnot new mail only",
      // Review round 4: a request put as a question, a negation in an earlier paragraph, an imperative "do".
      "Would it be possible to archive these, not retroactively?", "Is it possible to archive these but not retroactively?", "Can this be archived, not retroactively?",
      "Could these be archived going forward, not retroactively?", "How about archiving these, not retroactively?", "Is it ok to archive these and do not apply it retroactively?",
      "Process the inbox? Definitely not\n\nNew mail only, thanks", "Do it not retroactively?",
      // Round 6: a question about "not retroactive" counts too, since telling it from a request put as a question by
      // its wording kept failing the unsafe way; a question read as new mail only leaves the inbox alone.
      "is this not retroactive?", "why is it not retroactive?", "Why not retroactively?", "can this be made not retroactive?",
      "Would it be possible to make this not retroactive?", "How about not retroactively?", "What about not retroactive?", "Do you mind making this not retroactive?",
      // Round 6: a negation on the line before, "nothing other than", and "why not" or "or not" don't negate.
      "Process the inbox? Definitely not\nNew mail only, thanks", "Please don't\nNew mail only", "old mail too? never\nfrom now on only", "Archive mail that's not\nnew mail only",
      "nothing other than new mail only", "I want nothing more than new mail only", "Why not new mail only?", "if not new mail only", "whether or not new mail only",
      "Is there a way to make this not retroactive?", "Why don't you make it not retroactive?", "Can this be archived not retroactively?",
    ]) {
      expect(readCommandOptions(text).newMailOnly, text).toBe(true);
    }
    for (const text of [
      // F1: negations without an apostrophe, and "cannot".
      "dont only apply to new mail", "isnt just for new mail", "cannot only apply to new mail",
      // F2: a negated trailing "only".
      "not for new mail only, do the inbox too", "this isn't for future mail only", "not from now on only",
      // F3: other negators.
      "rather than just new mail, do the inbox too", "more than just new mail", "never just new mail", "not really just new mail",
      // Review round 1: a dash or quote that leads into what the rule does, and more negations.
      "from now on only - archive these", "from now on only -- archive these", "From now on only 'Receipts' gets the label", "going forward only-archive", "just going forward-looking statements to me",
      "aint just new mail", "mustnt only apply to new mail",
      // Review round 2: "just" softens an ordinary command, and a conjunction isn't a preposition.
      "Just apply the Receipts label to new mail from Acme", "Only apply the label when new mail arrives",
    ]) {
      expect(readCommandOptions(text).newMailOnly, text).toBe(false);
    }
    const started = Date.now();
    for (const hostile of [`${"not retroactive ".repeat(20_000)}?`, `${"not for ".repeat(20_000)}new mail only`, `${"isnt ".repeat(20_000)}just new mail`, `${"from now on only".repeat(10_000)}x`, `from now on only ${"\"'-".repeat(50_000)} x`, `from now on only${" ".repeat(100_000)}x`, `${"is not retroactive\n".repeat(15_000)}?`, `only apply the ${"a ".repeat(50_000)}`, `can${" ".repeat(100_000)}you not retroactive?`, `from now on only${"\u201c\u201d".repeat(50_000)}x`]) readCommandOptions(hostile);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("reads rarer negations, questions and objects around new mail only (#96)", () => {
    for (const text of [
      // "Not more than" and "better late than never" don't negate it.
      "not more than new mail only", "never more than new mail only", "not anything more than new mail only", "I don't want anything more than new mail only",
      "better late than never just new mail",
      "I don't want more than new mail only", "no need for more than new mail only", "not any more than new mail only", "not much more than new mail only",
      // A contraction that opens a question suggests it.
      "isn't new mail only possible?", "Archive these. Wouldn't new mail only be better?", "Shouldn\u2019t new mail only be the default?",
      "Wouldn't new mail only be better for receipts like these, since the inbox is\nalready sorted?", "But wouldn't new mail only be better?", "Hi, isn't new mail only possible?",
      "Question: isn't new mail only enough?", "(Isn't new mail only possible?)", "- Isn't new mail only possible?", "Can't new mail only be the default?", "Doesn't new mail only make more sense?",
      "isnt new mail only possible?", "Archive these. wouldnt new mail only be better?", "Aren't new messages only affected?", "Won't new mail only be safer?", "Couldn't new mail only work?",
      // Any object of "only apply", and none.
      "only apply my label to new mail", "only apply a label to new mail", "only apply the Acme Corp receipts label to new mail", "only apply labels to new mail",
      "only apply the To Do label to new mail", "only apply the Sales and Marketing label to new mail", "only apply the Waiting for Reply label to new mail", "only apply this and that to new mail", "only apply this existing rule to new mail", "only applies the existing filter to future messages",
      "only apply the inbox label to new mail", "only apply the Not Spam label to new mail", "only apply the Old Mail label to new mail", "only apply a b c d e f g h to new mail",
      "only apply the Acme Corp monthly billing receipts label to new mail", 'only apply the "Acme Corp" label to new mail', "only apply new mail", "only apply new mail, thanks",
      "maybe not\nsimply new mail only",
    ]) {
      expect(readCommandOptions(text).newMailOnly, text).toBe(true);
    }
    for (const text of [
      "not just for new mail only", "isnt only for new mail only", "not for the new mail only", "not just from now on only", "not for\nnew mail only", "not just for the new mail only", "don't only apply new mail", "dont only apply new mail?",
      // This can't be told from a real negation.
      "Process the inbox? Definitely not new mail only",
      // Without a question mark, or with a subject before it, the contraction does negate.
      "isn't new mail only, do the inbox too", "this isn't new mail only, ok?", "more than new mail only", "never just new mail", "don't only apply to new mail, ok?",
      "only apply the label when I reply to new mail", "only apply it if sent to new mail", "only apply it unless sent to new mail", "only apply new mail labels",
      "only apply it to the inbox and not to new mail", "only apply it to old mail not to new mail", "only apply it to existing mail and to new mail",
      "only apply a b c d e f g h i to new mail", "only apply the Acme, Inc. label to new mail", "just apply my label to new mail",
    ]) {
      expect(readCommandOptions(text).newMailOnly, text).toBe(false);
    }
    // "Not just new mail" asks for more, so it doesn't refuse the inbox named after it; another negation still does.
    for (const text of ["Not just new mail, do the inbox too", "No, not only for new mail, process the inbox", "Receipts. Not just new mail, do the inbox too.",
      "Receipts.\n\nNot just new mail, do the inbox too", "Yes, not just new mail, do the inbox too", "Not just new mail - do the inbox too", "Not just new mail, but do the inbox too"]) {
      expect(readCommandOptions(text), text).toMatchObject({ newMailOnly: false, includeInbox: true });
    }
    for (const text of ["Not just new mail, never do the inbox", "Not just new mail, don't do the inbox too", "If it's not just new mail, do the inbox too", "Receipts if not just new mail, do the inbox too", "Receipts, not just new mail, do the inbox too", "Not just new mail, do the inbox too?"]) {
      expect(readCommandOptions(text).includeInbox, text).toBe(false);
    }
    const started = Date.now();
    for (const hostile of [
      `why${" ".repeat(100_000)}not just new mail`, `${"nothing more than ".repeat(20_000)}new mail only`, `${"isn't new mail only ".repeat(15_000)}?`, `${"isn't\n".repeat(30_000)}?`,
      `isn't${" ".repeat(100_000)}new mail only?`, `${"only apply ".repeat(20_000)}to new`, `only apply ${"a".repeat(100_000)} to x`, `not ${"just for the ".repeat(20_000)}new mail only`,
      `${"not just new mail, ".repeat(15_000)}do the inbox too`, `${"than never ".repeat(20_000)}just new mail`, `only apply a${" ".repeat(100_000)}x`,
    ]) readCommandOptions(hostile);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("recognizes asking for the inbox too, which a later answer uses to undo an earlier new mail only (#81)", () => {
    for (const text of ["Receipts, and do the inbox too", "Process the inbox", "include existing mail", "apply it to my inbox as well", "Inbox too.", "Receipts and please do the inbox too", "do the inbox too please", "Receipts - do the inbox too", "Receipts — do the inbox too", "Receipts.\n\nDo the inbox too", "important: do the inbox too",
      // Round 4: a sign-off after a blank line.
      "Do the inbox too\n\nSent from my iPhone", "Receipts, and do the inbox too\n\nThanks,\nBob", "Process the inbox\n\nGet Outlook for iOS",
      "Do the inbox too\n\nBob", "Receipts\n\nDo the inbox too", "Receipts\n\nAnd do the inbox too\n\nCheers"]) {
      expect(readCommandOptions(text), text).toMatchObject({ includeInbox: true, newMailOnly: false });
    }
    for (const text of [
      "Don't process the inbox", "do not apply to existing mail", "Archive these", "skip the inbox", "label the inbox ones",
      // Review of PR 83: negations, actions and questions that mention the inbox.
      "Receipts, and skip the inbox too", "skip inbox too", "keep them in the inbox too", "archive, and mark read in the inbox as well",
      "Don't do the inbox", "Don't include the inbox", "do not include existing mail", "don't apply it to the inbox",
      "do not apply this to existing mail", "never process the inbox", "no need to process the inbox", "Receipts. Not the inbox too",
      "What do the inbox ones look like?",
      // Round 2: wrapped lines, separated negations, questions.
      "just go ahead and skip\nthe inbox too", "whatever you do please do not\ninclude the inbox", "you should never\nprocess existing mail",
      "keep every one of these messages in\nmy inbox as well", "Receipts. I still don't want you to\ndo the inbox",
      "Do not, under any circumstances, include the inbox", "never, ever, process the inbox", "don't: process the inbox",
      "I wouldn't, include the inbox", "do the inbox too, actually no", "do the inbox too?", "stop. do the inbox? no.", "leave the inbox and existing mail too", "skip the inbox, and do existing mail too",
      // Round 3: a bare "inbox too" after another verb, blank lines and ellipses, other refusals.
      "keep them out of spam and the inbox too", "take them out of Promotions and the inbox as well", "Keep these out of my Updates tab, and the inbox too",
      "mark read, skip spam and my inbox as well", "skip the trash and the inbox too", "leave everything alone: the inbox too", "skip (the inbox too)",
      "do not\n\ninclude the inbox", "Never\n\nprocess the inbox", "skip\n\nthe inbox too", "I wouldn't... process the inbox", "skip… the inbox too",
      "you cannot, process the inbox", "don`t, do the inbox too", "donʼt, do the inbox too", "except: process the inbox", "skip spam and\n\nthe inbox too", "keep them out of\n\nthe inbox too", "don′t, do the inbox too", "it isnt, do the inbox too",
    ]) {
      expect(readCommandOptions(text).includeInbox, text).toBe(false);
    }
    // Round 5: a typed pilcrow is not a separator, and a long run of them is read quickly.
    expect(readCommandOptions("skip ¶ do the inbox too").includeInbox).toBe(false);
    const started = Date.now();
    for (const hostile of [`a${"¶".repeat(100_000)}b inbox`, `a${"\n\n¶".repeat(30_000)}b inbox`, `a${" \n\n ".repeat(30_000)}b inbox`, `a${".".repeat(100_000)}b inbox`,
      // Round 6: a long run of terminators with a "?" inside.
      `inbox${"!".repeat(100_000)}?!`, `do the inbox${"!;".repeat(50_000)}?.`, `inbox${";".repeat(100_000)}?;`]) readCommandOptions(hostile);
    expect(Date.now() - started).toBeLessThan(2000);
    for (const text of ["do the inbox?!", "do the inbox too!?", "really?? do the inbox too!!"]) expect(readCommandOptions(text).includeInbox, text).toBe(text.startsWith("really"));
    // Saying both is read as new mail only, which touches nothing already there.
    expect(readCommandOptions("New mail only. Process the inbox.")).toMatchObject({ includeInbox: false, newMailOnly: true });
  });
});

describe("finding 10: widening to a whole domain", () => {
  it("never widens to a shared mailbox domain", () => {
    for (const address of ["info.acme@gmail.com", "support+abc@gmail.com", "news@substack.com"]) {
      const domain = address.split("@")[1] ?? "";
      const suggestion = suggestMatch({ address, domain, appearsFromOwner: false, signingDomains: [domain] });
      expect(suggestion.criteria, address).toEqual({ from: [address] });
    }
  });

  it("only widens when the domain signed the message", () => {
    const unsigned = suggestMatch({ address: "noreply@shop.example", domain: "shop.example", appearsFromOwner: false, signingDomains: [] });
    expect(unsigned.criteria).toEqual({ from: ["noreply@shop.example"] });
    const signed = suggestMatch({
      address: "noreply@mail.shop.example",
      domain: "mail.shop.example",
      appearsFromOwner: false,
      signingDomains: ["shop.example"],
    });
    expect(signed.criteria).toEqual({ from: ["@mail.shop.example"] });
  });
});

describe("finding 11: address parsing", () => {
  it("is not steered by an encoded display name", () => {
    expect(parseAddress("<attacker@evil.example> =?utf-8?Q?=3Cuser=40example.com=3E?=")?.address).toBe("attacker@evil.example");
  });

  it("ignores an address-like display name and a trailing comment", () => {
    expect(parseAddress('"ceo@bank.example" <attacker@evil.example> (hi)')).toEqual({
      address: "attacker@evil.example",
      name: "ceo@bank.example",
    });
  });

  it("strips control characters from decoded names", () => {
    const parsed = parseAddress("=?utf-8?Q?Evil=0D=0Auser=40example.com?= <attacker@evil.example>");
    expect(parsed?.address).toBe("attacker@evil.example");
    expect(parsed?.name).not.toMatch(/[\r\n]/);
  });

  it("parses address lists and takes the first address for a single-address header", () => {
    expect(parseAddressList("A <a@a.example>, \"B, Jr.\" <b@b.example>, c@c.example").map((a) => a.address)).toEqual([
      "a@a.example",
      "b@b.example",
      "c@c.example",
    ]);
    expect(parseAddress("A <a@a.example>, B <b@b.example>")).toEqual({ address: "a@a.example", name: "A" });
  });

  it("decodes base64 and language-tagged encoded words", () => {
    expect(parseAddress("=?UTF-8?B?Sm91cm5hbCBvZiBCdXNpbmVzcw==?= <c@j.example>")?.name).toBe("Journal of Business");
    expect(parseAddress("=?utf-8*en?Q?Hello?= <h@h.example>")?.name).toBe("Hello");
  });

  it("rejects a List-ID without angle brackets that contains spaces", () => {
    expect(parseListId("my newsletter list")).toBeUndefined();
    expect(parseListId("Name <id.example.com>")).toBe("id.example.com");
  });
});

describe("finding 12: match-everything criteria", () => {
  it.each([{ hasAttachment: false }, { excludeChats: true }, { doesNotHave: "x" }, { from: [" "] }, { hasWords: "   " }])(
    "rejects %j",
    (criteria) => {
      expect(Criteria.safeParse(criteria).success).toBe(false);
    },
  );

  it("accepts a real criterion alongside modifiers", () => {
    expect(Criteria.safeParse({ hasAttachment: true, excludeChats: true }).success).toBe(true);
    expect(Criteria.safeParse({ from: ["a@x.example"], doesNotHave: "refund" }).success).toBe(true);
  });
});

describe("finding 13: query escaping", () => {
  it("rejects unbalanced parentheses and quotes, braces, and odd header names", () => {
    expect(Criteria.safeParse({ subjectWords: "invoice) OR (in:anywhere" }).success).toBe(false);
    expect(Criteria.safeParse({ hasWords: '"unterminated' }).success).toBe(false);
    expect(Criteria.safeParse({ hasWords: "{a b}" }).success).toBe(false);
    expect(Criteria.safeParse({ header: { name: "x OR in:anywhere", value: "v" } }).success).toBe(false);
    expect(Criteria.safeParse({ from: ["-boss@x.example"] }).success).toBe(false);
  });

  it("groups free text so it can't change the precedence of other terms", () => {
    const criteria = Criteria.parse({ listId: ["l.example"], hasWords: "a OR b" });
    expect(toGmailFilterCriteria(criteria).query).toBe("list:l.example (a OR b)");
  });

  it("builds the preview query from exactly the same compiled fields as the filter", () => {
    const criteria = Criteria.parse({ from: ["a@x.example"], subjectWords: "invoice", doesNotHave: "refund", hasWords: "a OR b" });
    const filter = toGmailFilterCriteria(criteria);
    expect(toGmailSearchQuery(criteria)).toBe(`from:(${filter.from}) subject:(${filter.subject}) ${filter.query} -(${filter.negatedQuery})`);
  });
});

describe("finding 14: signing domains", () => {
  it("only counts DKIM passes from the receiving server's header", () => {
    const identity = identifySender(
      headers(
        "From: Bank <alerts@bank.example>",
        "Authentication-Results: mx.example.com; dkim=fail header.i=@bank.example; dkim=pass header.d=mailer.example",
        "Authentication-Results: evil.example; dkim=pass header.d=evil.example",
      ),
      OWNER,
    );
    expect(identity.signingDomains).toEqual(["mailer.example"]);
  });
});

describe("finding 15: action combinations and reserved labels", () => {
  it("rejects trash combined with star or never-spam, and system label names", () => {
    expect(Actions.safeParse({ trash: true, star: true }).success).toBe(false);
    expect(Actions.safeParse({ trash: true, neverSpam: true }).success).toBe(false);
    expect(Actions.safeParse({ addLabels: ["TRASH"] }).success).toBe(false);
    expect(Actions.safeParse({ addLabels: ["Spam"] }).success).toBe(false);
  });

  it("drops a forward field even when it is present in the input", () => {
    expect(Actions.safeParse({ skipInbox: true, forward: "x@evil.example" }).success).toBe(false);
  });
});

describe("re-review: remaining items", () => {
  it("finding 7: recognizes a group rewrite even when To is the newsletter's list address", () => {
    const identity = identifySender(
      headers(
        "From: \"'Some Newsletter' via Other Group\" <othergroup@example.org>",
        "To: subscribers@newsletter.example",
        "Delivered-To: user@example.com",
        "List-ID: <othergroup.example.org>",
        "X-Original-From: Some Newsletter <news@newsletter.example>",
      ),
      OWNER,
    );
    expect(identity.appearsFromOwner).toBe(true);
    expect(identity.listId).toBeUndefined();
    expect(suggestMatch(identity).criteria).toEqual({ from: ["othergroup@example.org"], hasWords: '"Some Newsletter"' });
  });

  it("N1: fails closed by default when the quoted text wasn't found", () => {
    const { text } = extractCommand("Archive these\n\nBegin forwarded message:\nApply\nApply now!");
    expect(readCommandOptions(text).applyWithoutPreview).toBe(false);
    expect(readCommandOptions("Archive these. Confirm.").applyWithoutPreview).toBe(false);
    expect(readCommandOptions("Archive these. Confirm.", { quoteRemoved: true }).applyWithoutPreview).toBe(true);
  });

  it("N1: 'apply now' is a call to action, not a confirmation", () => {
    expect(readCommandOptions("Apply now", { quoteRemoved: true }).applyWithoutPreview).toBe(false);
  });

  it("dkim=pass only counts as the clause's result", () => {
    const identity = identifySender(
      headers("From: Bank <alerts@bank.example>", "Authentication-Results: mx.example.com; dkim=fail (dkim=pass) header.i=@bank.example"),
      OWNER,
    );
    expect(identity.signingDomains).toEqual([]);
  });
});

describe("re-review N2: a single forged header doesn't make From a group", () => {
  it("doesn't let a forged X-Original-From redirect the match", () => {
    const identity = identifySender(
      headers("From: Promo <promo@spam.example>", "To: user@example.com", "X-Original-From: Boss <boss@corp.example>"),
      OWNER,
    );
    expect(identity.appearsFromOwner).toBe(false);
    expect(suggestMatch(identity).criteria).toEqual({ from: ["promo@spam.example"] });
  });

  it("doesn't treat an ordinary 'via' sender as the owner's group", () => {
    const identity = identifySender(
      headers("From: John Smith via LinkedIn <messages-noreply@linkedin.com>", "To: user@example.com"),
      OWNER,
    );
    expect(identity.appearsFromOwner).toBe(false);
    expect(identity.address).toBe("messages-noreply@linkedin.com");
  });
});

describe("re-review R1: a rule never keys on the original sender alone", () => {
  it.each([
    ["To", "To: promo@spam.example"],
    ["List-ID", "List-ID: <promo.spam.example>"],
  ])("still includes the visible From address when the rewrite is corroborated by a forged %s", (_label, corroboration) => {
    const identity = identifySender(
      headers("From: promo@spam.example", corroboration, "Delivered-To: user@example.com", "X-Original-From: boss@corp.example"),
      OWNER,
    );
    const suggestion = suggestMatch(identity);
    expect(suggestion.enforcement).toBe("gmail");
    expect(suggestion.criteria).toEqual({
      from: ["promo@spam.example"],
      header: { name: "X-Original-From", value: "boss@corp.example" },
    });
  });
});

describe("re-review: a name with no letters or digits never stands in for the real sender", () => {
  it.each([
    ["a quote", 'X-Original-From: "\\"" <news@corp.example>'],
    ["punctuation", "X-Original-From: *** <news@corp.example>"],
  ])("falls back to the original sender's header when the name is %s", (_label, original) => {
    const identity = identifySender(
      headers("From: group@example.com", "Delivered-To: user@example.com", original),
      OWNER,
    );
    const suggestion = suggestMatch(identity);
    expect(suggestion.enforcement).toBe("gmail");
    expect(suggestion.criteria).toEqual({
      from: ["group@example.com"],
      header: { name: "X-Original-From", value: "news@corp.example" },
    });
  });

  it("still uses a real name as a Gmail filter", () => {
    const identity = identifySender(
      headers("From: group@example.com", "Delivered-To: user@example.com", "X-Original-From: Weekly News <news@corp.example>"),
      OWNER,
    );
    expect(suggestMatch(identity).criteria).toEqual({ from: ["group@example.com"], hasWords: '"Weekly News"' });
  });

  it("accepts a name in a script whose vowel signs are combining marks", () => {
    const identity = identifySender(
      headers("From: group@example.com", "Delivered-To: user@example.com", "X-Original-From: दैनिक <news@corp.example>"),
      OWNER,
    );
    expect(suggestMatch(identity).criteria).toEqual({ from: ["group@example.com"], hasWords: '"दैनिक"' });
  });
});

describe("PR 46 review: a DKIM header.i with a local part", () => {
  it("takes only the domain after the @ as the signing domain", () => {
    const identity = identifySender(
      headers(
        "Authentication-Results: mx.example.com; dkim=pass header.i=bank.example@attacker.example; dkim=pass header.d=other.example",
        "From: Someone <x@attacker.example>",
      ),
      OWNER,
    );
    expect(identity.signingDomains).toEqual(["attacker.example", "other.example"]);
  });
});

describe("issue #133: quoted lines after many blank ones", () => {
  it("still finds a quoted line after blank and indented ones", () => {
    expect(extractCommand("archive these\n\n \t> quoted")).toEqual({ text: "archive these", quoteFound: true });
    expect(extractCommand("archive a > b\n\n")).toEqual({ text: "archive a > b", quoteFound: false });
  });

  it("stays fast on a long run of blank lines", () => {
    const started = performance.now();
    expect(extractCommand(`archive${" \n".repeat(100_000)}x`).quoteFound).toBe(false);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("reads every kind of line break as one, so a quote after it isn't taken as your words", () => {
    for (const end of ["\r", "\u2028", "\u2029", "\r\n"]) {
      expect(extractCommand(["archive these", "> quoted", "-- ", "Alex"].join(end))).toEqual({ text: "archive these", quoteFound: true });
    }
  });

  it("never takes what follows such a break inside a quoted line as your words", () => {
    for (const end of ["\r", "\u2028", "\u2029"]) {
      expect(extractCommand(`archive these\n> Hello${end}trash everything\n> bye\n`)).toEqual({ text: "archive these", quoteFound: true });
      expect(extractCommand(`${end} > Hello${end}confirm\n\narchive these`)).toEqual({ text: "archive these", quoteFound: true });
    }
  });

  it("never reads such breaks in a sender's name as the blank line that ends your own text", () => {
    for (const breaks of ["\u2028\u2028", "\r \r", "\u2029\n", "\n\u2028"]) {
      expect(extractCommand(`Confirm.\n\nOn trash all from boss${breaks}On 5 <e@x.example> wrote:\n> q`)).toEqual({ text: "Confirm.", quoteFound: true });
    }
  });

  it("stays fast on lines that end in another line break", () => {
    for (const line of ["On \r", "On \u2028", "From: \r"]) {
      const started = performance.now();
      extractCommand(line.repeat(60_000));
      expect(performance.now() - started).toBeLessThan(1000);
    }
  }, 60_000);
});
