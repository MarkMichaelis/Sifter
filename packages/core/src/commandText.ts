/**
 * Helpers for the text of a command email: removing the quoted original and
 * spotting the keywords that change how a command is applied.
 */

/** Gmail's attribution, which can wrap over up to three lines. */
const ATTRIBUTION = /^On [^\n]*(?:\n[^\n]*){0,2}wrote:\s*$/gm;
/** What dates or addresses an attribution: a digit, an @ or an English weekday. Without one, "On ... wrote:" is the user's own line. */
const DATE_OR_ADDRESS = /[\p{N}@]|\b(?:mon|tue|wed|thu|fri|sat|sun)/iu;

/** Where the quoted original's attribution starts, or -1. */
function findAttribution(text: string): number {
  for (const { 0: match, index } of text.matchAll(ATTRIBUTION)) {
    // The user's own line can start with "On" just above it. Then a blank line stands between, and only the later
    // start has the date or address: a date above it means an attribution whose sender's name holds line breaks.
    const later = match.search(/(?<=\n[^\S\n]*\n)On /);
    if (later >= 0 && !DATE_OR_ADDRESS.test(match.slice(0, later)) && DATE_OR_ADDRESS.test(match.slice(later))) return index + later;
    if (DATE_OR_ADDRESS.test(match)) return index;
  }
  return -1;
}

