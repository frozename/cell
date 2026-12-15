// Captures a committed SQL dump of a lease database built by a pinned checkout's
// own LeaseStore, so upgrade tests can replay a real older schema. The pinned
// code is loaded by a generated runner because dynamic import() is banned in
// linted sources; the runner is written to a temp directory and never committed.
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execPath } from "node:process";

type PoolLimits = { slots: number; memGiB: number; cpuQuotaPct: number };

type GrantLimits = {
  memGiB: number;
  cpuPct: number;
  pids: number;
  timeoutS: number;
  outputMaxBytes: number;
};

type FixtureAcquire = {
  id: string;
  client: string;
  kind: string;
  class: string;
  pool: string;
  slot: string;
  memGiB: number;
  cpuPct: number;
  ttlS: number;
  maxTtlS: number;
  idleTtlS: number | null;
  tag: string;
  workspaceKey: string;
  limits: GrantLimits;
  admission?: { flavour: string; effectivePriority: number; preemptible: boolean };
};

export interface FixtureLeaseStore {
  acquire(input: FixtureAcquire, limits: PoolLimits): { granted: boolean };
  recordRefusal(client: string, reason: string): unknown;
  release(id: string, client: string): { changed: boolean };
  markCleaned(id: string): { changed: boolean };
  expireDue(): unknown;
  close(): void;
  bindExecVerbs?(id: string, verbs: readonly string[]): void;
}

export type FixtureLeaseStoreConstructor = new (
  path: string,
  clock: () => number,
) => FixtureLeaseStore;

type SchemaRow = { sql: string };
type TableRow = { name: string };
type SequenceRow = { name: string; seq: number };
type ColumnRow = { name: string };

function requireGranted(result: { granted: boolean }): void {
  if (!result.granted) {
    throw new Error("fixture lease acquisition was refused");
  }
}

function requireChanged(result: { changed: boolean }, action: string): void {
  if (!result.changed) {
    throw new Error(`fixture ${action} changed nothing`);
  }
}

function populateFixture(LeaseStore: FixtureLeaseStoreConstructor, path: string): void {
  let now = 100;
  const store = new LeaseStore(path, () => now);
  try {
    const limits: PoolLimits = { slots: 4, memGiB: 30, cpuQuotaPct: 500 };
    const grant = {
      client: "c",
      kind: "check",
      class: "standard",
      pool: "p",
      memGiB: 3,
      cpuPct: 100,
      maxTtlS: 900,
      tag: "fixture grant",
      workspaceKey: "a".repeat(64),
      limits: {
        memGiB: 3,
        cpuPct: 100,
        pids: 10,
        timeoutS: 60,
        outputMaxBytes: 1024,
      } satisfies GrantLimits,
    };
    requireGranted(
      store.acquire(
        {
          ...grant,
          id: "a",
          slot: "s1",
          ttlS: 500,
          idleTtlS: 300,
          admission: { flavour: "darwin-native", effectivePriority: 1, preemptible: false },
        },
        limits,
      ),
    );
    requireGranted(
      store.acquire(
        { ...grant, id: "b", client: "d", slot: "s2", ttlS: 500, idleTtlS: null },
        limits,
      ),
    );
    requireGranted(
      store.acquire({ ...grant, id: "c", slot: "s3", ttlS: 10, idleTtlS: null }, limits),
    );
    store.bindExecVerbs?.("a", ["hello", "version"]);
    store.recordRefusal("c", "Draining");
    requireChanged(store.release("b", "d"), "release");
    now = 200;
    store.expireDue();
    requireChanged(store.markCleaned("b"), "cleanup of the released lease");
    requireChanged(store.markCleaned("c"), "cleanup of the expired lease");
  } finally {
    store.close();
  }
}

function sqlLiteral(value: unknown): string {
  if (value === null) {
    return "NULL";
  }
  if (typeof value === "string") {
    return `'${value.split("'").join("''")}'`;
  }
  if (typeof value === "number") {
    return Number.isInteger(value) ? String(value) : JSON.stringify(value);
  }
  if (typeof value === "bigint") {
    return String(value);
  }
  throw new Error("unsupported fixture value type");
}

