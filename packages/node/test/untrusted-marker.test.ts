import type { DataPlaneVerb } from "@cell/contract";

import { SyncPlanResponseSchema } from "@cell/contract";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import type { DataPlaneVerbHandlers } from "../src/index.js";

import { createNodeService } from "../src/index.js";
import { WorkspaceReuseStore } from "../src/workspace-reuse-store.js";
import { parseWorkspace } from "../src/workspace-state.js";
import { archiveOf, blob, contentFixture } from "./content-fixture.js";
import { encode, exchange, execArgs, lease, line } from "./data-plane-fixtures.js";
import { temporaryDatabase } from "./fixtures.js";
import { configure, lease as grantLease, exchange as serve } from "./node-service-fixture.js";
import { fixture, policy } from "./workspace-gc-fixture.js";

/**
 * Records where an engine table, Object.fromEntries or JSON.parse is given a text that holds one
 * of the markers as a key, an element or a whole text. A place is the nearest file of a package.
 */
function watch(markers: readonly string[]): {
  readonly places: Set<string>;
  [Symbol.dispose](): void;
} {
  const places = new Set<string>();
  const see = (kind: string, text: unknown): void => {
    if (typeof text !== "string" || !markers.some((marker) => text.includes(marker))) return;
    const frames = (new Error().stack ?? "").split("\n");
    const callers = frames.slice(frames.findIndex((frame) => frame.includes("apply")) + 1);
    const [, place = "elsewhere"] =
      /\/packages\/([\w-]+\/(?:src|test)\/[\w./-]+)/.exec(callers.join("\n")) ?? [];
    places.add(`${kind} ${place}`);
  };
  /** Puts a function in front of the owner's, which looks at the arguments and passes them on. */
  const hook = (owner: object, name: string, look: (first: unknown) => unknown): (() => void) => {
    const original = Reflect.get(owner, name) as (...args: unknown[]) => unknown;
    const hooked = new Proxy(original, {
      apply: (target, self, [first, ...rest]: unknown[]): unknown =>
        Reflect.apply(target, self, [look(first), ...rest]),
    });
    Reflect.set(owner, name, hooked);
    return () => Reflect.set(owner, name, original);
  };
  const lookAt =
    (kind: string) =>
    (first: unknown): unknown => {
      see(kind, first);
      return first;
    };
  const restore = [
    hook(Map.prototype, "set", lookAt("Map")),
    hook(Set.prototype, "add", lookAt("Set")),
    hook(JSON, "parse", lookAt("JSON.parse")),
    hook(Object, "fromEntries", (entries) => {
      const pairs = [...(entries as Iterable<readonly unknown[]>)];
      for (const [name] of pairs) see("Object.fromEntries", name);
      return pairs;
    }),
  ];
  return {
    places,
    [Symbol.dispose](): void {
      for (const undo of restore) undo();
    },
  };
}

const marker = `M${randomBytes(12).toString("hex")}`;
const file = blob(marker);
const metadata = { mtime: 0, mode: 0o755 };
const manifest = [
  { type: "directory", path: marker, size: 0, ...metadata },
  {
    type: "file",
    path: `${marker}/${marker}`,
    size: file.size,
    ...metadata,
    sha256: file.sha256,
  },
  { type: "symlink", path: `${marker}-link`, size: 0, ...metadata, link: `${marker}/${marker}` },
];
// The node looks an exec id up among the few it has seen, so it is not marked.
const command = {
  ...execArgs,
  argv: [marker, `--${marker}`],
  cwd: marker,
  env: { CI: marker },
  stdin: Buffer.from(marker).toString("base64"),
};

