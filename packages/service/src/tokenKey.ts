/** The Cloud KMS key that protects the stored sign-ins; infra/Setup-GoogleCloud.ps1 makes it. */
export function tokenKeyName(projectId: string): string {
  return `projects/${projectId}/locations/global/keyRings/sifter/cryptoKeys/mailbox-tokens`;
}

const KMS_TIMEOUT_MS = 10_000;

export interface TokenKeyOptions {
  projectId: string;
  /** An access token for the service's own account: `sifter-connect` may only encrypt, `sifter-runtime` only decrypt. */
  getToken(): Promise<string>;
  fetch?: typeof fetch;
}

/**
 * Encrypts and decrypts refresh tokens with Cloud KMS. A token is far below
 * KMS's 64 KiB limit, so KMS encrypts it directly and no data key is stored.
 * The mailbox's address is bound in, so a stored token moved to another
 * mailbox's record can't be decrypted there.
 */
export class TokenKey {
  constructor(private readonly options: TokenKeyOptions) {}

  async encrypt(account: string, refreshToken: string): Promise<string> {
    const { ciphertext } = await this.call<{ ciphertext?: string }>("encrypt", account, { plaintext: Buffer.from(refreshToken, "utf8").toString("base64") });
    if (!ciphertext) throw new Error("Cloud KMS returned no ciphertext.");
    return ciphertext;
  }

  async decrypt(account: string, ciphertext: string): Promise<string> {
    const { plaintext } = await this.call<{ plaintext?: string }>("decrypt", account, { ciphertext });
    if (!plaintext) throw new Error("Cloud KMS returned no plaintext.");
    return Buffer.from(plaintext, "base64").toString("utf8");
  }

  private async call<T>(operation: "encrypt" | "decrypt", account: string, body: Record<string, string>): Promise<T> {
    const response = await (this.options.fetch ?? fetch)(`https://cloudkms.googleapis.com/v1/${tokenKeyName(this.options.projectId)}:${operation}`, {
      method: "POST",
      headers: { authorization: `Bearer ${await this.options.getToken()}`, "content-type": "application/json" },
      body: JSON.stringify({ ...body, additionalAuthenticatedData: Buffer.from(account.toLowerCase(), "utf8").toString("base64") }),
      signal: AbortSignal.timeout(KMS_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Cloud KMS ${operation} failed (${response.status}).`);
    return (await response.json()) as T;
  }
}