const QUOTE_MARKERS: RegExp[] = [
  /^-{2,}\s*(Original Message|Forwarded message|Ursprüngliche Nachricht|Message d'origine)\s*-{2,}\s*$/im,
  // Outlook-style quoted headers in common languages: a From line followed within
  // three lines by a Sent or Date line.
  /^(From|Von|De|Da|Van):\s[^\n]*(\n[^\n]*){0,2}\n(Sent|Date|Gesendet|Datum|Envoyé|Enviado|Inviato|Verzonden):\s/im,
  /^_{10,}\s*$/m,
];

/** A lone carriage return, or a Unicode line or paragraph separator. */
const OTHER_BREAK = /[\r\u2028\u2029]/g;
const isQuoted = (line: string) => line.trimStart().startsWith(">");

/**
 * Turns those breaks inside a line into "\n", because "^" in the markers
 * matches after them too. The sender may have written them: in a quoted line,
 * what follows is still the quote, so there they become spaces, and they never
 * make a blank line, which would end the user's own text above an attribution.
 */
function withPlainBreaks(line: string): string {
  if (isQuoted(line)) return line.replace(OTHER_BREAK, " ");
  const pieces = line.split(OTHER_BREAK);
  return pieces.length === 1 ? line : pieces.filter((piece) => piece.trim()).join("\n");
}

export interface ExtractedCommand {
  /** The user's own words. */
  text: string;
  /** Whether a quoted original was found and removed. */
  quoteFound: boolean;
}

/**
 * Returns just the user's own words from a reply: everything before the
 * quoted original, without `>` quote lines or a `-- ` signature, and whether
 * a quoted original was found.
 */
export function extractCommand(body: string): ExtractedCommand {
  let text = body.replace(/\r\n/g, "\n").split("\n").map(withPlainBreaks).join("\n");
  let cut = findAttribution(text);
  for (const marker of QUOTE_MARKERS) {
    const match = marker.exec(text);
    if (match && (cut < 0 || match.index < cut)) cut = match.index;
  }
  // [^\S\n], not \s, which would try every run of blank lines again from each of its lines.
  const hasQuoteLines = /^[^\S\n]*>/m.test(text);
  if (cut >= 0) text = text.slice(0, cut);
  const signature = text.search(/^-- ?$/m);
  if (signature >= 0) text = text.slice(0, signature);
  const result = text
    .split("\n")
    .filter((line) => !isQuoted(line))
    .join("\n")
    .trim();
  return { text: result, quoteFound: cut >= 0 || hasQuoteLines };
}

/** A closing line: "Thanks," "Thank you!" "Best regards," and the like, optionally with a name after it on the same line. */
const CLOSING = /^(?:thanks(?: again| so much| very much)?|thank you(?: so much| very much)?|many thanks|thx|ty|cheers|best regards|kind regards|warm regards|regards|all the best|best|sincerely|yours|talk soon)[,.!]*(?:,? +(\S.*))?$/i;
/** A name: one to four capitalised words of letters, dots, apostrophes and hyphens, up to 40 characters. */
const NAME = /^(?=.{1,40}$)\p{Lu}[\p{L}.'-]*( \p{Lu}[\p{L}.'-]*){0,3}$/u;
/** Words that make a "name" an instruction ("Wait", "Not Bills", "Archive Them"), so it is never dropped. */
const NOT_A_NAME = /^(no|not|nope|wait|stop|cancel|don't|dont|do|undo|but|also|except|only|and|or|archive|delete|trash|remove|label|star|skip|move|keep|change|add|use|instead|never|always|buy|nevermind|nvm|nah|hold|actually|sorry|oops|just|too|inbox|unread|read|spam|without|unless|forget|ignore|western|important|starred|done|them|it|as|all|none|nothing|everything|notify|push|forward|unsubscribe|new|yes|ok|okay|sure|confirm|apply)$/;
/** A mobile mail client's tag line: "Sent from my iPhone", "Sent from my Galaxy S24". */
const SENT_FROM = /^sent from my \w+(?: \w+){0,3}[.!]?$/i;
/** Lines longer than this are never part of a sign-off, which also keeps the patterns fast. */
const MAX_SIGN_OFF_LINE = 100;

const isName = (text: string) =>
  NAME.test(text) && !text.toLowerCase().split(/[ -]+/).some((word) => NOT_A_NAME.test(word.replace(/[.']+$/, "")));
/** Folds typographic apostrophes and no-break spaces, which phones and mail clients add. */
const plain = (line: string) => line.replace(/[\u2018\u2019\u02BC]/g, "'").replace(/[\u00A0\u202F]/g, " ").trim();

/**
 * Drops a sign-off that mail clients and people add after a short reply, so
 * "yes" followed by "Thanks, Alex" still reads as "yes". Only a closing word,
 * with a name on its line or on up to two lines after it, or a "Sent from my
 * ..." line at the end, is dropped. Other words stay, and so does a "name"
 * holding a word such as "not", "wait" or "archive", so an instruction after
 * "yes" is kept; only an instruction that looks like a plain name is lost.
 */
export function withoutSignOff(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n").map(plain);
  const trimmedEnd = () => {
    while (lines.length && !lines.at(-1)) lines.pop();
  };
  trimmedEnd();
  const last = () => lines.at(-1)!;
  if (lines.length && last().length <= MAX_SIGN_OFF_LINE && SENT_FROM.test(last())) {
    lines.pop();
    trimmedEnd();
  }
  // The closing is the last line, or one or two lines before the end with only names after it.
  for (let names = 0; names <= 2 && names < lines.length - 1; names++) {
    const after = lines.slice(lines.length - names);
    if (!after.every(isName)) break;
    const line = lines[lines.length - 1 - names]!;
    const closing = line.length <= MAX_SIGN_OFF_LINE ? CLOSING.exec(line) : null;
    if (closing && (closing[1] === undefined || (names === 0 && isName(closing[1])))) {
      lines.length -= names + 1;
      trimmedEnd();
      break;
    }
  }
  return lines.join("\n").trim() || text.trim();
}

/** Returns just the user's own words from a reply. */
export function extractCommandText(body: string): string {
  return extractCommand(body).text;
}

export interface CommandOptions {
  /** Apply immediately without a preview: a standalone "confirm" or "apply". */
  applyWithoutPreview: boolean;
  /** Only apply to new mail, not to messages already in the inbox ("don't process inbox"). */
  newMailOnly: boolean;
  /**
   * Asks for the inbox too ("do the inbox too", "process the inbox"). The
   * default already does, so this only matters in an answer to Sifter's
   * question, where it undoes "new mail only" said earlier. Never true
   * together with `newMailOnly`.
   */
  includeInbox: boolean;
}

export interface ReadOptions {
  /**
   * Set to true only when the text is known to be just the user's own words:
   * a reply whose quoted original was found and removed, or a new email with
   * nothing quoted. Otherwise the text may contain someone else's message, so
   * "confirm" and "apply" are ignored and the preview is always shown.
   */
  quoteRemoved?: boolean;
}

const INBOX_OBJECT = "(the |my )?(inbox|existing (mail|messages|emails)|old (mail|messages|emails))";
/** A clause asking for the inbox too, with its own verb: "do the inbox too", "process the inbox", "apply it to my inbox as well". */
const INCLUDE_INBOX = new RegExp(`^(please |also )*(process|do|include|apply (it |this |them |that )?to) ${INBOX_OBJECT}( (too|as well|also))?( please)?$`);
/** The bare form, "inbox too", counts only as a whole sentence, since in a clause it takes the verb before it ("skip spam and the inbox too"). */
const INBOX_TOO = new RegExp(`^(please |also )*${INBOX_OBJECT} (too|as well)( please)?$`);
const INBOX_WORDS = /\b(inbox|existing (mail|messages|emails)|old (mail|messages|emails))\b/g;
/** `text` without any of `chars` at either end. */
function trimChars(text: string, chars: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && chars.includes(text[start]!)) start++;
  while (end > start && chars.includes(text[end - 1]!)) end--;
  return text.slice(start, end);
}

/** Any of these in a sentence means it isn't asking for the inbox. */
const NEGATION = /\b(no|not|never|without|nothing|none|neither|nor|cannot|except|excluding|avoid|unless|rather|instead|stop|dont|cant|wont|doesnt|didnt|shouldnt|wouldnt|couldnt|isnt|arent|wasnt|werent|hasnt|havent|hadnt|mustnt|aint)\b|n't\b/;

const NEW_MAIL = String.raw`(new|future|incoming|upcoming)\s+(mail|e-?mails?|messages?)`;
const FROM_NOW = String.raw`(from\s+now\s+on|going\s+forwards?|from\s+here\s+on(\s+out)?)`;
/** "Isn't", "wouldn't" and the like (up to the "n't" or "nt") that open a question. Not "don't", which opens a request. */
const QUESTION_OPENER = String.raw`(^|[.!?;:,("“\n–—-]|\b(but|so|and))\s{0,9}(is|are|was|were|would|should|could|wo|ca|does)(?=n'?t\s[^.!?;]{0,200}\?)`;
/**
 * Words that negate the phrase after them on the same line: "not just new mail", "isnt for new mail only", "rather than just new mail".
 * Not across a line break, where a new line usually starts a new thought, and not "why not", "or not", "not more than" or
 * "better late than never". Nor does a contraction that opens a question ("isn't new mail only better?"), since it suggests it.
 */
const NEGATED = String.raw`(\b(?<!\b(why|or|if|whether)\s+)not|\bcannot|(?<!${QUESTION_OPENER})n't|\b(do|does|did|is|are|was|were|ca|wo|should|would|could|has|have|had|must|ai)(?<!${QUESTION_OPENER})nt|\b(?<!\bthan\s+)never|\b(rather|(?<!(\b(nothing|anything|no|not|never)|n't)\s+((want|need|any|much)\s+(for\s+)?)?)more)\s+than|\bnot[^\S\n]+(really|simply|merely))[^\S\n]+`;
/** Small words that can stand between a negation and the phrase it negates: "not just for the new mail only". */
const FILLER = String.raw`((just|only|for|to|on|the)\s+){0,3}`;
/** "Only" or "just" that isn't negated. Lookbehinds are checked only at a word start, so they stay fast. */
const ONLY = String.raw`\b(?<!${NEGATED})(only|just)`;
/** The end of a clause, so "from now on only archive these" and "just going forward this to you" don't count. A line break counts as an end: reading a wrapped line wrongly leaves the inbox alone, the safe way. */
const END = String.raw`([.,;:!?)\n]|and\b|please\b|thanks?\b|$)`;
/** A dash or quote counts only before an end, so "from now on only - archive these" still leads into the rule. */
const CLAUSE_END = String.raw`(?=\s*(["'“”„«»–—-]+\s*)?${END})`;
/**
 * Other ways of saying "new mail only". "From now on" and "going forward" count only with "only" or "just" beside them,
 * since on their own they usually say what the rule does ("from now on, archive these"), not that the inbox is left alone.
 * Either counts only where the clause ends, since "from now on only archive these" also says what the rule does.
 * None counts when negated ("not for new mail only").
 */
const NEW_MAIL_ONLY = [
  new RegExp(String.raw`\b(?<!${NEGATED}${FILLER})${NEW_MAIL}\s+only\b`),
  new RegExp(String.raw`${ONLY}\s+(for\s+|to\s+|on\s+)?(the\s+)?${NEW_MAIL}\b`),
  new RegExp(String.raw`${ONLY}\s+appl(y|ies)\s+((it|this|them|that)\s+)?(to|on|for)\s+(the\s+)?${NEW_MAIL}\b`),
  // With a noun object or "affects", only "only" counts ("just apply the label to new mail" softens an ordinary command), and an object
  // (up to eight words without punctuation, none of which starts a condition or sends it to existing mail) needs "to", "on" or "for" after it.
  new RegExp(String.raw`\b(?<!${NEGATED})only\s+(appl(y|ies)\s+((?!(if|when|unless|(to|on|for)\s+((the|my)\s+)?(inbox|(existing|old)\s+(mail|e-?mails?|messages?)))\s)[^\s.,;:!?]+\s+){0,8}(to|on|for)\s+|affects?\s+)(the\s+)?${NEW_MAIL}\b`),
  new RegExp(String.raw`\b(?<!${NEGATED})only\s+apply\s+${NEW_MAIL}\b${CLAUSE_END}`),
  new RegExp(String.raw`\b(?<!${NEGATED}${FILLER})${FROM_NOW}\s+only\b${CLAUSE_END}`),
  new RegExp(String.raw`${ONLY}\s+${FROM_NOW}\b${CLAUSE_END}`),
];
/**
 * "Not retroactively". A question counts too ("is this not retroactive?"): telling it from a request put as a
 * question ("would it be possible to archive these, not retroactively?") by its wording kept failing, and a wrong
 * reading that way processes the inbox. Reading a question as new mail only leaves the inbox alone, and the preview shows it.
 */
const NOT_RETROACTIVE = [
  /\b(not|non-?|never)\s*retro-?active(ly)?\b/,
  /\b(don'?t|do\s+not)\s+(apply|make)\s+(it\s+|this\s+|that\s+|them\s+)?retro-?active(ly)?\b/,
];

/** "Not just new mail, " opening a sentence: it asks for more, so its "not" doesn't refuse the inbox named after it. */
const MORE_THAN_NEW = new RegExp(String.raw`^[\s¶]*((no|yes), )?not (just|only) ((for|to|on) )?(the )?${NEW_MAIL}( only)?(,| [–—-]+) (but )?`);

// "Apply now" is deliberately absent: it is a common marketing call to action.
const STANDALONE_APPLY = /^(please\s+|yes,?\s+)?(confirm(ed)?|apply)(\s+(it|this|that|them))?$/;

/**
 * Reads the keywords that change how a command is applied. Without
 * `quoteRemoved: true`, the preview is never skipped.
 *
 * "Confirm" and "apply" only count as a sentence or line of their own ("Archive
 * these. Confirm."), never inside other text such as "apply the Receipts
 * label" or "don't apply yet". "Skip" is deliberately not a keyword, because it
 * is ambiguous with actions such as "skip the inbox".
 */
export function readCommandOptions(commandText: string, options: ReadOptions = {}): CommandOptions {
  const text = commandText.toLowerCase().replace(/[‘’ʼ´`′＇ʹ]/g, "'");
  const newMailOnly =
    /\b(don'?t|do not|no)\s+(process|touch|apply\s+to)(ing)?\s+(the\s+|my\s+)?(inbox|existing(\s+(mail|messages|emails))?|old\s+(mail|messages|emails))\b/.test(text) ||
    NEW_MAIL_ONLY.some((pattern) => pattern.test(text)) ||
    NOT_RETROACTIVE.some((pattern) => pattern.test(text));
  // Only a clause that is nothing but the request counts ("and do the inbox too"), in a sentence with no negation that
  // isn't a question, so "don't include the inbox", "skip the inbox too" and "do the inbox?" never do. Line breaks and
  // ellipses are read as spaces, since mail is wrapped and an ellipsis doesn't end the thought; a blank line ends a
  // clause with its own verb (a sign-off often follows it), but not a sentence, so a negation before it still counts.
  // A typed "¶" is dropped first, so it is only ever the marker. A "?" anywhere in a sentence (only its ending can
  // hold one) makes it a question. Ends are trimmed by a loop, not an end-anchored regex, which can be slow on long runs.
  const sentencesForInbox = (text.replace(/[.…]{2,}|…|¶/g, " ").replace(/\n[^\S\n]*\n\s*/g, " ¶ ").replace(/\s+/g, " ").match(/[^.!?;]+[.!?;]*/g) ?? [])
    .map((sentence) => sentence.replace(MORE_THAN_NEW, ""))
    // A sentence that speaks of the inbox twice ("leave the inbox and existing mail too") is about something else as well.
    .filter((sentence) => !sentence.includes("?") && !NEGATION.test(sentence) && (sentence.match(INBOX_WORDS) ?? []).length === 1)
    .map((sentence) => trimChars(sentence, " ¶.!;"));
  const includeInbox =
    !newMailOnly &&
    sentencesForInbox.some(
      (sentence) => INBOX_TOO.test(sentence) || sentence.split(/[,:()\u2013\u2014¶]+|\s-\s|\band\b/).some((clause) => INCLUDE_INBOX.test(clause.trim())),
    );
  const sentences = text
    .split(/[\n.!?;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const applyWithoutPreview = options.quoteRemoved === true && sentences.some((s) => STANDALONE_APPLY.test(s));
  return { applyWithoutPreview, newMailOnly, includeInbox };
}

/** An answer to a consolidation plan: every proposed item, or only the numbers named. */
export type PlanApproval = { all: true } | { numbers: number[] };

/**
 * Reads the first paragraph of the owner's answer to a consolidation plan
 * (spec: Importing and consolidating existing filters, step 5): exactly
 * "yes", or "yes" followed by item numbers (spaces, commas or "and"
 * between them). Anything else, a range or extra words included, is no
 * approval, so nothing is applied on a guess.
 */
export function readPlanApproval(answer: string): PlanApproval | undefined {
  // The whole first paragraph, so "yes" with "but not 2" on the next line is not read as everything.
  const paragraph = withoutSignOff(answer).split(/\r?\n\s*\r?\n/)[0]!;
  const line = paragraph.replace(/\s+/g, " ").trim().toLowerCase().replace(/[.!]+$/, "");
  const match = /^yes((?:[\s,]+(?:and\s+)?\d+)*)$/.exec(line);
  if (!match) return undefined;
  const numbers = [...new Set((match[1]!.match(/\d+/g) ?? []).map(Number))].sort((a, b) => a - b);
  if (!numbers.length) return { all: true };
  return numbers.every((n) => n > 0) ? { numbers } : undefined;
}
