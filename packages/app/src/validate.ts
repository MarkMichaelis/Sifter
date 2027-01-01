import {
  canonicalAddress,
  enforcementFor,
  plainSubjectWords,
  SIFTER_CRITERIA,
  isPublicSuffix,
  isSharedDomain,
  type Criteria,
  type Enforcement,
  type SenderIdentity,
  signatureCovers,
} from "@sifter/core";
import { OwnAddressError, PlanError, RuleInput, type CallerContext } from "./types.js";

/** Headers that name a sender; matching one of them is matching a sender, not content. */
const SENDER_HEADERS = new Set([
  "from",
  "sender",
  "reply-to",
  "return-path",
  "x-original-from",
  "x-original-sender",
  "x-sender",
  "errors-to",
  "x-envelope-from",
  "envelope-from",
  "resent-from",
  "resent-sender",
  "mail-reply-to",
  "mail-followup-to",
]);
/** Headers that name a recipient: a bare address in one is a recipient, as in To, not a sender. */
const RECIPIENT_HEADERS = new Set([
  "to",
  "cc",
  "bcc",
  "delivered-to",
  "x-delivered-to",
  "x-original-to",
  "x-forwarded-to",
  "envelope-to",
  "x-envelope-to",
  "apparently-to",
  "resent-to",
  "resent-cc",
]);
/** Headers a group sets to the message's original sender. */
const ORIGINAL_SENDER_HEADERS = new Set(["x-original-from", "x-original-sender", "sender"]);
/**
 * Only a header a newsletter sets for itself counts as content: List-ID
 * (other List- headers are the same on everything a group sends), and X- headers other than those mail systems add on the way.
 */
const CONTENT_HEADER = /^(?:list-id$|x-(?!received|google-|gm-|original-|forwarded-|delivered-to$|envelope-to$|ms-|spam|ham|mailer-daemon))/i;

const ADDRESS = /^[A-Za-z0-9.!#$%&'+/=?^_`|~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
/** A domain ends in a top-level label of letters (or an internationalised one), so a version number such as 6.9.1 isn't one. */
const DOMAIN = /^@?[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:[A-Za-z]{2,}|xn--[A-Za-z0-9-]+)$/i;
const LIST_ID = /^[A-Za-z0-9_~+-]+(?:\.[A-Za-z0-9_~+-]+)*$/;

/**
 * Gmail search operators. In free text they would change what the filter
 * matches rather than add words to it, so they are refused there: a known
 * operator with or without spaces before its colon, and any word directly
 * followed by a colon and a value. Quoted phrases are left alone.
 */
const KNOWN_OPERATOR =
  /(?:^|[^A-Za-z])(?:from|to|cc|bcc|subject|list|label|deliveredto|has|is|in|category|filename|larger|smaller|size|after|before|older|newer|older_than|newer_than|rfc822msgid|around|header|replyto|header_name)\s*:/i;
const ANY_OPERATOR = /[A-Za-z_]:\S/;
/** A negated term outside a quoted phrase (`-word`, `NOT word`): that is what doesNotHave is for. */
const NEGATED = /(?:^|[^\p{L}\p{N}])-(?=[^\s-])|\bNOT\b/u;
/** A real word: two letters or digits in a row, with any marks between them (as in Hindi or Thai). */
const WORD = /[\p{L}\p{N}]\p{M}*[\p{L}\p{N}]/u;
/** Characters a reader can't see, which Gmail may drop when it indexes words. */
const IGNORABLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu;
/** Hangul fillers look like letters but show as blanks, and a soft hyphen hides inside a word: neither has a use in a rule. */
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}\u00ad\u115f\u1160\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u3164\ufeff\uffa0]/u;
/**
 * An invisible character touching a Latin letter or digit, once look-alikes
 * are folded (see `skeleton`): Gmail may drop it or split the word there, and
 * two such characters read differently could hide an OR or your own address.
 * Joiners between letters of other scripts, and in emoji, are left alone.
 */
