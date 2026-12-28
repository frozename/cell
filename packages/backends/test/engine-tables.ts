import { join } from "node:path";

const tables = /new (?:Map|Set)\b|Object\.fromEntries|JSON\.parse|\.json\(\)|\bgroupBy\b/g;

/** The uses in one source text, leaving out the lines of its comments. */
export function usesIn(source: string): string[] {
  const code = source.replaceAll(/^\s*(?:\/\/|\/?\*).*$/gm, "");
  return Array.from(code.matchAll(tables), ([use]) => use).sort();
}

/** What each source file uses of the engine's tables and JSON parser, by its path. */
export async function engineTables(root: string): Promise<Record<string, string[]>> {
  const found: [string, string[]][] = [];
  for await (const path of new Bun.Glob("**/*.ts").scan(root)) {
    const uses = usesIn(await Bun.file(join(root, path)).text());
    if (uses.length > 0) found.push([path, uses]);
  }
  return Object.fromEntries(found.sort(([a], [b]) => (a < b ? -1 : 1)));
}
