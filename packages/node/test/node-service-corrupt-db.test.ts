import { SQLiteError } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { createNodeService, type NodeService } from "../src/index.js";
import { temporaryDatabase } from "./fixtures.js";
import { configure } from "./node-service-fixture.js";

type OpenOutcome =
  | { readonly kind: "opened"; readonly service: NodeService }
  | { readonly kind: "failed"; readonly error: unknown };

async function openOutcome(deps: Parameters<typeof createNodeService>[0]): Promise<OpenOutcome> {
  try {
    return { kind: "opened", service: await createNodeService(deps) };
  } catch (error: unknown) {
    return { kind: "failed", error };
  }
}

// Kills: replacing an unreadable lease database with an empty store or continuing to backend reconciliation.
test("a corrupt lease database rejects node startup with a typed SQLite error", async () => {
  using db = temporaryDatabase();
  const corrupt = new Uint8Array(4096).fill(1);
  await writeFile(db.path, corrupt);
  const listing = async (): Promise<string[]> => (await readdir(dirname(db.path))).sort();
  const before = await listing();
  const { deps } = configure(db.path);
  let inventories = 0;
  deps.liveLeaseIds = (): ReadonlySet<string> => {
    inventories += 1;
    return new Set();
  };

  const opened = await openOutcome(deps);
  if (opened.kind === "opened") {
    await opened.service.close();
    throw new Error("Expected corrupt lease database to reject startup");
  }
  const failure = opened.error;
  expect(failure).toBeInstanceOf(SQLiteError);
  expect(failure).toMatchObject({ code: "SQLITE_NOTADB" });
  expect(inventories).toBe(0);
  expect(new Uint8Array(await readFile(db.path))).toEqual(corrupt);
  // A failed start must not leave a -wal or -shm sidecar next to the file it rejected.
  expect(await listing()).toEqual(before);
});
