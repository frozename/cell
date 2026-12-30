// A JSON Schema checker for the keywords tools.json uses, so a test can show what a client that
// validates only against tools.json would let through. It throws on any other keyword rather than
// ignore it: an ignored keyword would make it accept more than a real validator does.

type Schema = Readonly<Record<string, unknown>>;
type Check = (schema: Schema, value: unknown) => boolean;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asSchema(value: unknown): Schema {
  if (!isRecord(value)) throw new Error("Expected a schema object");
  return value;
}

function numberAt(schema: Schema, key: string): number {
  const value = schema[key];
  if (typeof value !== "number") throw new Error(`Expected a number for ${key}`);
  return value;
}

function schemasAt(schema: Schema, key: string): Schema[] {
  const value = schema[key];
  if (!Array.isArray(value)) throw new Error(`Expected a list for ${key}`);
  return value.map(asSchema);
}

function typeMatches(type: unknown, value: unknown): boolean {
  switch (type) {
    case "array":
      return Array.isArray(value);
    case "boolean":
      return typeof value === "boolean";
    case "integer":
      return Number.isInteger(value);
    case "null":
      return value === null;
    case "number":
      return typeof value === "number";
    case "object":
      return isRecord(value);
    case "string":
      return typeof value === "string";
    default:
      throw new Error("Unexpected type keyword");
  }
}

function checkProperties(schema: Schema, value: unknown): boolean {
  if (!isRecord(value)) return true;
  const properties = asSchema(schema["properties"]);
  return Object.entries(properties).every(
    ([name, property]) => !(name in value) || accepts(asSchema(property), value[name]),
  );
}

function checkAdditional(schema: Schema, value: unknown): boolean {
  if (!isRecord(value)) return true;
  const additional = schema["additionalProperties"];
  const known = isRecord(schema["properties"]) ? Object.keys(schema["properties"]) : [];
  const extra = Object.keys(value).filter((name) => !known.includes(name));
  if (additional === false) return extra.length === 0;
  return extra.every((name) => accepts(asSchema(additional), value[name]));
}

function checkRequired(schema: Schema, value: unknown): boolean {
  const required = schema["required"];
  if (!Array.isArray(required)) throw new Error("Expected a list for required");
  return !isRecord(value) || required.every((name) => typeof name === "string" && name in value);
}

function checkLength(value: unknown, test: (length: number) => boolean): boolean {
  return typeof value !== "string" || test(Array.from(value).length);
}

// The patterns tools.json uses, as literals. A new pattern fails here until it is listed, rather
// than being compiled from data.
const PATTERNS: ReadonlyMap<string, RegExp> = new Map([
  ["^[A-Za-z0-9_-]{1,128}$", /^[A-Za-z0-9_-]{1,128}$/u],
  ["^[A-Za-z_][A-Za-z0-9_]*$", /^[A-Za-z_][A-Za-z0-9_]*$/u],
]);

function checkPattern(schema: Schema, value: unknown): boolean {
  const pattern = PATTERNS.get(String(schema["pattern"]));
  if (pattern === undefined) throw new Error("Unlisted pattern");
  return typeof value !== "string" || pattern.test(value);
}

function checkCount(value: unknown, test: (count: number) => boolean): boolean {
  return !Array.isArray(value) || test(value.length);
}

function checkNumber(value: unknown, test: (number: number) => boolean): boolean {
  return typeof value !== "number" || test(value);
}

const CHECKS: Readonly<Record<string, Check>> = {
  $schema: () => true,
  additionalProperties: checkAdditional,
  anyOf: (schema, value) => schemasAt(schema, "anyOf").some((branch) => accepts(branch, value)),
  const: (schema, value) => schema["const"] === value,
  enum: (schema, value) => Array.isArray(schema["enum"]) && schema["enum"].includes(value),
  exclusiveMinimum: (schema, value) =>
    checkNumber(value, (number) => number > numberAt(schema, "exclusiveMinimum")),
  items: (schema, value) =>
    !Array.isArray(value) || value.every((item) => accepts(asSchema(schema["items"]), item)),
  maximum: (schema, value) => checkNumber(value, (number) => number <= numberAt(schema, "maximum")),
  maxItems: (schema, value) => checkCount(value, (count) => count <= numberAt(schema, "maxItems")),
  maxLength: (schema, value) =>
    checkLength(value, (length) => length <= numberAt(schema, "maxLength")),
  maxProperties: (schema, value) =>
    !isRecord(value) || Object.keys(value).length <= numberAt(schema, "maxProperties"),
  minimum: (schema, value) => checkNumber(value, (number) => number >= numberAt(schema, "minimum")),
  minItems: (schema, value) => checkCount(value, (count) => count >= numberAt(schema, "minItems")),
  minLength: (schema, value) =>
    checkLength(value, (length) => length >= numberAt(schema, "minLength")),
  oneOf: (schema, value) =>
    schemasAt(schema, "oneOf").filter((branch) => accepts(branch, value)).length === 1,
  pattern: checkPattern,
  properties: checkProperties,
  propertyNames: (schema, value) =>
    !isRecord(value) ||
    Object.keys(value).every((name) => accepts(asSchema(schema["propertyNames"]), name)),
  required: checkRequired,
  type: (schema, value) => typeMatches(schema["type"], value),
};

/** Whether `value` satisfies `schema`, by the JSON Schema 2020-12 meaning of each keyword. */
export function accepts(schema: Schema, value: unknown): boolean {
  return Object.keys(schema).every((keyword) => {
    const check = CHECKS[keyword];
    if (check === undefined) throw new Error(`Unsupported keyword ${keyword}`);
    return check(schema, value);
  });
}