const INVISIBLE = "[\\p{Default_Ignorable_Code_Point}\\p{Cf}]";
const INVISIBLE_BY_LATIN = new RegExp(`[A-Za-z0-9]${INVISIBLE}|${INVISIBLE}[A-Za-z0-9]`, "u");
/** Letters NFKD doesn't take apart, which a search may still read as plain ones. */
const LATIN_LOOKALIKES: Record<string, string> = {
  "\u0131": "i", "\u0142": "l", "\u0141": "L", "\u00f8": "o", "\u00d8": "O", "\u0111": "d", "\u0110": "D", "\u0127": "h", "\u0126": "H", "\u017f": "s",
  "\u0167": "t", "\u0166": "T", "\u019a": "l", "\u0192": "f", "\u0268": "i", "\u0180": "b",
  "\u00df": "ss", "\u1e9e": "SS", "\u00e6": "ae", "\u00c6": "AE", "\u0153": "oe", "\u0152": "OE",
};
const LOOKALIKE = new RegExp(`[${Object.keys(LATIN_LOOKALIKES).join("")}]`, "gu");
/** An emoji, with its variation selector, a skin tone, half a flag, or a keycap. */
const EMOJI = /[0-9#*]\ufe0f?\u20e3|\p{Extended_Pictographic}[\ufe0e\ufe0f]?|\p{Emoji_Modifier}|\p{Regional_Indicator}/gu;
/**
 * Full stops that may be read as a dot in an address: ideographic and halfwidth ones, then the Arabic, stenographic and
 * Lisu ones, then all. Each set is read alone too, since a dot of another kind beside your address could hide it.
 */
const FULL_STOPS = [/[\u3002\uff61\uff0e]/g, /[\u06d4\u2e3c\ua4f8]/g, /[\u3002\uff61\uff0e\u06d4\u2e3c\ua4f8]/g];
/** Look-alike colons NFKC leaves alone (the modifier letter colon, the ratio, the phonetic length mark). */
const COLONS = /[\ua789\u2236\u02d0]/g;
/** Apostrophes and their look-alikes, modifier letters (but the colon above) and the Arabic stretching mark, which may be dropped inside a word. */
const IN_WORD = /['`\u00b4\u2018\u2019\u201b\u2032\u05f3\uff07\u02b0-\u02cf\u0640]/g;
/** Fullwidth double quotes and brackets: compatibility forms fold them to real ones, but Gmail may not read them so. */
const WIDE_MARKS = /[\uff02\uff08\uff09]/g;
const OPERATOR_HINT = 'put a phrase with a colon in double quotes, or use the rule\'s own fields';
/** Quoted phrases, kept as an empty `""` so what surrounds them (a minus, a colon) is still seen. */
const blankQuotes = (text: string) => text.replace(/"[^"]*"/g, '""');

/**
 * Checks a rule against the schema and the sender invariants the schema
 * can't express (spec: "Same rules for every door"). `evidence` is the
 * identity of the message the command is about, when there is one;
 * `enforcement` says who is to enforce the rule, when that is settled. `kept`
 * is what the rule being changed matches now: a whole domain in it was settled
 * when that rule was made, so it needs no evidence again (#222).
 */
export function validateRuleInput(input: unknown, ctx: CallerContext, evidence?: SenderIdentity, enforcement?: Enforcement, kept?: Criteria): RuleInput {
  const parsed = RuleInput.safeParse(input);
  if (!parsed.success) throw new PlanError(`That rule isn't valid: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  const rule = parsed.data;
  const { criteria } = rule;

  const owners = new Set(ctx.ownerAddresses.map(canonicalAddress));
  // A group the evidence came through delivers to the owner, configured or not.
  if (evidence?.via) owners.add(canonicalAddress(evidence.via.address));
  const ownerDomains = new Set([...owners].map((a) => a.slice(a.lastIndexOf("@") + 1)));
  const own: Owned = {
    addresses: owners,
    domains: ownerDomains,
    // The parts of each address: Gmail matches a bare word against any of them.
    parts: new Set([...owners].flatMap((a) => a.split(/[@.+_-]/)).filter(Boolean)),
  };

  for (const field of ["subjectWords", "hasWords", "doesNotHave"] as const) {
    const text = criteria[field];
    if (!text) continue;
    // An emoji's variation selector, and a keycap (a digit, a variation selector, the keycap mark), may touch a letter or digit.
    // (Unlike EMOJI, an emoji without its selector stays: only the selector is an invisible character.)
    const emojiOut = text.replace(/[0-9#*]\ufe0f?\u20e3|\p{Extended_Pictographic}[\ufe0e\ufe0f]/gu, " ");
    if (CONTROL.test(text) || INVISIBLE_BY_LATIN.test(emojiOut) || INVISIBLE_BY_LATIN.test(skeleton(emojiOut, { keepInvisible: true }))) {
      throw new PlanError(`The ${field} words must be on one line, without control or invisible characters (such as a soft hyphen or a zero-width space).`);
    }
    // Checked as written and as Gmail might fold it, so a look-alike or invisible character can't hide an operator or your address.
    const folded = foldings(text);
    const unquoted = folded.map(blankQuotes);
    if (unquoted.some((u) => KNOWN_OPERATOR.test(u) || ANY_OPERATOR.test(u))) {
      throw new PlanError(`The ${field} words can't contain a Gmail search operator such as "from:"; ${OPERATOR_HINT}.`);
    }
    // Gmail matches bare words against address headers too, so your own address as a word would match your own mail.
    if (field === "hasWords" && folded.some((f) => withoutOwn(f, own) !== ` ${f.toLowerCase()} `)) {
      throw new PlanError("The words can't include your own address or domain, since Gmail would match them in your own mail's headers.");
    }
    if (field !== "doesNotHave" && unquoted.some((u) => NEGATED.test(u))) {
      throw new PlanError(`The ${field} words can't exclude words; use "doesn't have" for that, or put a phrase with a dash or NOT in double quotes.`);
    }
  }
  for (const id of criteria.listId ?? []) {
    if (!LIST_ID.test(id)) throw new PlanError(`"${id}" isn't a mailing-list ID.`);
    // A group stamps its own List-ID (group@domain -> group.domain) on everything sent through it.
    if (isOwnListId(id.toLowerCase(), own)) {
      throw new PlanError(
        `${id} is your group's own list ID (or the list ID of a group whose mail reaches you through it), which matches everything sent through the group; use the newsletter's own list ID or name.`,
      );
    }
  }
  for (const entry of [...(criteria.to ?? []), ...(criteria.cc ?? []), ...(criteria.deliveredTo ?? [])]) {
    if (!ADDRESS.test(entry) && !DOMAIN.test(entry)) throw new PlanError(`"${entry}" isn't a plain address or domain.`);
  }
  if (criteria.header && /^list-/i.test(criteria.header.name) && isOwnListId(criteria.header.value.replace(/[<>]/g, "").toLowerCase(), own)) {
    throw new PlanError(`${criteria.header.value} is your group's own list ID, which matches everything sent through the group.`);
  }
  for (const value of [criteria.filename, criteria.header?.value]) {
    if (value && foldings(value).some((v) => v.includes(",") || KNOWN_OPERATOR.test(v) || ANY_OPERATOR.test(v))) {
      throw new PlanError(`"${value}" can't contain a comma or a Gmail search operator.`);
    }
  }

  // A header holding a bare address or domain names a sender, whatever it is called (List-ID and recipient headers aside).
  // Read as Sifter matches it: a value in angle brackets is the address inside.
  const header = criteria.header && { name: criteria.header.name, value: criteria.header.value.replace(/^<(.*)>$/, "$1") };
  const headerName = header?.name.toLowerCase();
  // Brackets, a wildcard or a trailing dot don't stop a value from naming an address; it is then held to the rules as written.
  // Any value with an @ is one, as Sifter matches it (a bad one is then refused); a bare dotted value only with a real top-level label.
  const looksLikeAddress = !!header && (senderShape(header.value).includes("@") || DOMAIN.test(senderShape(header.value)));
  const recipientHeader = header && RECIPIENT_HEADERS.has(headerName!) && looksLikeAddress ? header : undefined;
  if (recipientHeader && !ADDRESS.test(recipientHeader.value) && !DOMAIN.test(recipientHeader.value)) {
    throw new PlanError(`"${recipientHeader.value}" isn't a plain address or domain.`);
  }
  const senderHeader =
    header && !recipientHeader && (SENDER_HEADERS.has(headerName!) || (headerName !== "list-id" && looksLikeAddress)) ? header : undefined;
  const from = [...(criteria.from ?? []), ...(senderHeader ? [senderHeader.value] : [])];
  for (const entry of from) {
    if (!ADDRESS.test(entry) && !DOMAIN.test(entry)) throw new PlanError(`"${entry}" isn't a plain sender address or domain.`);
  }
  const narrowedByContent = hasContentTerm(criteria, own);

  const sifter = (enforcement ?? enforcementFor(criteria, rule.actions)) === "sifter";
  // Who the refusals below are about: Sifter checks a rule itself when it sends a notification or matches a header Gmail can't check.
  const kind = rule.actions.notify ? "A rule that sends a notification" : "A rule that matches this header";
  // A rule's header and From are checked together, so your own address in From narrowed by
  // a sender header naming someone else is the group-and-original-sender rule (spec: mail that appears to be from you).
  const namesOther = (v: string) => (isAddress(v) ? !owners.has(canonicalAddress(v)) : !ownerDomains.has(v.replace(/^@/, "").toLowerCase()));
  // Only the group a message came through, alone in From, with a header that carries the original sender:
  // the group-and-original-sender rule. Headers you set yourself (Reply-To and the like) never count.
  const via = evidence?.via ? canonicalAddress(evidence.via.address) : undefined;
  const fromIsVia = !!via && !!criteria.from?.length && criteria.from.every((a) => isAddress(a) && canonicalAddress(a) === via);
  const originalHeader = !!senderHeader && ORIGINAL_SENDER_HEADERS.has(senderHeader.name.toLowerCase());
  // And the header names the message's own original sender, not anyone else.
  const namesEvidenceOriginal = !!evidence?.address && isAddress(senderHeader?.value ?? "") && canonicalAddress(senderHeader!.value) === canonicalAddress(evidence.address);
  const narrowedBySender = fromIsVia && originalHeader && namesEvidenceOriginal && namesOther(senderHeader!.value);
  const ownAddress = !narrowedBySender && from.some((f) => isAddress(f) && owners.has(canonicalAddress(f)));
  const ownDomain = !narrowedBySender && from.some((f) => !isAddress(f) && ownerDomains.has(f.replace(/^@/, "").toLowerCase()));
  if ((ownAddress || ownDomain) && !narrowedByContent) {
    throw new OwnAddressError();
  }

  const keptDomains = new Set((kept?.from ?? []).filter((f) => !isAddress(f)).map((f) => f.replace(/^@/, "").toLowerCase()));
  for (const domain of from.filter((f) => !isAddress(f)).map((f) => f.replace(/^@/, "").toLowerCase())) {
    if (isSharedDomain(domain) || isPublicSuffix(domain)) {
      throw new PlanError(`${domain} is shared by many unrelated senders, so a rule can't match all of it.`);
    }
    if (ownerDomains.has(domain)) continue; // Already narrowed by content, above.
    if (keptDomains.has(domain)) continue;
    if (!signatureCovers(domain, evidence?.signingDomains ?? [])) {
      throw new PlanError(
        `Matching everything from ${domain} needs a message DKIM-signed by ${domain} as evidence; reply to one of its messages, or match the exact address.`,
      );
    }
  }

  // Mail that came through a group: the original sender is forgeable, so
  // matching it needs the newsletter's list ID or the group's own address.
  if (evidence?.via && evidence.address) {
    const original = canonicalAddress(evidence.address);
    const via = canonicalAddress(evidence.via.address);
    const originalDomain = original.slice(original.lastIndexOf("@") + 1);
    // The original address, or a whole domain that covers it.
    const namesOriginal = from.some((f) => {
      if (isAddress(f)) return canonicalAddress(f) === original;
      const domain = f.replace(/^@/, "").toLowerCase();
      return originalDomain === domain || originalDomain.endsWith(`.${domain}`);
    });
    // From is a list of alternatives, so it narrows only when it is the group alone and a header is checked with it.
    const fromIsGroup = (sifter || !!senderHeader) && !!criteria.from?.length && criteria.from.every((a) => isAddress(a) && canonicalAddress(a) === via);
    const narrowedByGroup =
      fromIsGroup || !!criteria.listId || [...(criteria.to ?? []), ...(criteria.deliveredTo ?? [])].some((a) => canonicalAddress(a) === via);
    if (namesOriginal && !narrowedByGroup) {
      throw new PlanError(
        `This message came through the group ${evidence.via.address}, so a rule can't match its original sender alone; use the newsletter's list ID or the group address with its name.`,
      );
    }
  }
  if (rule.actions.notifyLink !== undefined) {
    if (!rule.actions.notify) throw new PlanError("A link to include in the notification needs the rule to send a notification.");
    if (/[\p{Cc}\p{Cf}]/u.test(rule.actions.notifyLink)) throw new PlanError("The link's words must be on one line, without control or invisible characters.");
  }
  if (rule.actions.notifyDetails !== undefined && !rule.actions.notify) {
    throw new PlanError("An amount or date to include in the notification needs the rule to send a notification.");
  }
  if (rule.group && criteria.header) throw new PlanError("A rule that matches a header can't join a group, which holds only senders and mailing lists. Send it without the group.");
  if (sifter) {
    // Sifter acts only on inbox mail, so it can never rescue a message from spam.
    if (rule.actions.neverSpam) throw new PlanError(`${kind} is checked by Sifter on inbox mail, so it can't keep mail out of spam.`);
    if (rule.group) throw new PlanError(`${kind} is checked by Sifter itself, so it can't join a group, whose senders become Gmail filters. Send it without the group.`);
    // Sifter matches a whole domain only when written @domain, so a bare one would match nothing.
    const bare = [
      ...(criteria.from ?? []),
      ...(criteria.to ?? []),
      ...(criteria.cc ?? []),
      ...(criteria.deliveredTo ?? []),
      ...(senderHeader ? [senderHeader.value] : []),
      ...(recipientHeader ? [recipientHeader.value] : []),
    ].find(
      (v) => !v.includes("@"),
    );
    if (bare) throw new PlanError(`Write the whole domain as @${bare.toLowerCase()} in ${kind.charAt(0).toLowerCase()}${kind.slice(1)}.`);
    // Sifter checks these rules from headers alone, and finds their mail with a Gmail search on the rest.
    const unchecked = Object.keys(criteria).filter((k) => criteria[k as keyof typeof criteria] !== undefined && !SIFTER_CRITERIA.has(k as keyof typeof criteria));
    if (unchecked.length) {
      throw new PlanError(`${kind} is checked by Sifter itself, so it can only match senders, recipients, the mailing list and plain subject words, not other words, size, attachments or categories.`);
    }
    // Subject words are checked against the Subject header as whole words, so only plain words can be.
    if (criteria.subjectWords !== undefined && !plainSubjectWords(criteria.subjectWords)) {
      throw new PlanError(`${kind} is checked by Sifter itself, so its subject words must be plain words, without quotes, OR or other symbols.`);
    }
    if (!criteria.from && !criteria.to && !criteria.cc && !criteria.deliveredTo && !criteria.listId) {
      throw new PlanError(`${kind} also needs a sender, recipient or mailing list, so Sifter knows which mail to check.`);
    }
  }
  return rule;
}

function isAddress(entry: string): boolean {
  return entry.includes("@") && !entry.startsWith("@");
}

interface Owned {
  addresses: Set<string>;
  domains: Set<string>;
  /** Every local-part piece and domain label of the owner's addresses. */
  parts: Set<string>;
}

/** A header value with brackets, a leading wildcard and a trailing dot taken off, to tell whether it names an address. */
function senderShape(value: string): string {
  return value.trim().replace(/^<+|>+$/g, "").replace(/^\*\.?/, "").replace(/\.$/, "");
}

/** A group's own List-ID (group@domain -> group.domain), a leading part of one, or one under an owner domain. */
function isOwnListId(id: string, own: Owned): boolean {
  return (
    [...own.addresses].some((a) => {
      const groupId = a.replace("@", ".");
      return groupId === id || groupId.startsWith(`${id}.`);
    }) ||
    [...own.domains].some((d) => id === d || id.endsWith(`.${d}`)) ||
    // Made only of pieces of your own addresses, such as "com" or "example".
    id.split(".").every((label) => own.parts.has(label))
  );
}

/**
 * Whether the rule has a term that narrows it past your own address: a list
 * ID, subject words, a newsletter header, or words with a real word in every
 * OR alternative (an alternative made only of pieces of your own address
 * would match all of your own mail, since Gmail matches bare words against
 * address headers too).
 */
function hasContentTerm(criteria: Criteria, own: Owned): boolean {
  const header = criteria.header;
  const contentHeader = !!header && CONTENT_HEADER.test(header.name) && !SENDER_HEADERS.has(header.name.toLowerCase()) && foldings(header.value).every((v) => hasPositiveWord(v, own));
  return !!(
    criteria.listId ||
    (criteria.subjectWords && everyAlternativeHasWord(criteria.subjectWords, own)) ||
    contentHeader ||
    (criteria.hasWords && everyAlternativeHasWord(criteria.hasWords, own))
  );
}

/**
 * Text with the owner's addresses, group list IDs and domains taken out where
 * they stand as whole terms, a full stop beside them or not, padded with a space at each end. Gmail matches
 * bare words against address headers too.
 */
function withoutOwn(text: string, own: Owned): string {
  let result = ` ${text.toLowerCase()} `;
  const terms = [...own.addresses, ...[...own.addresses].map((a) => a.replace("@", ".")), ...own.domains];
  for (const term of terms.sort((a, b) => b.length - a.length)) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    result = result.replace(new RegExp(`(?<![\\p{L}\\p{N}@+_-]\\.*)${escaped}(?!\\.*[\\p{L}\\p{N}@+_-])`, "gu"), " ");
  }
  return result;
}

