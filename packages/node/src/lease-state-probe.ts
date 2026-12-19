import { Database } from "bun:sqlite";

import { INSERT_LEASE_EVENT } from "./lease-events-sql.js";
import { LEASE_SCHEMA_VERSION, migrate, parseEvent, schemaVersion } from "./lease-schema.js";

const SQL_WHITESPACE = /\s/;
const SQL_SINGLE_CHARACTER_TOKENS = new Set([
  "(",
  ")",
  ",",
  ";",
  ".",
  "=",
  "<",
  ">",
  "+",
  "-",
  "*",
  "/",
  "%",
  "|",
  "&",
  "!",
  "~",
]);

function quotedEnd(sql: string, start: number, quote: string): number {
  let index = start + 1;
  while (index < sql.length) {
    if (sql.charAt(index) !== quote) {
      index += 1;
    } else if (sql.charAt(index + 1) === quote) {
      index += 2;
    } else {
      return index + 1;
    }
  }
  return sql.length;
}

function bracketEnd(sql: string, start: number): number {
  let index = start + 1;
  while (index < sql.length) {
    if (sql.charAt(index) !== "]") {
      index += 1;
    } else if (sql.charAt(index + 1) === "]") {
      index += 2;
    } else {
      return index + 1;
    }
  }
  return sql.length;
}

function commentEnd(sql: string, start: number): number {
  if (sql.startsWith("--", start)) {
    const end = sql.indexOf("\n", start + 2);
    return end === -1 ? sql.length : end + 1;
  }
  const end = sql.indexOf("*/", start + 2);
  return end === -1 ? sql.length : end + 2;
}

function tokenBoundary(sql: string, index: number): boolean {
  const char = sql.charAt(index);
  return (
    SQL_WHITESPACE.test(char) ||
    SQL_SINGLE_CHARACTER_TOKENS.has(char) ||
    char === "'" ||
    char === '"' ||
    char === "`" ||
    char === "["
  );
}

function wordEnd(sql: string, start: number): number {
  let index = start + 1;
  while (index < sql.length && !tokenBoundary(sql, index)) index += 1;
  return index;
}

function tokenEnd(sql: string, start: number): number {
  const char = sql.charAt(start);
  if (char === "'" || char === '"' || char === "`") return quotedEnd(sql, start, char);
  if (char === "[") return bracketEnd(sql, start);
  if (SQL_SINGLE_CHARACTER_TOKENS.has(char)) return start + 1;
  return wordEnd(sql, start);
}

function sqlTokens(sql: string): string[] {
  const tokens: string[] = [];
  let index = 0;
  while (index < sql.length) {
    if (SQL_WHITESPACE.test(sql.charAt(index))) {
      index += 1;
    } else if (sql.startsWith("--", index) || sql.startsWith("/*", index)) {
      index = commentEnd(sql, index);
    } else {
      const end = tokenEnd(sql, index);
      tokens.push(sql.slice(index, end));
      index = end;
    }
  }
  return tokens;
}

function normalizedTokens(tokens: readonly string[]): string {
  return tokens.map((token) => (token.startsWith("'") ? token : token.toLowerCase())).join(" ");
}

function normalizedSql(sql: string): string {
  return normalizedTokens(sqlTokens(sql));
}

type ColumnRow = {
  readonly tableName: string;
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
  readonly dflt_value: string | null;
  readonly pk: number;
};

function columnFingerprint(column: ColumnRow): string {
  return JSON.stringify([
    column.tableName.toLowerCase(),
    column.name.toLowerCase(),
    normalizedSql(column.type),
    column.notnull,
    column.dflt_value === null ? null : normalizedSql(column.dflt_value),
    column.pk,
  ]);
}

function tableColumns(db: Database): Set<string> {
  const columns = db.query<ColumnRow, []>(`
    SELECT tables.name AS tableName, columns.*
    FROM pragma_table_list AS tables
    CROSS JOIN pragma_table_xinfo(tables.name, 'main') AS columns
    WHERE tables.schema = 'main' AND tables.type = 'table'
  `);
  return new Set(columns.all().map(columnFingerprint));
}

