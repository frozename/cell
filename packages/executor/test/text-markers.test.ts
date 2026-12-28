import type { ManifestEntry, SandboxKind } from "@cell/contract";
import type {
  BackendProbe,
  ContentPin,
  DependencyInputs,
  GitImportEntry,
  GitImportOutcome,
  InspectedEntry,
  IsolationUnit,
  LeaseState,
  WorkspaceContentStore,
  WorkspacePublisher,
} from "@cell/executor";

import { KeyedSet } from "@cell/contract/untrusted";
import {
  deriveInputTreeDigest,
  LeaseRuntime,
  parseMemberPatterns,
  revalidateWorkspaceTree,
  runPrepare,
  TarArchiveReader,
  WorkPacer,
} from "@cell/executor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { bytes, digest, integrity, origin } from "./prepare/fixture.js";
import { gitPatch } from "./prepare/patch-fixture.js";
import { scenario } from "./prepare/run-fakes.js";
import { controls, placesGiven } from "./text-places.js";
import { archive, blockBytes, extended, header, paxRecord } from "./workspace/tar-fixture.js";

const marker = `m${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const stored = bytes(`stored ${marker}`);
const sent = bytes(`sent ${marker}`);
const markers = [marker, sha256(stored), sha256(sent)];
const pacer = new WorkPacer(() => undefined);

const metadata = { size: 0 as const, mtime: 0, mode: 0o644 };
const file = (path: string, data: Uint8Array): ManifestEntry => {
  return { ...metadata, path, type: "file", size: data.length, sha256: sha256(data) };
};
const link = `../${marker}/${marker}-d/${marker}-none`;
const manifest: ManifestEntry[] = [
  { ...metadata, path: marker, type: "directory" },
  { ...metadata, path: `${marker}/${marker}-d`, type: "directory" },
  { ...metadata, path: `${marker}/${marker}-l`, type: "symlink", mode: 0, link },
  file(`${marker}/${marker}-sent`, sent),
  file(`${marker}/${marker}-stored`, stored),
];

function rowOf(entry: ManifestEntry): InspectedEntry {
  const { path, mode } = entry;
  if (entry.type === "symlink") return { path, type: entry.type, mtimeNs: 0n, link: entry.link };
  if (entry.type === "directory") return { path, type: entry.type, mtimeNs: 0n, mode };
  return { path, type: entry.type, mtimeNs: 0n, mode, size: entry.size, sha256: entry.sha256 };
}

/** The needed entries as an archive, each with its path and one more marked name in its records. */
function archiveOf(need: readonly string[]): Uint8Array {
  const members = need.flatMap((path) => {
    const entry = manifest.find((planned) => planned.path === path);
    if (entry === undefined) throw new Error("not planned");
    const records = [paxRecord("path", path), paxRecord(`SCHILY.xattr.${marker}`, marker)];
    if (entry.type === "symlink")
      return [extended("x", ...records, paxRecord("linkpath", entry.link)), header("link", "2")];
    if (entry.type === "directory") return [extended("x", ...records), header("directory", "5")];
    const padding = new Uint8Array(blockBytes - sent.length);
    return [extended("x", ...records), header("file", "0", sent.length), sent, padding];
  });
  return archive(extended("g", paxRecord("comment", marker)), ...members);
}

// The stand-ins below use no built-in table for a marked text, so every place found is a product one.
const store: WorkspaceContentStore = {
  pin: (blobs): ContentPin => ({
    held: new KeyedSet(blobs.map((blob) => blob.sha256).filter((held) => held === sha256(stored))),
    read: () => Promise.resolve(stored),
    source: () => "/store/blob",
    release: (): void => undefined,
  }),
  ingest: () => Promise.resolve({ release: () => Promise.resolve() }),
  retain: () => Promise.resolve(),
  busy: () => () => undefined,
};

async function started(kind: SandboxKind, tree: readonly GitImportEntry[]): Promise<LeaseRuntime> {
  const rows: InspectedEntry[] = [
    ...manifest.slice(0, 3).map(rowOf),
    { path: `${marker}/${marker}-old`, type: "directory", mtimeNs: 0n, mode: 0o755 },
    { path: `${marker}/${marker}-odd`, type: "other" },
  ];
  const unit: IsolationUnit = {
    spawn: (): Promise<never> => Promise.reject(new Error("not used here")),
    kill: (): Promise<void> => Promise.resolve(),
    cleanup: (): Promise<void> => Promise.resolve(),
    workspaceApplier: {
      inspect: (): Promise<readonly InspectedEntry[]> => Promise.resolve(rows),
      removeEntries: (): Promise<void> => Promise.resolve(),
      installEntries: (): Promise<void> => Promise.resolve(),
    },
    gitImport: (head): Promise<GitImportOutcome> =>
      Promise.resolve({ ok: true, head, entries: tree }),
  };
  let plans = 0;
  const runtime = new LeaseRuntime({
    backend: {
      flavour: "linux-container",
      probe: (): Promise<BackendProbe> => Promise.resolve({ available: true, detail: "ready" }),
      createLease: (): Promise<IsolationUnit> => Promise.resolve(unit),
    },
    leaseId: "lease",
    kind,
    limits: { memGiB: 1, cpuPct: 100, pids: 16, timeoutS: 10, outputMaxBytes: 100 },
    workspaceRoot: "/workspace",
    workspace: { origin: "restored", manifest: [], ready: false },
    now: (): number => 0,
    leaseState: (): LeaseState => ({ state: "active", expiresAt: 10_000 }),
    nextId: (): string => `plan-${String(++plans)}`,
    publish: (): ReturnType<WorkspacePublisher> => Promise.resolve({ commit: () => true }),
    allowedEnv: new Set(),
    isCredentialValue: (): boolean => false,
    content: store,
  });
  expect(await runtime.start()).toMatchObject({ ok: true });
  return runtime;
}

async function synchronize(): Promise<unknown> {
  const runtime = await started("check", []);
  await runtime.syncPlan(manifest);
  // The second plan compares the files the inspection was asked for.
  const plan = await runtime.syncPlan(manifest);
  if (!plan.ok) return plan;
  const { planId, need } = plan.reply;
  expect(need).toEqual([`${marker}/${marker}-sent`]);
  const body = archiveOf(need);
  const reader = TarArchiveReader.takingOwnershipOf(body);
  return await runtime.syncApplyOwnedArchive({ planId, bytes: body.length, archive: reader });
}

/** An archive of every type of entry, for a workspace that holds none of them. */
async function readArchive(): Promise<unknown> {
  const paths = manifest.map(({ path }) => path).filter((path) => !path.endsWith("-stored"));
  const body = archiveOf(paths);
  const { entries } = await TarArchiveReader.takingOwnershipOf(body).read();
  expect(entries.map(({ path }) => path)).toEqual(paths);
  return { ok: true };
}

async function importTree(): Promise<unknown> {
  const tree: GitImportEntry[] = [
    { path: marker, type: "directory" },
    { path: `${marker}/${marker}-f`, type: "file", mode: 0o644, data: sent },
    { path: `${marker}/${marker}-l`, type: "symlink", link },
  ];
  const runtime = await started("terminal", tree);
  return await runtime.gitIn({ head: "a".repeat(40), body: new Uint8Array(64) });
}

async function readTree(): Promise<unknown> {
  const rows = manifest.map(rowOf);
  expect(await deriveInputTreeDigest(rows, pacer)).toMatch(/^[\da-f]{64}$/u);
  const views = [`${marker}-view`];
  const { verdict } = await revalidateWorkspaceTree(rows, manifest, views, () => false, pacer);
  return { ok: verdict === "clean" };
}

function dependencies(): DependencyInputs & { readonly digest: string } {
  const [gear, lib, peer] = [`${marker}-gear`, `${marker}-lib`, `${marker}-peer`];
  const version = `1.2.3-${marker}`;
  const member = `packages/${lib}`;
  const policy = {
    catalog: { [gear]: `^${version}` },
    catalogs: { [marker]: { [gear]: version } },
    patchedDependencies: { [`${gear}@${version}`]: `patches/${gear}.patch` },
  };
  const shared = { name: marker, dependencies: { [gear]: `^${version}`, [lib]: "workspace:*" } };
  const extra = {
    dependencies: { [peer]: version },
    peerDependencies: { [peer]: `npm:${peer}@${version}` },
    optionalPeers: [peer],
  };
  const lock = {
    lockfileVersion: 1,
    configVersion: 1,
    workspaces: {
      "": { ...shared, peerDependencies: { [peer]: "*" }, optionalPeers: [peer] },
      [member]: { name: lib },
    },
    packages: {
      [gear]: [
        `${gear}@${version}`,
        `${origin}/${gear}/-/${gear}-${version}.tgz`,
        extra,
        integrity,
      ],
      [lib]: [`${lib}@workspace:${member}`],
    },
    ...policy,
    overrides: { [gear]: version },
    trustedDependencies: [gear],
  };
  const root = {
    ...shared,
    peerDependenciesMeta: { [peer]: { optional: true } },
    workspaces: ["packages/*", member],
    ...policy,
    overrides: { [`**/${gear}`]: version },
  };
  const lockfile = { name: "bun.lock", bytes: bytes(JSON.stringify(lock)) } as const;
  return {
    lockfile,
    rootManifest: bytes(JSON.stringify(root)),
    members: [{ path: member, manifest: bytes(JSON.stringify({ name: lib })) }],
    patches: [{ path: `patches/${gear}.patch`, bytes: bytes(gitPatch) }],
    digest: digest(lockfile.bytes),
  };
}

async function prepareTwice(): Promise<unknown> {
  const { ctx, preparer } = scenario();
  const inputs = dependencies();
  preparer.dependencyInputs = inputs;
  const run = { ...ctx, lockfileDigest: inputs.digest };
  expect(parseMemberPatterns({ packages: [`${marker}/*`] })).toEqual([`${marker}/*`]);
  expect(await runPrepare(run)).toMatchObject({ ok: true, reply: { hit: false } });
  // The second one compares the members of the mounted view.
  return await runPrepare(run);
}

const requests: readonly [string, () => Promise<unknown>][] = [
  ["a workspace that is planned and applied", synchronize],
  ["an archive", readArchive],
  ["an imported tree", importTree],
  ["a retained tree", readTree],
  ["dependency inputs", prepareTwice],
];

// Kills: a path, a component, a digest, an extended header's key or a name of a lockfile or
// manifest used as a key of a built-in table or object, or parsed as JSON on its own.
test.each(requests)("no built-in table is given a text of %s", async (_label, request) => {
  let result: unknown;
  const places = await placesGiven(markers, async () => {
    result = await request();
  });
  expect(result).toMatchObject({ ok: true });
  expect(places).toEqual([]);
});

// Kills: a watch that misses one of the functions, so that the test above passes by accident.
test.each(controls)("a text given to %s is seen", async (_label, control) => {
  const give = (text: string) => (): Promise<unknown> => Promise.resolve(control(text));
  expect(await placesGiven(markers, give("other"))).toEqual([]);
  expect(await placesGiven(markers, give(marker))).toHaveLength(1);
});
