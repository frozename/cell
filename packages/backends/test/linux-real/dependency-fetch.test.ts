import type { DependencyCacheStore, RunPrepareContext } from "@cell/executor";

import { InputSlots, runPrepare, TupleLocks } from "@cell/executor";
import { afterAll, beforeAll, expect, spyOn } from "bun:test";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getgid, getuid } from "node:process";

import { FETCH_UNIT_PREFIX, type LinuxBackendOptions, LinuxContainerBackend } from "#linux-backend";

import { digest, store } from "../linux/dependency-fixtures.js";
import { installedProfile, shippedProfile } from "../linux/seccomp-model.js";
import { containerExists, ensureInitialContainer } from "./initial-container.js";
import { realPodmanGate, realPodmanTest } from "./preflight.js";
import {
  alphaTarPath,
  type FixtureRegistry,
  members,
  openRegistry,
  slowTarPath,
  writeWorkspace,
} from "./registry-fixture.js";
import { scratchBarrier } from "./scratch-barrier.js";

const ready = await realPodmanGate();
const test = realPodmanTest(ready);

const root = join(tmpdir(), "cell-podman-integration");
const workspaceRoot = join(root, "workspaces");
const dependencyRoot = join(root, "dependencies");
const cacheRoot = join(root, "dependency-cache-fetch");
const timeoutCacheRoot = join(root, "dependency-cache-fetch-timeout");
const home = join(root, "podman/home");
const configHome = join(root, "podman/config");
const containersConfig = join(root, "podman/containers.conf");
const imageName = "localhost/cell-linux-sandbox";
const limits = { memGiB: 2, cpuPct: 200, pids: 200, timeoutS: 60, outputMaxBytes: 65_536 };
const leaseTimeout = 120_000;
const scratch = scratchBarrier(root, "dependency-fetch", "/usr/bin/podman");

function identity(): { uid: number; gid: number } {
  const uid = getuid?.();
  const gid = getgid?.();
  if (uid === undefined || gid === undefined) throw new Error("missing Linux service identity");
  return { uid, gid };
}

function runtimeDir(): string {
  return "/run/user/" + String(identity().uid);
}

