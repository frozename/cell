import { Database } from "bun:sqlite";
import { spyOn } from "bun:test";
import { join } from "node:path";

/** The index work one store operation did, counted instead of timed. */
export interface SqlWork {
  /** Every distinct statement the operation prepared or ran, transaction control aside. */
  readonly statements: string[];
  /**
   * The rows the operation's queries handed back to the store. Not the rows SQLite visited to
   * find them: a statement that visits many rows and returns few shows only in its query plan,
   * which is what `unboundedSteps` reads.
   */
  readonly rows: number;
}

const CONTROL = /^(?:BEGIN|COMMIT|ROLLBACK|PRAGMA)\b/u;

interface Prepared {
  all: (...parameters: never[]) => unknown[];
  get: (...parameters: never[]) => unknown;
}

// The part of the database every store query goes through, typed so that the original can be
// called from its replacement.
const preparing: { query: (this: Database, sql: string) => Prepared } = Database.prototype;

/**
 * Run a store operation and count its index work. The counts depend on the statements the store
 * runs and the rows they return, never on how fast the host is.
 */
export async function sqlWork<T>(
  operation: () => Promise<T>,
): Promise<{ result: T; work: SqlWork }> {
  const statements = new Set<string>();
  let rows = 0;
  let counting = true;
  const counted = new WeakSet<Prepared>();
  const prepare = preparing.query;
  const run = spyOn(Database.prototype, "run");
  const query = spyOn(preparing, "query").mockImplementation(function (
    this: Database,
    sql: string,
  ): Prepared {
    const statement = prepare.call(this, sql);
    statements.add(sql);
    // The database caches a statement by its text, so each one is wrapped once.
    if (counted.has(statement)) return statement;
    counted.add(statement);
    const all = statement.all.bind(statement);
    const get = statement.get.bind(statement);
    statement.all = (...parameters): unknown[] => {
      const found = all(...parameters);
      if (counting) rows += found.length;
      return found;
    };
    statement.get = (...parameters): unknown => {
      const found = get(...parameters);
      if (counting && found !== null) rows += 1;
      return found;
    };
    return statement;
  });
  try {
    const result = await operation();
    for (const [sql] of run.mock.calls) statements.add(sql);
    return {
      result,
      work: { statements: [...statements].filter((sql) => !CONTROL.test(sql)), rows },
    };
  } finally {
    counting = false;
    run.mockRestore();
    query.mockRestore();
  }
}

/** The query plan steps SQLite chooses for the statements, against the store's own index. */
export function planSteps(root: string, statements: readonly string[]): string[] {
  using db = new Database(join(root, "content.sqlite"), { readonly: true });
  return statements.flatMap((sql) =>
    db
      .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`)
      .all()
      .map(({ detail }) => detail),
  );
}

/**
 * The steps whose cost grows with the index: a scan of a table, or a search that fixes only the
 * namespace, which reads every row a client has there.
 */
export function unboundedSteps(steps: readonly string[]): string[] {
  return steps.filter((step) => step.startsWith("SCAN ") || step.endsWith("(namespace=?)"));
}
