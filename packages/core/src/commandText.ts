/**
 * Helpers for the text of a command email: removing the quoted original and
 * spotting the keywords that change how a command is applied.
 */

const QUOTE_MARKERS: RegExp[] = [
  /^On .+wrote:\s*$/m,
  /^On .+\r?\n.+wrote:\s*$/m,
  /^-{2,}\s*Original Message\s*-{2,}\s*$/im,
  /^-{2,}\s*Forwarded message\s*-{2,}\s*$/im,
  /^From:\s.+\r?\n(Sent|Date):\s/im,
  /^_{10,}\s*$/m,
];

/**
 * Returns just the user's own words from a reply: everything before the
 * quoted original, without `>` quote lines or a `-- ` signature.
 */
export function extractCommandText(body: string): string {
  let text = body.replace(/\r\n/g, "\n");
  let cut = text.length;
  for (const marker of QUOTE_MARKERS) {
    const match = marker.exec(text);
    if (match && match.index < cut) cut = match.index;
  }
  text = text.slice(0, cut);
  const signature = text.search(/^-- ?$/m);
  if (signature >= 0) text = text.slice(0, signature);
  return text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith(">"))
    .join("\n")
    .trim();
}

export interface CommandOptions {
  /** Apply immediately without a preview ("confirm", "apply" or "skip"). */
  applyWithoutPreview: boolean;
  /** Only apply to new mail, not to messages already in the inbox ("don't process inbox"). */
  newMailOnly: boolean;
}

/**
 * Reads the keywords that change how a command is applied.
 *
 * "skip" only means "skip the preview" when it isn't part of an action such
 * as "skip the inbox", so "label these Receipts and skip the inbox" still
 * gets a preview.
 */
export function readCommandOptions(commandText: string): CommandOptions {
  const text = commandText.toLowerCase().replace(/[‘’]/g, "'");
  const newMailOnly = /\b(don'?t|do not|no)\s+process(ing)?\s+(the\s+)?inbox\b/.test(text);
  const withoutActionSkips = text.replace(/\bskip(ping)?\s+(the\s+)?(inbox|spam)\b/g, " ");
  const applyWithoutPreview = /\b(confirm(ed)?|apply|skip(\s+(the\s+)?preview)?)\b/.test(withoutActionSkips);
  return { applyWithoutPreview, newMailOnly };
}