type ObjectRow = {
  readonly objectType: string;
  readonly objectName: string;
  readonly tableName: string;
  readonly sql: string | null;
};

type IndexListRow = {
  readonly name: string;
  readonly unique: number;
  readonly partial: number;
};

type IndexColumnRow = {
  readonly seqno: number;
  readonly name: string | null;
  readonly desc: number;
  readonly coll: string;
  readonly key: number;
};

function topLevelWhere(tokens: readonly string[]): number | undefined {
  let depth = 0;
  for (const [index, token] of tokens.entries()) {
    if (token === "(") {
      depth += 1;
    } else if (token === ")") {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && token.toLowerCase() === "where") {
      return index;
    }
  }
  return undefined;
}

function partialPredicate(sql: string | null, partial: number): string | null {
  if (partial === 0) return null;
  if (sql === null) return "";
  const tokens = sqlTokens(sql);
  const where = topLevelWhere(tokens);
  return where === undefined ? "" : normalizedTokens(tokens.slice(where + 1));
}

function indexFingerprint(db: Database, object: ObjectRow): readonly unknown[] {
  const metadata = db
    .query<IndexListRow, [string]>("SELECT * FROM pragma_index_list(?)")
    .all(object.tableName)
    .find(({ name }) => name === object.objectName);
  if (metadata === undefined) return ["missing-index-metadata"];
  const columns = db
    .query<IndexColumnRow, [string]>("SELECT * FROM pragma_index_xinfo(?) ORDER BY seqno")
    .all(object.objectName)
    .filter(({ key }) => key !== 0)
    .map(
      ({ name, desc, coll }) => [name?.toLowerCase() ?? null, desc, coll.toLowerCase()] as const,
    );
  return [metadata.unique, columns, partialPredicate(object.sql, metadata.partial)];
}

function sqlTokenIs(token: string | undefined, keyword: string): boolean {
  return token?.toLowerCase() === keyword;
}

function triggerNameEnd(tokens: readonly string[]): number | undefined {
  if (!sqlTokenIs(tokens[0], "create") || !sqlTokenIs(tokens[1], "trigger")) return undefined;
  let cursor = 2;
  if (
    sqlTokenIs(tokens[cursor], "if") &&
    sqlTokenIs(tokens[cursor + 1], "not") &&
    sqlTokenIs(tokens[cursor + 2], "exists")
  ) {
    cursor += 3;
  }
  return tokens[cursor] === undefined ? undefined : cursor + 1;
}

function triggerTiming(
  tokens: readonly string[],
  cursor: number,
): { readonly timing: string; readonly cursor: number } | undefined {
  const timing = tokens[cursor]?.toLowerCase();
  if (timing === "before" || timing === "after") return { timing, cursor: cursor + 1 };
  if (timing === "instead" && sqlTokenIs(tokens[cursor + 1], "of")) {
    return { timing: "instead of", cursor: cursor + 2 };
  }
  return undefined;
}

function triggerEvent(
  tokens: readonly string[],
  cursor: number,
): { readonly event: string; readonly cursor: number } | undefined {
  const event = tokens[cursor]?.toLowerCase();
  if (event === "insert" || event === "delete") return { event, cursor: cursor + 1 };
  if (event !== "update") return undefined;
  let end = cursor + 1;
  if (sqlTokenIs(tokens[end], "of")) {
    while (end < tokens.length && !sqlTokenIs(tokens[end], "on")) end += 1;
  }
  if (!sqlTokenIs(tokens[end], "on")) return undefined;
  return { event: normalizedTokens(tokens.slice(cursor, end)), cursor: end };
}

function triggerBegin(tokens: readonly string[], start: number): number | undefined {
  let depth = 0;
  for (const [offset, token] of tokens.slice(start).entries()) {
    if (token === "(") {
      depth += 1;
    } else if (token === ")") {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && sqlTokenIs(token, "begin")) {
      return start + offset;
    }
  }
  return undefined;
}