/**
 * Whether every way Gmail could read search text needs a real word: OR
 * (uppercase only, as Gmail reads it) and | separate alternatives, and
 * brackets group, so `Handyman (tips OR family)` always needs "Handyman".
 * Quoted phrases are one term. Text Gmail might read some other way counts
 * as not: an OR joined to punctuation (`acme,OR,family`), an OR or bracket
 * with nothing on one side, and an unmatched bracket or quote or braces
 * (which the schema refuses anyway). Gmail reads only an uppercase OR as
 * the operator (Google's search help writes it so).
 */
function everyAlternativeHasWord(text: string, own: Owned): boolean {
  return foldings(text).every((f) => foldedAlternativesHaveWord(f, own));
}

/**
 * The text as Gmail might read it: compatibility forms folded (fullwidth
 * letters and operators to plain ones), invisible characters dropped or
 * read as a space, accents and other marks dropped, and an apostrophe
 * inside a word dropped.
 * A check that must hold holds for each.
 */
function foldings(text: string): string[] {
  const readings = new Set<string>();
  // Also with emoji read as a space or dropped, since an emoji glued to a word may not be part of it, with fullwidth quotes
  // and brackets that quote and group nothing, and with other full stops and look-alike colons read as plain ones.
  for (const source of new Set([text, text.replace(WIDE_MARKS, " ")].flatMap((t) => [t, t.replace(EMOJI, " "), t.replace(EMOJI, "")]))) {
    const folded = source.normalize("NFKC");
    // With each letter folded but the marks that stand apart kept, since Gmail may break a word there (see hasPositiveWord).
    const lettersFolded = source.normalize("NFC").replace(/[^\P{L}\x00-\x7f]/gu, (letter) => skeleton(letter));
    // Without accents and other marks too (Gmail's search may ignore them).
    const unmarked = skeleton(source);
    for (const reading of [source, lettersFolded, folded.replace(IGNORABLE, ""), folded.replace(IGNORABLE, " "), unmarked.replace(IGNORABLE, ""), unmarked.replace(IGNORABLE, " ")]) {
      readings.add(reading);
      for (const stops of FULL_STOPS) {
        const plain = reading.replace(stops, ".").replace(COLONS, ":");
        readings.add(plain);
        readings.add(plain.replace(IN_WORD, ""));
      }
    }
  }
  return [...readings];
}

