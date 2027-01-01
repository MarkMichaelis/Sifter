import { readFile } from "node:fs/promises";
import { z } from "zod";
import { address, ConfigError, parseSettings, projectId } from "./config.js";

/**
 * The sign-in settings: a Secret Manager secret mounted into the worker and
 * the sign-in service. It is apart from the main settings file, whose
 * addresses and keys the public service has no use for. Another folder too,
 * because Cloud Run mounts one secret per folder.
 */
export const SIGN_IN_CONFIG_PATH = "/etc/sifter-sign-in/config.json";

const baseUrl = z
  .string()
  .max(200)
  .regex(/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+$/, "must be https:// and a host name in lower case, with nothing after it");

const SignIn = z
  .object({
    projectId,
    /** The OAuth client ("Web application") made in the Google Cloud console. */
    clientId: z.string().regex(/^[A-Za-z0-9-]{10,200}\.apps\.googleusercontent\.com$/, "must be an OAuth client ID ending in .apps.googleusercontent.com"),
    clientSecret: z.string().regex(/^[\x21-\x7e]{16,200}$/, "must be the OAuth client's secret"),
    /** Where people reach the sign-in service; the client's redirect URI is this plus /oauth/callback. */
    baseUrl,
    /** Where MCP clients reach the MCP service; without it there is none. Its redirect URI is this plus /google/callback. */
    mcpBaseUrl: baseUrl.optional(),
    /** Who may connect a mailbox: single addresses, and every address of a domain. */
    allow: z
      .object({
        addresses: z.array(address).max(100).optional(),
        domains: z
          .array(z.string().regex(/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/, "must be a domain, without @").transform((d) => d.toLowerCase()))
          .max(50)
          .optional(),
      })
      .strict(),
  })
  .strict();

export interface SignInConfig {
  projectId: string;
  clientId: string;
  clientSecret: string;
  baseUrl: string;
  mcpBaseUrl?: string;
  allow: { addresses: string[]; domains: string[] };
}

/** Reads the sign-in settings' text. An error names where the problem is and never quotes the file. */
export function parseSignInConfig(text: string): SignInConfig {
  const { allow, ...rest } = parseSettings(SignIn, text);
  return { ...rest, allow: { addresses: allow.addresses ?? [], domains: allow.domains ?? [] } };
}

/** Reads the sign-in settings; undefined when there are none, and then no one can sign in. */
export async function loadSignInConfig(read: (path: string) => Promise<string> = (path) => readFile(path, "utf8")): Promise<SignInConfig | undefined> {
  let text: string;
  try {
    text = await read(SIGN_IN_CONFIG_PATH);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return parseSignInConfig(text);
  } catch (error) {
    throw error instanceof ConfigError ? new ConfigError(`${error.problem} (the sign-in settings)`) : error;
  }
}

/** Whether this address may connect its mailbox. A domain covers its own addresses, not its subdomains'. */
export function mayConnect(config: SignInConfig, mailbox: string): boolean {
  const lower = mailbox.toLowerCase();
  return config.allow.addresses.includes(lower) || config.allow.domains.includes(lower.slice(lower.lastIndexOf("@") + 1));
}
