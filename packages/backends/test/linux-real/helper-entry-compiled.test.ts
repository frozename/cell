import { afterAll, beforeAll, expect } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getgid, getuid } from "node:process";
import { fileURLToPath } from "node:url";

import { LinuxContainerBackend } from "#linux-backend";

import type { HostConfig } from "./helper-entry-host-main.js";

import {
  buildCompiled,
  forwardHelperTimings,
  helperTimingEnv,
  privateInstallDir,
  run,
  writeHostEntry,
  writeReplacement,
} from "../linux/compiled-host.js";
import { digest } from "../linux/dependency-fixtures.js";
import { realPodmanGate, realPodmanTest } from "./preflight.js";
import {
  alphaTarPath,
  type FixtureRegistry,
  openRegistry,
  writeWorkspace,
} from "./registry-fixture.js";

const ready = await realPodmanGate();
const test = realPodmanTest(ready);

const root = join(tmpdir(), "cell-podman-integration");
const workspaceRoot = join(root, "workspaces");
const dependencyRoot = join(root, "dependencies");
const dependencyCacheRoot = join(root, "dependency-cache-helper-entry");
const home = join(root, "podman", "home");
const configHome = join(root, "podman", "config");
const containersConfig = join(root, "podman", "containers.conf");
const podmanPath = "/usr/bin/podman";
const imageName = "localhost/cell-linux-sandbox";
const main = fileURLToPath(new URL("./helper-entry-host-main.ts", import.meta.url));
const leases = {
  sync: "helper-entry-sync",
  prepare: "helper-entry-prepare",
  replacedSync: "helper-entry-replaced-sync",
  replacedPrepare: "helper-entry-replaced-prepare",
};

let dir = "";
let config: HostConfig;
let source: LinuxContainerBackend | undefined;
let registry: FixtureRegistry | undefined;

function identity(): { uid: number; gid: number } {
  const uid = getuid?.();
  const gid = getgid?.();
  if (uid === undefined || gid === undefined) throw new Error("missing Linux service identity");
  return { uid, gid };
}

