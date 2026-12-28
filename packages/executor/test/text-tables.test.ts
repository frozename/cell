import { expect, test } from "bun:test";

import { tableUses } from "./table-uses.js";

/** Why the texts of each use are trusted, of a fixed list, or limited to a few. */
const reasons: Readonly<Record<string, string>> = {
  "exec/check-cache.ts: private readonly entries = new Map<string, CachedCheck>();":
    "digests that this process computed, whose number is limited",
  "exec/core.ts: return Object.fromEntries(args.env);":
    "names that passed the operator's allowlist",
  'prepare/cache-key.ts: const authModes = new Map<string, "token" | "none">();':
    "registries of the operator's configuration",
  "prepare/cache-key.ts: const fileDigests = new Map<Uint8Array, Uint8Array>();":
    "keys are byte arrays, not texts",
  "prepare/input-slots.ts: private readonly held = new Map<string, number>();":
    "clients that hold one of the node's few slots",
  "prepare/input-slots.ts: private readonly waiting = new Set<Waiter>();":
    "keys are objects, not texts",
  'prepare/lockfile-json.ts: const exponents = new Set<number | undefined>([code("e"), code("E")]);':
    "a fixed list",
  'prepare/lockfile-json.ts: const forbiddenKeys = new Set(["__proto__", "constructor", "prototype"]);':
    "a fixed list",
  "prepare/lockfile-specs.ts: const lockedWorkspaceKeys = new Set([": "a fixed list",
  'prepare/lockfile-specs.ts: const wildcard = new Set(["x", "X", "*"]);': "a fixed list",
  'prepare/lockfile-specs.ts: const workspaceSelector = new Set(["*", "^", "~"]);': "a fixed list",
  "prepare/lockfile.ts: const allowedKeys = new Set([": "a fixed list",
  "prepare/lockfile.ts: const origins = new Set(registryOrigins);":
    "origins of the operator's configuration",
  "prepare/locks.ts: private readonly states = new Map<string, LockState>();":
    "one for each prepare in progress, by its client and a digest computed here",
  'prepare/members.ts: const workspaceKeys = new Set(["packages", "overrides", "resolutions", "catalog", "catalogs"]);':
    "a fixed list",
  "workspace/sync.ts: private readonly ids = new Map<string, number>();":
    "plan identifiers that the node made",
  "workspace/tar-fields.ts: const ignoredPaxKeys = new Set([": "a fixed list",
  "workspace/tar-fields.ts: const paxOverrides: ReadonlyMap<string, number> = new Map([":
    "a fixed list",
};

// Kills: a new built-in table, Object.fromEntries or JSON.parse in the package without a reason why
// its texts are trusted or few, or a reason that is kept after its use has gone.
test("every built-in table and parser of the package has a reason", async () => {
  expect(await tableUses(`${import.meta.dir}/../src`)).toEqual(Object.keys(reasons).sort());
});
