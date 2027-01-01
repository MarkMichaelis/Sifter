import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { expect, it } from "vitest";
import { CUSTOM_REWRITER, REWRITERS, rewriterVersion } from "../../src/index.js";

/** The catalog, and the one rewriter that runs personal definitions. */
const NAMES = [...REWRITERS.map((r) => r.name), CUSTOM_REWRITER];
const folder = resolve(import.meta.dirname, "../../src/rewriters");

/** Every file a rewriter's code comes from, itself included: what it imports, and what those import. */
function sourcesOf(file: string, found = new Set<string>()): Set<string> {
  if (found.has(file)) return found;
  found.add(file);
  for (const [, from] of readFileSync(file, "utf8").matchAll(/\bfrom\s*["']([^"']+)["']|\bimport\s*\(?\s*["']([^"']+)["']/g)) {
    // Another package's code could change without the version, so a rewriter and the shared code use none.
    if (!from?.startsWith("./")) throw new Error(`${relative(folder, file)} imports ${from ?? "a module dynamically"}; rewriters import only files of this folder.`);
    sourcesOf(join(dirname(file), from.replace(/\.js$/, ".ts")), found);
  }
  return found;
}

function versionOf(name: string): string {
  const hash = createHash("sha256");
  for (const file of [...sourcesOf(join(folder, `${name}.ts`))].sort()) {
    hash.update(`${relative(folder, file)}\n${readFileSync(file, "utf8").replaceAll("\r\n", "\n")}\n`);
  }
  return hash.digest("hex").slice(0, 32);
}

/*
 * The owner approves one version of a rewriter; a change to its code turns
 * its rules off until they approve again. After a change you mean to ship, run
 *   npx vitest run packages/core/test/rewriters/versions.test.ts --update
 */
it("holds the version of every rewriter's code as it is now", async () => {
  const entries = NAMES.map((name) => `  "${name}": "${versionOf(name)}",\n`).join("");
  const file = `/** The hash of each rewriter's source and the shared files it uses. Written by test/rewriters/versions.test.ts; don't edit. */\nexport const REWRITER_VERSIONS: Readonly<Record<string, string>> = {\n${entries}};\n`;
  await expect(file).toMatchFileSnapshot(join(folder, "versions.ts"));
});

it("gives every rewriter a file of its own, which no other rewriter imports", () => {
  const own = NAMES.map((name) => `${name}.ts`);
  expect(readdirSync(folder).filter((f) => !["html.ts", "index.ts", "rewrite.ts", "versions.ts"].includes(f)).sort()).toEqual([...own].sort());
  for (const name of NAMES) {
    const used = [...sourcesOf(join(folder, `${name}.ts`))].map((f) => relative(folder, f));
    expect(used.filter((f) => own.includes(f))).toEqual([`${name}.ts`]);
    expect(used).toContain("rewrite.ts");
    expect(rewriterVersion(name)).toMatch(/^[0-9a-f]{32}$/);
  }
});
