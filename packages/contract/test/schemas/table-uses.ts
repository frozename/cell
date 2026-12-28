const comment = /^\s*(?:\/\/|\/?\*)/u;
const use =
  /\b(?:new|extends)\s+(?:Map|Set)\b|\b(?:fromEntries|groupBy)\b|\bJSON\.parse\b|[=(,]\s*JSON\b(?!\.)/u;

/** The lines of code that make a built-in table, build an object from entries or parse JSON. */
export function usesIn(source: string): string[] {
  return source
    .split("\n")
    .filter((line) => !comment.test(line) && use.test(line))
    .map((line) => line.trim());
}

/** The uses in every source file of a directory, each after the path of its file. */
export async function tableUses(directory: string): Promise<string[]> {
  const uses: string[] = [];
  for await (const file of new Bun.Glob("**/*.ts").scan(directory)) {
    const source = await Bun.file(`${directory}/${file}`).text();
    uses.push(...usesIn(source).map((line) => `${file}: ${line}`));
  }
  return uses.sort();
}