async function podman(args: readonly string[]): Promise<string> {
  const runRoot = runtimeDir();
  const child = Bun.spawn({
    cmd: [
      "/usr/bin/podman",
      "--root",
      join(root, "podman/root"),
      "--runroot",
      join(runRoot, "cell-podman"),
      ...args,
    ],
    env: {
      HOME: home,
      XDG_CONFIG_HOME: configHome,
      CONTAINERS_CONF: containersConfig,
      PATH: "/usr/bin:/bin",
      XDG_RUNTIME_DIR: runRoot,
      DBUS_SESSION_BUS_ADDRESS: "unix:path=" + runRoot + "/bus",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error("Unexpected Podman exit " + String(code) + ": " + err);
  return out;
}

async function resolveImage(): Promise<string> {
  const refs: unknown = JSON.parse(
    await podman(["image", "inspect", "--format", "{{json .RepoDigests}}", imageName + ":ci"]),
  );
  if (Array.isArray(refs)) {
    const ref: unknown = refs.find(
      (value: unknown) => typeof value === "string" && value.startsWith(imageName + "@sha256:"),
    );
    if (typeof ref === "string" && /@sha256:[0-9a-f]{64}$/u.test(ref)) return ref;
  }
  throw new Error("Missing local Bun image digest");
}

let fixture: FixtureRegistry;
let closeFixture: (() => Promise<void>) | undefined;
let options: LinuxBackendOptions;
let backend: LinuxContainerBackend;
const leases = new Map<string, LinuxContainerBackend>();

beforeAll(async () => {
  if (!ready) return;
  for (const path of [workspaceRoot, dependencyRoot, home, configHome])
    await mkdir(path, { recursive: true });
  await writeFile(containersConfig, '[engine]\ncgroup_manager = "systemd"\n');
  await scratch.install();
  const image = await resolveImage();
  fixture = await openRegistry();
  closeFixture = fixture.close;
  const { uid: serviceUid, gid: serviceGid } = identity();
  options = {
    root,
    workspaceRoot,
    dependencyRoot,
    dependencyCacheRoot: cacheRoot,
    home,
    configHome,
    containersConfig,
    imageAllowlist: [image],
    podmanPath: scratch.podmanPath,
    envAllowlist: [],
    serviceUid,
    serviceGid,
    identityProvider: identity,
    registry: { default: fixture.home + "/", scopes: {}, auth: {} },
  };
  backend = new LinuxContainerBackend(options);
}, 60_000);

afterAll(async () => {
  if (!ready) return;
  try {
    for (const [id, owner] of leases) {
      await owner.releaseUnit(id);
      await owner.removeWorkspaceTree(id);
    }
  } finally {
    await closeFixture?.();
    await podman([
      "unshare",
      "/bin/rm",
      "-rf",
      "--one-file-system",
      "--",
      cacheRoot,
      timeoutCacheRoot,
    ]);
  }
}, leaseTimeout);

type Quarantine = Parameters<DependencyCacheStore["quarantine"]>;

interface TestLease {
  readonly context: RunPrepareContext;
  readonly quarantines: Quarantine[];
  readonly id: string;
}

async function start(
  digit: string,
  scenario: Parameters<typeof writeWorkspace>[2] = "normal",
  owner = backend,
  signal = new AbortController().signal,
): Promise<TestLease> {
  const id = "registry-fetch-" + digit;
  const workspace = await owner.createWorkspace(id);
  leases.set(id, owner);
  await mkdir(join(workspace, "node_modules"));
  const lockfile = await writeWorkspace(workspace, fixture, scenario);
  if (digit === "1") {
    await writeFile(join(workspace, ".npmrc"), "registry=" + fixture.foreign + "/\n");
    await writeFile(
      join(workspace, "bunfig.toml"),
      "[install]\nregistry = " + JSON.stringify(fixture.foreign + "/") + "\n",
    );
  }
  const unit = await owner.createLease({
    leaseId: id,
    kind: "check",
    workspaceRoot: workspace,
    limits,
  });
  const quarantines: Quarantine[] = [];
  const backing = store();
  return {
    id,
    quarantines,
    context: {
      preparer: unit.dependencies,
      namespace: digit.repeat(64),
      leaseId: id,
      locks: new TupleLocks(),
      slots: new InputSlots(),
      bun: "1.4.3",
      lockfileDigest: digest(lockfile),
      client: "integration-client",
      prepareNetwork: "registry",
      kind: "check",
      signal,
      nowS: () => 0,
      leaseError: () => undefined,
      store: {
        ...backing,
        quarantine: (...args): void => {
          quarantines.push(args);
          backing.quarantine(...args);
        },
      },
      retire: (reason): void => {
        throw new Error(reason);
      },
    },
  };
}

function exec(
  leaseId: string,
  cwd: string,
  argv: readonly [string, ...string[]],
  execId: string,
): ReturnType<LinuxContainerBackend["spawnIn"]> {
  return backend.spawnIn({
    leaseId,
    execId,
    argv,
    cwd,
    env: {},
    stdin: null,
    limits,
    signal: new AbortController().signal,
  });
}

async function containerNames(all = true): Promise<string[]> {
  const args = ["ps", ...(all ? ["--all"] : []), "--format", "{{.Names}}"];
  return (await podman(args)).trim().split("\n");
}

async function noResidue(paths: readonly string[]): Promise<void> {
  expect((await containerNames()).filter((name) => name.startsWith(FETCH_UNIT_PREFIX))).toEqual([]);
  for (const path of paths) expect(await readdir(join(path, "staging"))).toEqual([]);
  const control = await readdir(join(runtimeDir(), "cell-fetch"));
  expect(control.filter((name) => /^[0-9a-f]{16}$/u.test(name))).toEqual([]);
}

async function noEntry(cache: string, namespace: string): Promise<void> {
  const namespaces = await readdir(join(cache, "entries"));
  if (!namespaces.includes(namespace)) {
    expect(namespaces).not.toContain(namespace);
  } else {
    expect(await readdir(join(cache, "entries", namespace))).toEqual([]);
  }
}

async function failsAndQuarantines(lease: TestLease, cache = cacheRoot): Promise<void> {
  expect(await runPrepare(lease.context)).toMatchObject({
    ok: false,
    error: { code: "unavailable" },
  });
  expect(lease.quarantines).toEqual([
    [expect.objectContaining({ namespace: lease.context.namespace }), 600, "build_failed"],
  ]);
  await noEntry(cache, lease.context.namespace);
}

// Kills: dropping --ignore-scripts, staging repository registry config, lease egress, or surviving lease processes.
test(
  "real isolated fill exposes a patched dependency graph without running lifecycle scripts",
  async () => {
    const lease = await start("1");
    const name = "cell-" + lease.id;
    await ensureInitialContainer(backend, lease.id, containerExists(podman, name));
    // Each start of the unit runs a scratch check in it; a process listing must not race its exit.
    await scratch.settle(name, 1);
    await podman(["exec", "-d", name, "sleep", "127"]);
    expect(await podman(["top", name, "args"])).toContain("sleep 127");
    const result = await runPrepare(lease.context);
    expect(result).toMatchObject({ ok: true, reply: { hit: false } });
    if (!result.ok) throw new Error("prepare did not publish");
    await scratch.settle(name, 2);
    expect(await podman(["top", name, "args"])).not.toContain("sleep 127");
    for (const [index, path] of members.entries()) {
      const checked = await exec(lease.id, path, ["bun", "test"], "member-" + String(index));
      expect(checked.code).toBe(0);
      expect(new TextDecoder().decode(checked.stderr)).toContain(
        "sees the patched workspace graph",
      );
    }
    const published = join(cacheRoot, "entries", lease.context.namespace, result.reply.cacheKey);
    expect(
      await podman(["unshare", "/usr/bin/find", published, "-name", "sentinel*", "-print"]),
    ).toBe("");
    expect(fixture.foreignCount()).toBe(0);
    const requests = fixture.count("/alpha");
    const attempted = await exec(
      lease.id,
      ".",
      [
        "bun",
        "-e",
        "await fetch(" +
          JSON.stringify(fixture.home + "/alpha") +
          ", { signal: AbortSignal.timeout(2000) })",
      ],
      "no-egress",
    );
    expect(attempted.code).not.toBe(0);
    expect(fixture.count("/alpha")).toBe(requests);
  },
  leaseTimeout,
);

// Kills: publishing after an integrity failure, or a Bun cache shared across fills (a warm shared cache would skip the tampered download).
test(
  "tampered tarball fails integrity and a retry does not fetch during quarantine",
  async () => {
    const lease = await start("2");
    const before = fixture.count(alphaTarPath);
    fixture.controls.tamper = true;
    try {
      await failsAndQuarantines(lease);
      const downloads = fixture.count(alphaTarPath);
      expect(downloads).toBeGreaterThan(before);
      await noResidue([cacheRoot]);
      expect(await runPrepare(lease.context)).toMatchObject({
        ok: false,
        error: { code: "unavailable" },
      });
      expect(fixture.count(alphaTarPath)).toBe(downloads);
      expect(lease.quarantines).toHaveLength(1);
    } finally {
      fixture.controls.tamper = false;
    }
  },
  leaseTimeout,
);

// Kills: treating a Bun patch failure as success or as a node-side start failure.
test(
  "a validated patch with a missing target is a failed fill",
  async () => {
    await failsAndQuarantines(await start("3", "missing-patch"));
    await noResidue([cacheRoot]);
  },
  leaseTimeout,
);

// Kills: egress to non-registry hosts from the fetch unit.
test(
  "a redirect never crosses to an unconfigured origin",
  async () => {
    const lease = await start("4", "redirect");
    const gamma = "/gamma/-/gamma-1.0.0.tgz";
    const redirects = fixture.count(gamma);
    await failsAndQuarantines(lease);
    expect(fixture.count(gamma)).toBeGreaterThan(redirects);
    expect(fixture.foreignCount()).toBe(0);
    await noResidue([cacheRoot]);
  },
  leaseTimeout,
);

async function waitForRunning(
  name: string,
  previousRequests: number,
  filling: Promise<unknown>,
): Promise<void> {
  let settled: { value: unknown } | undefined;
  void filling.then(
    (value) => (settled = { value }),
    (error: unknown) => (settled = { value: String(error) }),
  );
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && settled === undefined) {
    if (
      (await containerNames(false)).includes(name) &&
      fixture.count(slowTarPath) > previousRequests
    )
      return;
    await Bun.sleep(100);
  }
  throw new Error(
    "Dependency fetch did not reach the held registry response: " +
      JSON.stringify({
        settled,
        slowRequests: fixture.count(slowTarPath) - previousRequests,
        containers: await containerNames(),
      }),
  );
}

interface Inspect {
  readonly Config?: { readonly User?: string };
  readonly HostConfig?: {
    readonly NetworkMode?: string;
    readonly ReadonlyRootfs?: boolean;
    readonly SecurityOpt?: readonly string[];
  };
  readonly Mounts?: readonly {
    readonly Destination: string;
    readonly RW: boolean;
    readonly Type: string;
  }[];
}

async function assertFetchIsolation(name: string): Promise<void> {
  const [container] = JSON.parse(await podman(["inspect", name])) as Inspect[];
  expect(container?.HostConfig?.NetworkMode).toBe("none");
  expect(container?.Config?.User).toBe("1000:1000");
  expect(container?.HostConfig?.ReadonlyRootfs).toBe(true);
  expect(container?.HostConfig?.SecurityOpt?.some((opt) => opt.includes("no-new-privileges"))).toBe(
    true,
  );
  const binds = container?.Mounts?.filter(({ Type }) => Type === "bind") ?? [];
  expect(binds.map(({ Destination }) => Destination).sort()).toEqual([
    "/cell/cache",
    "/cell/ctl",
    "/work",
  ]);
  expect(binds.find(({ Destination }) => Destination === "/cell/ctl")?.RW).toBe(false);
  expect(binds.some(({ Destination }) => Destination === "/workspace")).toBe(false);
}

// Kills: creating the fetch unit before the lease container is gone, a networked or writable-control fetch unit, or a fetch that survives lease termination.
test(
  "mid-fill inspection shows only the hardened fetch unit and lease release stops it",
  async () => {
    const abort = new AbortController();
    const lease = await start("5", "slow", backend, abort.signal);
    const letSlowFinish = fixture.holdSlow();
    const previousRequests = fixture.count(slowTarPath);
    const filling = runPrepare(lease.context);
    try {
      const name = FETCH_UNIT_PREFIX + lease.id;
      await waitForRunning(name, previousRequests, filling);
      expect(await containerNames()).not.toContain("cell-" + lease.id);
      await assertFetchIsolation(name);
      abort.abort("lease_invalid");
      await backend.releaseUnit(lease.id);
      expect(await filling).toMatchObject({ ok: false, error: { code: "lease_invalid" } });
      expect(lease.quarantines).toEqual([]);
      await noResidue([cacheRoot]);
    } finally {
      letSlowFinish();
      if (!abort.signal.aborted) abort.abort("lease_invalid");
      await filling;
    }
  },
  leaseTimeout,
);

// Kills: an unbounded fetch, misclassifying an early failure as a timeout, or an unquarantined timeout.
test(
  "a slow registry triggers the fetch deadline and quarantine",
  async () => {
    const timeoutMs = 5_000;
    const short = new LinuxContainerBackend({
      ...options,
      dependencyCacheRoot: timeoutCacheRoot,
      dependencyFetchTimeoutMs: timeoutMs,
    });
    const lease = await start("6", "slow", short);
    const preparer = lease.context.preparer;
    if (preparer === undefined) throw new Error("Missing dependency preparer");
    const fill = spyOn(preparer, "fill");
    const letSlowFinish = fixture.holdSlow();
    const before = fixture.count(slowTarPath);
    try {
      const started = performance.now();
      await failsAndQuarantines(lease, timeoutCacheRoot);
      expect(performance.now() - started).toBeGreaterThanOrEqual(timeoutMs);
      expect(fill).toHaveBeenCalledTimes(1);
      expect(await fill.mock.results[0]?.value).toEqual({
        ok: false,
        reason: "build_failed",
        detail: "Dependency fetch timed out",
      });
      expect(fixture.count(slowTarPath)).toBeGreaterThan(before);
      await noResidue([timeoutCacheRoot]);
    } finally {
      letSlowFinish();
      fill.mockRestore();
    }
  },
  leaseTimeout,
);

// Kills: publishing a real fixture lockfile's tree over the fill cap, quarantining the breach, or reporting it as unavailable.
test(
  "a real fixture lockfile whose tree exceeds the fill cap fails with quota and publishes nothing",
  async () => {
    const quotaCacheRoot = join(root, "dependency-cache-fetch-quota");
    const capped = new LinuxContainerBackend({
      ...options,
      dependencyCacheRoot: quotaCacheRoot,
      dependencyCaps: { fillBytes: 1 },
    });
    try {
      const lease = await start("7", "normal", capped);
      expect(await runPrepare(lease.context)).toMatchObject({
        ok: false,
        error: { code: "quota", sshExit: 65 },
      });
      expect(lease.quarantines).toEqual([]);
      await noEntry(quotaCacheRoot, lease.context.namespace);
      await noResidue([quotaCacheRoot]);
    } finally {
      await podman(["unshare", "/bin/rm", "-rf", "--one-file-system", "--", quotaCacheRoot]);
    }
  },
  leaseTimeout,
);

// Kills: a fetch unit the shipped check-build profile breaks, so that Bun cannot install under
// it, or a fetch unit left on the host's default profile while lease units get the shipped one.
test(
  "a fill under the shipped profiles runs its fetch unit under check-build and publishes",
  async () => {
    const profiledCacheRoot = join(root, "dependency-cache-fetch-seccomp");
    const profiled = new LinuxContainerBackend({
      ...options,
      dependencyCacheRoot: profiledCacheRoot,
      seccompProfiles: true,
    });
    const lease = await start("8", "slow", profiled);
    const letSlowFinish = fixture.holdSlow();
    const previousRequests = fixture.count(slowTarPath);
    const filling = runPrepare(lease.context);
    try {
      const name = FETCH_UNIT_PREFIX + lease.id;
      await waitForRunning(name, previousRequests, filling);
      const [unit] = JSON.parse(await podman(["inspect", name])) as Inspect[];
      const shipped = installedProfile(await shippedProfile("check-build"));
      expect(unit?.HostConfig?.SecurityOpt).toEqual([
        "no-new-privileges",
        "seccomp=" + join(root, "seccomp", "check-build-" + shipped.digest + ".json"),
      ]);
      letSlowFinish();
      expect(await filling).toMatchObject({ ok: true, reply: { hit: false } });
      await noResidue([profiledCacheRoot]);
    } finally {
      letSlowFinish();
      await filling.catch(() => undefined);
      await podman(["unshare", "/bin/rm", "-rf", "--one-file-system", "--", profiledCacheRoot]);
    }
  },
  leaseTimeout,
);

// Kills: residue after failed fills.
test(
  "the fetch namespace and both staging roots are empty",
  async () => {
    await noResidue([cacheRoot, timeoutCacheRoot]);
  },
  leaseTimeout,
);
