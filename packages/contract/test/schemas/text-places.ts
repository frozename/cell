interface Watched {
  readonly target: object;
  readonly name: string;
  /** The texts a call would use as names, or would parse. */
  readonly texts: (args: readonly unknown[]) => readonly unknown[];
}

const first = ([value]: readonly unknown[]): readonly unknown[] => [value];
const watched: readonly Watched[] = [
  { target: Map.prototype, name: "set", texts: first },
  { target: Set.prototype, name: "add", texts: first },
  { target: JSON, name: "parse", texts: first },
  {
    target: Object,
    name: "fromEntries",
    texts: ([entries]) => (entries as readonly (readonly unknown[])[]).map(([name]) => name),
  },
];

/** The nearest file in the stack after this one. A call in tail position leaves none of its own. */
function caller(): string {
  const files = new Error("place").stack?.match(/packages\/[^\s:()]+\.ts/gu) ?? [];
  return files.find((file) => !file.endsWith("text-places.ts")) ?? "unknown";
}

/**
 * The files from which a built-in table, `Object.fromEntries` or `JSON.parse` was given a text
 * holding one of `markers` while `work` ran.
 */
export async function placesGiven(
  markers: readonly string[],
  work: () => Promise<unknown>,
): Promise<string[]> {
  const places: string[] = [];
  const marked = (text: unknown): boolean =>
    typeof text === "string" && markers.some((marker) => text.includes(marker));
  const originals = watched.map(({ target, name, texts }) => {
    const descriptor = Object.getOwnPropertyDescriptor(target, name);
    if (descriptor === undefined) throw new Error(`missing ${name}`);
    const original = descriptor.value as (...args: unknown[]) => unknown;
    Object.defineProperty(target, name, {
      ...descriptor,
      value(this: unknown, ...args: unknown[]): unknown {
        // An iterator can be read only once, so the call gets the entries read here.
        const given = name === "fromEntries" ? [[...(args[0] as Iterable<unknown>)]] : args;
        if (texts(given).some(marked)) places.push(caller());
        return Reflect.apply(original, this, given);
      },
    });
    return { target, name, descriptor };
  });
  try {
    await work();
  } finally {
    for (const { target, name, descriptor } of originals)
      Object.defineProperty(target, name, descriptor);
  }
  return places.filter((place, index) => places.indexOf(place) === index).sort();
}

type Give = (text: string) => unknown;

/** Gives one text to every watched function, so that a test can see that each is watched. */
export const controls: readonly [string, Give][] = [
  ["Map.set", (text: string): unknown => new Map<string, number>().set(text, 1)],
  ["new Map", (text: string): unknown => new Map([[text, 1]])],
  ["Set.add", (text: string): unknown => new Set<string>().add(text)],
  ["new Set", (text: string): unknown => new Set([text])],
  ["Object.fromEntries", (text: string): unknown => Object.fromEntries([[text, 1]])],
  ["JSON.parse", (text: string): unknown => JSON.parse(`["${text}"]`)],
];