/** Sends one request of every verb with a marker in each text it may carry. */
async function sendEveryVerb(): Promise<void> {
  const oid = "0".repeat(40 - 25) + marker.slice(1) + "0";
  const requests: readonly (readonly [DataPlaneVerb, unknown, Uint8Array?])[] = [
    ["hello", { [marker]: marker }],
    ["probe", { bun: `1.4.3+${marker}` }],
    ["sync-plan", { manifest }],
    ["sync-plan", { manifest: [{ ...manifest[0], [marker]: marker }] }],
    ["sync-apply", { planId: marker, bytes: 1024 }, new Uint8Array(1024)],
    [
      "prepare",
      {
        lockfileDigest: oid.padEnd(64, "0"),
        bun: "1.4.3",
        gitContext: { head: oid, dirty: false },
      },
    ],
    ["git-in", { head: oid, bytes: 1 }, new Uint8Array(1)],
    ["exec", { ...command, env: { ...command.env, [marker]: marker } }],
    ["run", command],
    ["attach", { ...command, io: { mode: "stdio" } }],
    ["fs", { op: "read", path: marker }],
    ["sync-out", { since: oid }],
  ];
  const reply = { planId: marker, need: [`${marker}/${marker}`], remove: [marker] };
  const handlers: Partial<DataPlaneVerbHandlers> = {
    structured: () => Promise.resolve({ ok: true, reply }),
  };
  const verbs = [...lease.implementedVerbs, "git-in"] as const;
  const record = { ...lease, implementedVerbs: verbs, liveVerbs: verbs };
  for (const [verb, args, body] of requests) {
    const chunks = [encode(line(verb, args)), ...(body === undefined ? [] : [body])];
    const { calls } = await exchange({ command: verb, chunks, handlers, record });
    expect(calls.some((call) => call.startsWith("lookup "))).toBe(true);
  }
}

/** Plans, uploads and runs with a real service, and stores and reads what the plan published. */
async function useService(): Promise<void> {
  using db = temporaryDatabase();
  await using content = await contentFixture();
  const config = configure(db.path);
  const service = await createNodeService({ ...config.deps, contentStore: content.store });
  try {
    const grant = await grantLease(service, config);
    const planned = await serve(service, grant, "sync-plan", { manifest });
    expect(planned.stderr).toBe("");
    const { planId, need } = SyncPlanResponseSchema.parse(JSON.parse(planned.stdout.toString()));
    expect(need).toHaveLength(manifest.length);
    const body = archiveOf(
      { path: marker, type: "directory", ...metadata },
      { path: `${marker}-link`, link: `${marker}/${marker}`, ...metadata },
      { path: `${marker}/${marker}`, text: marker, ...metadata },
    );
    const apply = { planId, bytes: body.length };
    expect((await serve(service, grant, "sync-apply", apply, body)).stderr).toBe("");
    const refused = await serve(service, grant, "exec", {
      ...command,
      execId: "refused",
      env: { [marker]: "" },
    });
    expect(refused.stderr).toContain("Environment not allowed");
    const ran = await serve(service, grant, "exec", command);
    expect(ran.stderr).toContain("@@SANDBOX-RC 7 ");
  } finally {
    await service.close();
  }
  expect(content.store.findMissing("client", "check", [file])).toEqual([]);
}

/** Reads a stored manifest and the stored views, as a restart and an adoption do. */
function readStored(): void {
  const stored = JSON.stringify(manifest);
  expect(parseWorkspace({ ready: 1, generation: 1, manifest: stored }).ready).toBe(true);
  using f = fixture();
  f.acquire("donor");
  using db = new Database(f.path, { strict: true });
  db.run("INSERT INTO workspaces (leaseId, manifest, ready, generation) VALUES (?, ?, 1, 1)", [
    "donor",
    stored,
  ]);
  db.run("INSERT INTO workspace_views (leaseId, views) VALUES (?, ?)", [
    "donor",
    JSON.stringify([marker]),
  ]);
  const reuse = new WorkspaceReuseStore(db, () => f.now, policy);
  expect(reuse.donorManifest("donor")).toEqual(manifest);
  expect(reuse.donorViews("donor")).toEqual([marker]);
}

const markers = [marker, marker.slice(1), file.sha256];

// Kills: hooks that see nothing, or a place that is not the one that made the call.
test("a marker in each kind of place is seen where it stands", () => {
  using watched = watch(markers);
  new Map([[marker, 1]]).set(`${marker}-`, 1);
  new Set([marker]).add(`${marker}-`);
  Object.fromEntries([[marker, 1]]);
  JSON.parse(JSON.stringify([marker]));
  new Map([[1, marker]]).set(2, marker);
  expect([...watched.places].sort()).toEqual(
    ["JSON.parse", "Map", "Object.fromEntries", "Set"].map(
      (kind) => `${kind} node/test/untrusted-marker.test.ts`,
    ),
  );
});

// Kills: text from a client used as a key of an engine table, as a property name or as an argument of JSON.parse.
test("no text of a client reaches an engine table or JSON.parse in this package", async () => {
  using watched = watch(markers);
  await sendEveryVerb();
  await useService();
  readStored();
  // The packages below have the same test for their own places.
  expect([...watched.places].filter((place) => place.includes(" node/src/")).sort()).toEqual([]);
});
