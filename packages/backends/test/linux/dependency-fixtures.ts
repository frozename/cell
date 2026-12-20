import type { LinuxBackendOptions } from "@cell/backends";
import type {
  CacheTuple,
  DependencyCacheStore,
  DependencyPreparer,
  IsolationLeaseOptions,
  IsolationUnit,
  ValidatedInputs,
} from "@cell/executor";

import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getuid } from "node:process";

import { harness, image, limits } from "./harness.js";

export const registry = { default: "https://registry.example", scopes: {}, auth: {} };
export const encoder = new TextEncoder();
export const signal = new AbortController().signal;
export const tuple: CacheTuple = {
  client: "client",
  cacheKey: "a".repeat(64),
  namespace: "b".repeat(64),
};
export const inputs: ValidatedInputs = {
  lockfile: {
    name: "bun.lock",
    bytes: encoder.encode('{"lockfileVersion":1,"workspaces":{"":{"name":"root"}},"packages":{}}'),
  },
  rootManifest: encoder.encode('{"name":"root"}'),
  members: [],
  patches: [],
};

export type Fixture = Awaited<ReturnType<typeof harness>>;
type HarnessOptions = NonNullable<Parameters<typeof harness>[0]>;

export async function dependencyHarness(options: HarnessOptions = {}): Promise<Fixture> {
  const serviceUid = getuid?.();
  if (serviceUid === undefined) throw new Error("missing test uid");
  return await harness({
    ...options,
    workspaceSync: true,
    dependencyOptions: { registry, serviceUid, ...options.dependencyOptions },
  });
}

export function fixtureOptions(root: string): LinuxBackendOptions {
  const uid = getuid?.();
  if (uid === undefined) throw new Error("missing test uid");
  return {
    root,
    workspaceRoot: join(root, "workspaces"),
    dependencyRoot: join(root, "dependencies"),
    podmanPath: join(root, "bin", "podman"),
    home: join(root, "podman", "home"),
    configHome: join(root, "podman", "config"),
    containersConfig: join(root, "podman", "containers.conf"),
    serviceUid: uid,
    serviceGid: uid,
    identityProvider: () => ({ uid, gid: uid }),
    imageAllowlist: [image],
    envAllowlist: [],
    registry,
  };
}

export async function openLease(
  { backend }: Fixture,
  leaseId = "dependency-lease",
  options: Pick<IsolationLeaseOptions, "beforeUnitReplacement"> = {},
): Promise<{ unit: IsolationUnit; dependencies: DependencyPreparer; workspace: string }> {
  const workspace = await backend.createWorkspace(leaseId);
  const unit = await backend.createLease({
    leaseId,
    kind: "check",
    limits,
    workspaceRoot: workspace,
    ...options,
  });
  const { dependencies } = unit;
  if (dependencies === undefined) throw new Error("missing dependency preparer");
  return { unit, dependencies, workspace };
}

export async function writeModules(staging: string): Promise<void> {
  const modules = join(staging, "tree", "node_modules");
  await mkdir(join(modules, "pkg"), { recursive: true });
  await writeFile(join(modules, "pkg", "index.js"), "content");
}

export function entry(root: string, key = tuple.cacheKey): string {
  return join(root, "dependency-cache", "entries", tuple.namespace, key);
}

export function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function store(): DependencyCacheStore {
  const entries = new Map<string, { manifestSha256: string }>();
  const quarantine = new Map<string, number>();
  return {
    entry: ({ cacheKey }) => entries.get(cacheKey),
    recordEntry: ({ cacheKey }, value): void => {
      entries.set(cacheKey, value);
    },
    removeEntry: ({ cacheKey }): void => {
      entries.delete(cacheKey);
    },
    quarantine: ({ cacheKey }, until): void => {
      quarantine.set(cacheKey, until);
    },
    quarantinedUntil: ({ cacheKey }) => quarantine.get(cacheKey),
    setView: (): void => undefined,
    touch: (): void => undefined,
  };
}

export async function relax(path: string): Promise<void> {
  const info = await lstat(path).catch(() => undefined);
  if (info?.isDirectory() !== true) return;
  await chmod(path, 0o700);
  for (const leaf of await readdir(path)) await relax(join(path, leaf));
}