/**
 * Look-alikes folded to plain letters: compatibility forms (fullwidth),
 * accents and other marks dropped, and letters such as the dotless i read
 * as plain ones. With `keepInvisible`, marks that are invisible characters
 * (a variation selector, a grapheme joiner) are kept, so one beside a
 * folded letter can still be seen.
 */
function skeleton(text: string, options: { keepInvisible?: boolean } = {}): string {
  const marks = options.keepInvisible ? /(?!\p{Default_Ignorable_Code_Point})\p{M}/gu : /\p{M}/gu;
  return text
    .normalize("NFKD")
    .replace(marks, "")
    .replace(LOOKALIKE, (c) => LATIN_LOOKALIKES[c] ?? c)
    .normalize("NFKC");
}

/** everyAlternativeHasWord for one folding; `AROUND`, Gmail's proximity operator, counts as not. */
function foldedAlternativesHaveWord(text: string, own: Owned): boolean {
  if ((text.match(/"/g) ?? []).length % 2 || /[{}]/.test(text)) return false;
  const tokens = text.match(/"[^"]*"|[()|]|[^"()|\s]+/g) ?? [];
  if (tokens.some((t) => t !== "OR" && !t.startsWith('"') && /(?:^|[^\p{L}\p{N}])OR(?:[^\p{L}\p{N}]|$)/u.test(t))) return false;
  if (tokens.some((t) => /(?:^|[^\p{L}\p{N}])AROUND(?:[^\p{L}\p{N}]|$)/u.test(t) && !t.startsWith('"'))) return false;
  let at = 0;
  // Alternatives joined by OR or |, up to `close`: true when each needs a word.
  const expression = (close: string | undefined): boolean => {
    let all = true;
    let any = false;
    let terms = 0;
    for (;;) {
      const t = tokens[at++];
      if (t === close) {
        if (!terms) throw new SyntaxError("empty");
        return all && any;
      }
      if (t === undefined || t === ")") throw new SyntaxError("unbalanced");
      if (t === "OR" || t === "|") {
        if (!terms) throw new SyntaxError("empty");
        all &&= any;
        any = false;
        terms = 0;
        continue;
      }
      terms++;
      if (t === "(") {
        any = expression(")") || any;
      } else {
        any = hasPositiveWord(t, own) || any;
      }
    }
  };
  try {
    return expression(undefined);
  } catch {
    return false;
  }
}

/** Whether search text holds a real word to match, not only punctuation, OR, AND or your own address. Negation is refused earlier. */
function hasPositiveWord(text: string | undefined, own: Owned): boolean {
  if (!text) return false;
  // Words of two letters or digits that aren't OR, AND or a piece of your own address.
  return withoutOwn(text, own)
    // Marks stay inside a word (as in Hindi or Thai), except beside a Latin letter or digit, where Gmail may break the word.
    .split(/[^\p{L}\p{N}\p{M}]+|(?<=[a-z0-9])\p{M}+|\p{M}+(?=[a-z0-9])/u)
    .some((word) => WORD.test(word) && word !== "or" && word !== "and" && !own.parts.has(word));
}
