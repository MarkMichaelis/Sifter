import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseHeaderBlock, type HeaderMap } from "../src/headers.js";
import type { OwnerIdentity } from "../src/senderIdentity.js";

const FIXTURE_DIR = join(import.meta.dirname, "../../../tests/fixtures/newsletter-headers");

/** The anonymized owner used when the fixtures were generated. */
export const OWNER: OwnerIdentity = { addresses: ["user@example.com", "group@example.com"] };

export function fixtureNames(): string[] {
  return readdirSync(FIXTURE_DIR).filter((name) => name.endsWith(".headers.eml")).sort();
}

export function loadFixture(name: string): HeaderMap {
  return parseHeaderBlock(readFileSync(join(FIXTURE_DIR, name), "utf8"));
}

export function fixtureStartingWith(prefix: string): HeaderMap {
  const name = fixtureNames().find((n) => n.startsWith(prefix));
  if (!name) throw new Error(`No fixture starts with "${prefix}"`);
  return loadFixture(name);
}