function podmanEnv(): Record<string, string> {
  const runtime = `/run/user/${String(identity().uid)}`;
  return {
    HOME: home,
    XDG_CONFIG_HOME: configHome,
    CONTAINERS_CONF: containersConfig,
    PATH: "/usr/bin:/bin",
    XDG_RUNTIME_DIR: runtime,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus`,
  };
}

async function podman(args: string[]): Promise<string> {
  const result = await run(
    [
      podmanPath,
      "--root",
      join(root, "podman", "root"),
      "--runroot",
      `/run/user/${String(identity().uid)}/cell-podman`,
      ...args,
    ],
    { cwd: dir, env: podmanEnv() },
  );
  if (result.code !== 0) throw new Error(`Podman exited ${String(result.code)}\n${result.stderr}`);
  return result.stdout;
}

async function resolveImage(): Promise<string> {
  const output = await podman([
    "image",
    "inspect",
    "--format",
    "{{json .RepoDigests}}",
    imageName + ":ci",
  ]);
  const refs: unknown = JSON.parse(output);
  const image: unknown = Array.isArray(refs)
    ? refs.find(
        (value: unknown) => typeof value === "string" && value.startsWith(imageName + "@sha256:"),
      )
    : undefined;
  if (typeof image !== "string" || !/@sha256:[0-9a-f]{64}$/u.test(image))
    throw new Error("missing local sandbox image digest");
  return image;
}

async function prepareWorkspace(
  backend: LinuxContainerBackend,
  fixture: FixtureRegistry,
  id: string,
): Promise<string> {
  const workspace = await backend.createWorkspace(id);
  await mkdir(join(workspace, "node_modules"));
  return digest(await writeWorkspace(workspace, fixture, "normal"));
}

function writePodmanWrapper(path: string): Promise<void> {
  // One append per record keeps concurrent Podman calls from interleaving arguments.
  return writeFile(
    path,
    [
      "#!/bin/sh",
      "rec=$(printf '%s\\037' \"$@\")",
      'printf \'%s\\036\' "$rec" >> "${0%/*}/podman.log"',
      'exec /usr/bin/podman "$@"',
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
}

beforeAll(async () => {
  if (!ready) return;
  dir = privateInstallDir("cell-helper-entry-real-", { requireTmpdir: true });
  const installPath = join(dir, "host");
  const wrapper = join(dir, "podman");
  await buildCompiled(writeHostEntry(dir, main, { wired: true }), installPath);
  await writePodmanWrapper(wrapper);
  await mkdir(workspaceRoot, { recursive: true });
  await mkdir(dependencyRoot, { recursive: true });
  const image = await resolveImage();
  registry = await openRegistry();
  const { uid: serviceUid, gid: serviceGid } = identity();
  const options = {
    root,
    workspaceRoot,
    dependencyRoot,
    dependencyCacheRoot,
    home,
    configHome,
    containersConfig,
  };
  source = new LinuxContainerBackend({
    ...options,
    podmanPath,
    imageAllowlist: [image],
    envAllowlist: [],
    serviceUid,
    serviceGid,
    identityProvider: identity,
    registry: { default: registry.home + "/", scopes: {}, auth: {} },
  });
  const lockfileDigest = await prepareWorkspace(source, registry, leases.prepare);
  const replacedDigest = await prepareWorkspace(source, registry, leases.replacedPrepare);
  for (const id of [leases.sync, leases.replacedSync])
    await mkdir(join(workspaceRoot, id, "node_modules"), { recursive: true });
  config = {
    ...options,
    podmanPath: wrapper,
    image,
    registryHome: registry.home,
    installPath,
    replacementPath: writeReplacement(dir),
    logPath: join(dir, "podman.log"),
    leases,
    digest: lockfileDigest,
    replacedDigest,
  };
  await writeFile(join(dir, "config.json"), JSON.stringify(config));
}, 180_000);

afterAll(async () => {
  if (!ready) return;
  const failures: unknown[] = [];
  const backend = source;
  if (backend !== undefined) {
    for (const id of Object.values(leases)) {
      await backend.releaseUnit(id).catch((error: unknown) => failures.push(error));
      await backend.removeWorkspaceTree(id).catch((error: unknown) => failures.push(error));
    }
    await podman([
      "unshare",
      "/bin/rm",
      "-rf",
      "--one-file-system",
      "--",
      dependencyCacheRoot,
    ]).catch((error: unknown) => failures.push(error));
  }
  await registry?.close().catch((error: unknown) => failures.push(error));
  if (dir !== "")
    await rm(dir, { recursive: true, force: true }).catch((error: unknown) => failures.push(error));
  if (failures.length > 0) throw new AggregateError(failures, "helper-entry teardown failed");
}, 180_000);

function records(log: string): string[][] {
  return log
    .split("\u001e")
    .filter(Boolean)
    .map((record) => record.split("\u001f").slice(0, -1));
}

function assertHelperCommands(log: string): void {
  const commands = records(log);
  expect(commands.flat().some((arg) => arg.endsWith("-helper.ts") || arg === "--no-env-file")).toBe(
    false,
  );
  const helpers = commands.filter((record) => record.includes("__cell-helper"));
  expect(helpers.length).toBeGreaterThanOrEqual(5);
  const actions = new Set<string>();
  for (const record of helpers) {
    const token = record.indexOf("__cell-helper");
    expect(record.slice(token - 3, token + 2)).toEqual([
      "unshare",
      "--",
      config.installPath,
      "__cell-helper",
      "1",
    ]);
    const kind = record[token + 2];
    const action = record[token + 3];
    if ((kind !== "dependency" && kind !== "workspace") || action === undefined)
      throw new Error("missing helper kind or action in Podman log");
    actions.add(`${kind}:${action}`);
  }
  for (const action of [
    "workspace:publish",
    "workspace:clear",
    "workspace:inspect",
    "workspace:sweep",
    "workspace:remove-tree",
    "dependency:inputs",
    "dependency:publish",
    "dependency:verify",
  ])
    expect(actions.has(action)).toBe(true);
}

function assertReplacement(report: unknown, log: Uint8Array): void {
  const unavailable = { ok: false, error: { code: "unavailable" } };
  expect(report).toMatchObject({
    start: { ok: true },
    synchronized: { planned: { ok: true }, applied: unavailable },
    prepare: unavailable,
  });
  if (
    typeof report !== "object" ||
    report === null ||
    !("logOffset" in report) ||
    !("image" in report)
  )
    throw new Error("missing replacement measurements");
  const { logOffset, image } = report;
  if (typeof logOffset !== "number") throw new Error("missing replacement log offset");
  expect(Number.isSafeInteger(logOffset)).toBe(true);
  expect(logOffset).toBeGreaterThan(0);
  expect(logOffset).toBeLessThan(log.length);
  const after = records(new TextDecoder().decode(log.subarray(logOffset)));
  expect(after.length).toBeGreaterThan(0);
  expect(after.flat()).not.toContain("__cell-helper");
  expect(existsSync(join(dir, "replacement-ran"))).toBe(false);
  if (
    typeof image !== "object" ||
    image === null ||
    !("execPath" in image) ||
    !("exists" in image) ||
    !("procExe" in image)
  )
    throw new Error("missing running image paths");
  const { execPath, exists, procExe } = image;
  console.error(
    `helper-entry execPath after replace: ${String(execPath)} exists=${String(exists)} proc-self-exe=${String(procExe)}`,
  );
  expect(execPath).toBe(config.installPath);
  expect(exists).toBe(true);
  expect(procExe === config.installPath || procExe === config.installPath + " (deleted)").toBe(
    true,
  );
}

// Kills: falling back to source helpers in Podman, skipping real workspace or cache operations, or launching helpers after the host image changes.
test("compiled host runs a rootless lease and dependency fetch and refuses replacement", async () => {
  if (registry === undefined) throw new Error("missing registry fixture");
  const beforeFetch = registry.count(alphaTarPath);
  // The compiled host is the only entry-mode (entry-compiled) launcher in the suite, so its timing
  // lines are what the helper spawn cost report has for compiled helpers.
  const result = await run([config.installPath, "lifecycle", join(dir, "config.json")], {
    cwd: dir,
    env: { ...podmanEnv(), ...helperTimingEnv() },
  });
  forwardHelperTimings(result.stderr);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toStartWith("HOST-MAIN\n");
  expect(result.stdout.split("\n")).toHaveLength(3);
  const report: unknown = JSON.parse(result.stdout.slice("HOST-MAIN\n".length));
  expect(report).toMatchObject({
    workspace: {
      start: { ok: true },
      synchronized: {
        planned: { ok: true, reply: { planId: "sync", need: ["result"], remove: [] } },
        applied: { ok: true, reply: { applied: 1, bytes: 2048 } },
      },
      executed: {
        outcome: { ok: true, result: { rc: 0, timedOut: false } },
        stdout: "synced data",
        stderr: "",
      },
      inspected: { ok: true, reply: { need: [], remove: [] } },
      terminate: { ok: true },
      removal: { ok: true },
    },
    dependency: {
      prepare: { ok: true, reply: { hit: false } },
      verify: { ok: true, reply: { hit: true } },
      cleanup: { ok: true },
      removal: { ok: true },
    },
  });
  expect(registry.count(alphaTarPath)).toBeGreaterThan(beforeFetch);
  const log = await readFile(config.logPath);
  assertHelperCommands(log.toString("utf8"));
  if (typeof report !== "object" || report === null || !("replaced" in report))
    throw new Error("missing replacement report");
  assertReplacement(report.replaced, log);
}, 360_000);
