import { randomUUID } from "node:crypto";
import type { BackupStore } from "@sifter/app";
import { SheetsClient, type ClientOptions } from "./sheetsRuleStore.js";

const UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3/files";

/**
 * Saves filter backups as files in the account's own Drive (spec: Importing
 * and consolidating existing filters), under the same per-file scope as the
 * rule spreadsheet (SHEETS_SCOPE, drive.file), which reaches only files
 * Sifter created. An upload whose answer was lost isn't retried, so a backup
 * is never saved twice without anyone seeing it.
 */
export class DriveBackupStore implements BackupStore {
  private readonly client: SheetsClient;

  constructor(options: ClientOptions) {
    this.client = new SheetsClient(options);
  }

  async save(account: string, name: string, mimeType: string, content: string): Promise<string> {
    const boundary = `sifter-${randomUUID()}`;
    const body = [
      `--${boundary}`,
      "Content-Type: application/json; charset=UTF-8",
      "",
      JSON.stringify({ name, mimeType }),
      `--${boundary}`,
      `Content-Type: ${mimeType}`,
      "",
      content,
      `--${boundary}--`,
      "",
    ].join("\r\n");
    const created = await this.client.call<{ id: string }>(account, "files.create", {
      method: "POST",
      url: UPLOAD_URL,
      query: { uploadType: "multipart", fields: "id" },
      raw: { contentType: `multipart/related; boundary=${boundary}`, body },
      retryUnsure: false,
    });
    if (typeof created.id !== "string" || !created.id) throw new Error("Drive saved the backup but answered without a file ID.");
    return created.id;
  }
}
