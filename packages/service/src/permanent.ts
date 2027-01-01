import { GmailApiError } from "@sifter/gmail";

/**
 * A Gmail or Sheets failure that will fail the same way again, so it is answered rather than retried. Anything else,
 * even with a status, is retried. A 403 is a lasting refusal (a Sheet not shared, a missing scope) unless Gmail says
 * or Drive says it is a rate limit; Sheets rate limits are 429. A row of the rule Sheet that can't be read stays so until the owner
 * corrects it.
 */
export function isPermanent(error: unknown): boolean {
  const lasting = [400, 403, 404, 413, 422];
  if (error instanceof GmailApiError) return lasting.includes(error.status) && !error.rateLimited;
  // Checked by name, since the service doesn't depend on the Sheets package.
  if (error instanceof Error && error.name === "SheetRowError") return true;
  if (error instanceof Error && error.name === "SheetsApiError") {
    const { status, rateLimited } = error as { status?: unknown; rateLimited?: unknown };
    return typeof status === "number" && lasting.includes(status) && rateLimited !== true;
  }
  return false;
}
