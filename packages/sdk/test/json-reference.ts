// The decoder that JSON.parse and a scan for repeated names make up, to compare the reader with.

function stringEnd(text: string, start: number): number {
  let index = start + 1;
  while (text[index] !== '"') index += text[index] === "\\" ? 2 : 1;
  return index + 1;
}

type Selected = ReadonlySet<string>;
type Names = Set<string> | undefined;

function addName(text: string, start: number, end: number, names: Names, only?: Selected): void {
  if (names === undefined || !text.slice(end).trimStart().startsWith(":")) return;
  const name = JSON.parse(text.slice(start, end)) as string;
  if (only?.has(name) === false) return;
  if (names.has(name)) throw new TypeError("Duplicate JSON key");
  names.add(name);
}

/** What JSON.parse gives, or a refusal if an object repeats a name that is among the selected. */
export function referenceJson(text: string, selected?: Selected): unknown {
  const value: unknown = JSON.parse(text);
  const open: Names[] = [];
  for (let index = 0; index < text.length; index++) {
    const char = text[index] ?? "";
    if (char === "{")
      open.push(selected === undefined || open.length === 0 ? new Set() : undefined);
    if (char === "[") open.push(undefined);
    if ("}]".includes(char)) open.pop();
    if (char !== '"') continue;
    const end = stringEnd(text, index);
    addName(text, index, end, open.at(-1), selected);
    index = end - 1;
  }
  return value;
}