function triggerTail(
  tokens: readonly string[],
  start: number,
): { readonly condition: string; readonly body: string } | undefined {
  let cursor = start;
  if (normalizedTokens(tokens.slice(cursor, cursor + 3)) === "for each row") cursor += 3;
  let condition = "";
  if (sqlTokenIs(tokens[cursor], "when")) {
    const begin = triggerBegin(tokens, cursor + 1);
    if (begin === undefined) return undefined;
    condition = normalizedTokens(tokens.slice(cursor + 1, begin));
    cursor = begin;
  }
  if (!sqlTokenIs(tokens[cursor], "begin")) return undefined;
  const body = tokens.slice(cursor + 1);
  const end = sqlTokenIs(body.at(-1), "end") ? body.length - 1 : body.length;
  return { condition, body: normalizedTokens(body.slice(0, end)) };
}

function triggerDetails(sql: string | null):
  | {
      readonly timing: string;
      readonly event: string;
      readonly condition: string;
      readonly body: string;
    }
  | undefined {
  if (sql === null) return undefined;
  const tokens = sqlTokens(sql);
  const nameEnd = triggerNameEnd(tokens);
  if (nameEnd === undefined) return undefined;
  const timing = triggerTiming(tokens, nameEnd);
  if (timing === undefined) return undefined;
  const event = triggerEvent(tokens, timing.cursor);
  if (event === undefined || tokens[event.cursor + 1] === undefined) return undefined;
  const tail = triggerTail(tokens, event.cursor + 2);
  if (tail === undefined) return undefined;
  return { timing: timing.timing, event: event.event, ...tail };
}

function triggerFingerprint(object: ObjectRow): readonly unknown[] {
  const details = triggerDetails(object.sql);
  if (details === undefined) return ["malformed-trigger"];
  return [
    details.timing,
    details.event,
    object.tableName.toLowerCase(),
    details.condition,
    details.body,
  ];
}

function objectFingerprint(db: Database, object: ObjectRow): string {
  const identity = [
    object.objectType,
    object.objectName.toLowerCase(),
    object.tableName.toLowerCase(),
  ];
  if (object.objectType === "index") {
    return JSON.stringify([...identity, indexFingerprint(db, object)]);
  }
  if (object.objectType === "trigger") {
    return JSON.stringify([...identity, triggerFingerprint(object)]);
  }
  return JSON.stringify([...identity, normalizedSql(object.sql ?? "")]);
}

function schemaObjectRows(db: Database): ObjectRow[] {
  return db
    .query<ObjectRow, []>(
      `
      SELECT type AS objectType, name AS objectName, tbl_name AS tableName, sql
      FROM sqlite_master
      WHERE type IN ('table', 'index', 'trigger')
        AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
    `,
    )
    .all();
}

function fingerprintedObjects(db: Database, rows: readonly ObjectRow[]): Set<string> {
  return new Set(rows.map((object) => objectFingerprint(db, object)));
}

type ExpectedSchema = {
  readonly columns: ReadonlySet<string>;
  readonly objects: ReadonlySet<string>;
  readonly tables: ReadonlySet<string>;
};

let requiredSchema: ExpectedSchema | undefined;

function expectedSchema(): ExpectedSchema {
  // Let SQLite apply renames and rebuilds rather than duplicating the final schema.
  using reference = new Database(":memory:", { strict: true });
  reference.run("PRAGMA foreign_keys = ON");
  migrate(reference);
  const objects = schemaObjectRows(reference);
  return {
    columns: tableColumns(reference),
    objects: fingerprintedObjects(reference, objects),
    tables: new Set(
      objects
        .filter(({ objectType }) => objectType === "table")
        .map(({ objectName }) => objectName.toLowerCase()),
    ),
  };
}

function hasUnexpectedTrigger(
  db: Database,
  rows: readonly ObjectRow[],
  expected: ExpectedSchema,
): boolean {
  return rows.some(
    (object) =>
      object.objectType === "trigger" &&
      expected.tables.has(object.tableName.toLowerCase()) &&
      !expected.objects.has(objectFingerprint(db, object)),
  );
}