function insertStatements(db: Database, table: string): string[] {
  const columns = db
    .query<ColumnRow, [string]>("SELECT name FROM pragma_table_info(?) ORDER BY cid")
    .all(table)
    .map((row) => row.name);
  const names = columns.map((name) => `"${name}"`).join(", ");
  const rows = db
    .query<Record<string, unknown>, []>(`SELECT * FROM "${table}" ORDER BY rowid`)
    .all();
  return rows.map(
    (row) =>
      `INSERT INTO "${table}" (${names}) VALUES (${columns
        .map((name) => sqlLiteral(row[name]))
        .join(", ")});`,
  );
}

// Event cursors are random in a live database; rewriting them to a fixed
// function of the row id keeps the dump byte-stable without changing shape.
function dumpFixture(path: string): string {
  const db = new Database(path);
  try {
    db.run("UPDATE events SET cursor = 'e_' || printf('%032x', id)");
    const statements: string[] = [];
    const schema = db
      .query<SchemaRow, []>(
        "SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid",
      )
      .all();
    for (const row of schema) {
      statements.push(`${row.sql};`);
    }
    const tables = db
      .query<TableRow, []>(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid",
      )
      .all();
    for (const table of tables) {
      statements.push(...insertStatements(db, table.name));
    }
    statements.push("DELETE FROM sqlite_sequence;");
    const sequence = db
      .query<SequenceRow, []>("SELECT name, seq FROM sqlite_sequence ORDER BY name, seq")
      .all();
    for (const row of sequence) {
      statements.push(
        `INSERT INTO sqlite_sequence (name, seq) VALUES (${sqlLiteral(row.name)}, ${String(row.seq)});`,
      );
    }
    const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get();
    if (version === null) {
      throw new Error("fixture database has no schema version");
    }
    statements.push(`PRAGMA user_version = ${String(version.user_version)};`);
    return `${statements.join("\n")}\n`;
  } finally {
    db.close();
  }
}

export function captureFixture(LeaseStore: FixtureLeaseStoreConstructor, outPath: string): void {
  const dir = mkdtempSync(join(tmpdir(), "cell-lease-capture-"));
  try {
    const path = join(dir, "leases.sqlite");
    populateFixture(LeaseStore, path);
    writeFileSync(outPath, dumpFixture(path));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runnerSource(): string {
  return `import { join } from "node:path";
import { pathToFileURL } from "node:url";

const source = process.argv[2];
const out = process.argv[3];
const store = await import(pathToFileURL(join(source, "packages/node/src/lease-store.ts")).href);
const capture = await import(${JSON.stringify(import.meta.url)});
capture.captureFixture(store.LeaseStore, out);
`;
}

function parseArgs(argv: readonly string[]): { source: string; out: string } {
  const sourceIndex = argv.indexOf("--source");
  const outIndex = argv.indexOf("--out");
  const source = sourceIndex === -1 ? undefined : argv[sourceIndex + 1];
  const out = outIndex === -1 ? undefined : argv[outIndex + 1];
  if (
    source === undefined ||
    out === undefined ||
    source.startsWith("--") ||
    out.startsWith("--")
  ) {
    throw new Error("usage: capture.ts --source <dir> --out <file.sql>");
  }
  return { source, out };
}

async function main(): Promise<void> {
  const args = parseArgs(Bun.argv.slice(2));
  const source = resolve(args.source);
  const out = resolve(args.out);
  const dir = mkdtempSync(join(tmpdir(), "cell-lease-capture-run-"));
  try {
    const runner = join(dir, "capture-runner.ts");
    writeFileSync(runner, runnerSource());
    const child = Bun.spawn([execPath, runner, source, out], {
      cwd: dir,
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    });
    const code = await child.exited;
    if (code !== 0) {
      throw new Error(`fixture capture exited with code ${String(code)}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await main();
}
