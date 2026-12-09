export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Path = readonly (number | string)[];

export interface Edit {
  readonly at: Path;
  readonly duplicate?: string;
  readonly extra?: boolean;
  readonly value?: Json;
}

export interface Exceptions {
  readonly optional?: readonly string[];
  readonly nullable?: readonly string[];
  readonly maps?: readonly string[];
  readonly openObjects?: readonly string[];
  readonly opaque?: readonly string[];
}

export interface Negative {
  readonly name: string;
  readonly text: string;
}

function isObject(value: Json): value is Record<string, Json> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function render(value: Json, edit: Edit): string {
  if (edit.at.length === 0 && edit.value !== undefined) return JSON.stringify(edit.value);
  if (Array.isArray(value)) return renderArray(value, edit);
  if (isObject(value)) return renderObject(value, edit);
  return JSON.stringify(value);
}

function childEdit(edit: Edit, key: number | string): Edit | undefined {
  if (edit.at[0] !== key) return { at: [] };
  if (edit.at.length > 1) return { ...edit, at: edit.at.slice(1) };
  return edit.value === undefined && edit.duplicate === undefined && edit.extra === undefined
    ? undefined
    : { ...edit, at: [] };
}

function renderArray(values: Json[], edit: Edit): string {
  const items = values.flatMap((value, index) => {
    const child = childEdit(edit, index);
    return child === undefined ? [] : [render(value, child)];
  });
  return `[${items.join(",")}]`;
}

function renderObject(value: Record<string, Json>, edit: Edit): string {
  const fields = Object.entries(value).flatMap(([key, member]) => {
    const child = childEdit(edit, key);
    if (child === undefined) return [];
    const pair = `${JSON.stringify(key)}:${render(member, child)}`;
    return edit.at.length === 0 && edit.duplicate === key ? [pair, pair] : [pair];
  });
  if (edit.at.length === 0 && edit.extra === true) fields.push('"extra":true');
  if (edit.at.length === 0 && edit.duplicate === "extra" && fields.length === 0)
    fields.push('"extra":true', '"extra":true');
  return `{${fields.join(",")}}`;
}

export function editJson(value: Json, edit: Edit): string {
  return render(value, edit);
}

function exceptionPath(path: Path): string {
  return path.map((part) => (typeof part === "number" ? "*" : part)).join(".");
}

function isOpaque(path: Path, rules: Exceptions): boolean {
  return (
    rules.opaque?.some(
      (prefix) => exceptionPath(path.slice(0, prefix.split(".").length)) === prefix,
    ) ?? false
  );
}

function typeOf(value: Json): string {
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

const replacements = ["wrong-type", -1, false, [], {}] satisfies Json[];

function* valueEdits(value: Json, path: Path, rules: Exceptions): Generator<[string, Edit]> {
  const key = exceptionPath(path);
  const parent = exceptionPath(path.slice(0, -1));
  const field = typeof path.at(-1) === "string";
  const opaque = isOpaque(path, rules);
  if (
    field &&
    rules.optional?.includes(key) !== true &&
    rules.maps?.includes(parent) !== true &&
    !isOpaque(path.slice(0, -1), rules)
  )
    yield ["omit", { at: path }];
  if (opaque) return;
  if (value !== null && rules.nullable?.includes(key) !== true)
    yield ["null", { at: path, value: null }];
  for (const replacement of replacements) {
    if (typeOf(value) !== typeOf(replacement))
      yield [`as-${typeOf(replacement)}`, { at: path, value: replacement }];
  }
}

function* walk(value: Json, path: Path, rules: Exceptions): Generator<[string, Edit]> {
  yield* valueEdits(value, path, rules);
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) yield* walk(item, [...path, index], rules);
  }
  if (isObject(value)) {
    const key = exceptionPath(path);
    if (
      rules.maps?.includes(key) !== true &&
      rules.openObjects?.includes(key) !== true &&
      !isOpaque(path, rules)
    )
      yield ["unknown", { at: path, extra: true }];
    yield ["duplicate", { at: path, duplicate: Object.keys(value)[0] ?? "extra" }];
    for (const [prop, item] of Object.entries(value)) yield* walk(item, [...path, prop], rules);
  }
}

export function* deriveNegatives(value: Json, rules: Exceptions): Generator<Negative> {
  for (const [operation, edit] of walk(value, [], rules)) {
    yield { name: `${edit.at.join(".") || "<root>"}:${operation}`, text: editJson(value, edit) };
  }
}