export function hasLeaseSchema(db: Database): boolean {
  if (schemaVersion(db) !== LEASE_SCHEMA_VERSION) return false;
  requiredSchema ??= expectedSchema();
  const actualColumns = tableColumns(db);
  for (const column of requiredSchema.columns) {
    if (!actualColumns.has(column)) return false;
  }
  const rows = schemaObjectRows(db);
  const actualObjects = fingerprintedObjects(db, rows);
  for (const object of requiredSchema.objects) {
    if (!actualObjects.has(object)) return false;
  }
  return !hasUnexpectedTrigger(db, rows, requiredSchema);
}

function rollbackProbe(db: Database): void {
  if (!db.inTransaction) return;
  try {
    db.run("ROLLBACK");
  } catch (error) {
    db.close();
    throw error;
  }
}

const DEFAULT_WRITE_PROBE_TTL_MS = 1_000;

type SchemaKey = {
  readonly schema: number;
  readonly user: number;
};
type SchemaCacheEntry = {
  readonly key: SchemaKey;
  readonly matches: boolean;
};
type WriteCacheEntry = {
  readonly key: SchemaKey;
  readonly writable: boolean;
  readonly expiresAt: number;
};
export type LeaseStateProbeOptions = {
  readonly writeTtlMs?: number;
  readonly now?: () => number;
};

function sqliteSchemaVersion(db: Database): number {
  const row: { readonly schema_version: unknown } | null | undefined = db
    .query<{ schema_version: unknown }, []>("PRAGMA schema_version")
    .get();
  const version: unknown = row?.schema_version;
  if (typeof version !== "number" || !Number.isSafeInteger(version)) {
    throw new Error("Invalid SQLite schema version");
  }
  return version;
}

function schemaKey(db: Database): SchemaKey {
  return { schema: sqliteSchemaVersion(db), user: schemaVersion(db) };
}

function sameSchemaKey(left: SchemaKey, right: SchemaKey): boolean {
  return left.schema === right.schema && left.user === right.user;
}

function probeJournalWrite(db: Database): void {
  db.run("BEGIN IMMEDIATE");
  try {
    // Exercise the journal write without publishing an event or advancing its sequence.
    const row = db.query(INSERT_LEASE_EVENT).get(null, "health", "refuse", "Draining", 0, null);
    const event = parseEvent(row);
    if (
      event.kind !== "refuse" ||
      event.client !== "health" ||
      event.reason !== "Draining" ||
      event.atS !== 0
    ) {
      throw new Error("Unexpected lease write probe row");
    }
  } finally {
    rollbackProbe(db);
  }
}

/**
 * Readiness probe for one lease store connection. The comparatively expensive schema fingerprint
 * is cached by SQLite's schema and user versions; the write check is cached for a short TTL because
 * it must take the writer lock even though its journal insert is always rolled back.
 */
export function createLeaseStateProbe({
  writeTtlMs = DEFAULT_WRITE_PROBE_TTL_MS,
  now = (): number => performance.now(),
}: LeaseStateProbeOptions = {}): (db: Database) => boolean {
  const schemaCache = new WeakMap<Database, SchemaCacheEntry>();
  const writeCache = new WeakMap<Database, WriteCacheEntry>();
  function schemaState(db: Database): SchemaCacheEntry {
    const key = schemaKey(db);
    const cached = schemaCache.get(db);
    if (cached !== undefined && sameSchemaKey(cached.key, key)) return cached;
    const entry = { key, matches: hasLeaseSchema(db) };
    schemaCache.set(db, entry);
    return entry;
  }
  function writeMatches(db: Database, key: SchemaKey): boolean {
    const at = now();
    const cached = writeCache.get(db);
    if (cached !== undefined && at < cached.expiresAt && sameSchemaKey(cached.key, key)) {
      return cached.writable;
    }
    try {
      probeJournalWrite(db);
      writeCache.set(db, { key, writable: true, expiresAt: at + writeTtlMs });
      return true;
    } catch (error) {
      writeCache.set(db, { key, writable: false, expiresAt: at + writeTtlMs });
      throw error;
    }
  }
  return (db): boolean => {
    const schema = schemaState(db);
    return schema.matches && writeMatches(db, schema.key);
  };
}

const defaultLeaseStateProbe = createLeaseStateProbe();

export function probeLeaseState(db: Database): boolean {
  return defaultLeaseStateProbe(db);
}
