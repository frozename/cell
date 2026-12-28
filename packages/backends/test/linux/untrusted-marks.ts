/** Whether a value that an engine table or parser was given holds one of the marks. */
function holds(value: unknown, marks: readonly string[]): boolean {
  return typeof value === "string" && marks.some((mark) => value.includes(mark));
}

/** The nearest product source line of a stack, if it has one. */
function nearest(stack: string): string {
  return /packages\/[\w-]+\/src\/[\w./-]+:\d+/.exec(stack)?.[0] ?? "elsewhere";
}

/**
 * Reports each engine table, Object.fromEntries and JSON.parse that is given a text with a mark,
 * by the product line that did it. Returns what puts the engine's own functions back.
 */
export function watchMarks(marks: readonly string[], report: (place: string) => void): () => void {
  const set: typeof Map.prototype.set = Reflect.get(Map.prototype, "set");
  const add: typeof Set.prototype.add = Reflect.get(Set.prototype, "add");
  const { fromEntries } = Object;
  const { parse } = JSON;
  const { stackTraceLimit } = Error;
  Error.stackTraceLimit = 100;
  const seen = (what: string, value: unknown): void => {
    if (holds(value, marks)) report(`${what} ${nearest(new Error().stack ?? "")}`);
  };
  Map.prototype.set = function (
    this: Map<unknown, unknown>,
    key: unknown,
    value: unknown,
  ): Map<unknown, unknown> {
    seen("Map", key);
    return Reflect.apply(set, this, [key, value]) as Map<unknown, unknown>;
  };
  Set.prototype.add = function (this: Set<unknown>, key: unknown): Set<unknown> {
    seen("Set", key);
    return Reflect.apply(add, this, [key]) as Set<unknown>;
  };
  Object.fromEntries = (entries: Iterable<readonly unknown[]>): Record<string, unknown> => {
    const members = [...entries];
    for (const [name] of members) seen("fromEntries", name);
    return Reflect.apply(fromEntries, Object, [members]) as Record<string, unknown>;
  };
  JSON.parse = (...given: Parameters<typeof JSON.parse>): unknown => {
    seen("parse", given[0]);
    return Reflect.apply(parse, JSON, given) as unknown;
  };
  return (): void => {
    Map.prototype.set = set;
    Set.prototype.add = add;
    Object.fromEntries = fromEntries;
    JSON.parse = parse;
    Error.stackTraceLimit = stackTraceLimit;
  };
}

/** Gives a mark to each engine table and parser that is watched, as a control. */
export function useMark(mark: string): void {
  new Map<string, number>([[mark, 1]]).get(mark);
  new Set([mark]).has(mark);
  Object.fromEntries([[mark, 1]]);
  JSON.parse(JSON.stringify(mark));
}
