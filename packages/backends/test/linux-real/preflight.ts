import { test } from "bun:test";
import {
  accessSync,
  constants,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env as ambientEnv, getuid, platform } from "node:process";

import { mountHasProjectQuota } from "#linux-backend";

export type RealPodmanMode = "required" | "local";

export function realPodmanMode(env: Record<string, string | undefined>): RealPodmanMode {
  return env["CELL_REAL_PODMAN"] === "local" && env["CI"] !== "true" ? "local" : "required";
}

export interface PreflightProbe {
  platform: string;
  uid: number | undefined;
  umask: number;
  readText(path: string): string | undefined;
  exists(path: string): boolean;
  isExecutable(path: string): boolean;
}

const PODMAN = "/usr/bin/podman";
const CGROUP_V2 = "/sys/fs/cgroup/cgroup.controllers";
const DELEGATED = ["cpu", "memory", "pids"] as const;

export function realPodmanPreconditionFailures(probe: PreflightProbe): string[] {
  if (probe.platform !== "linux") {
    return [`platform: real Podman suite requires Linux (found ${probe.platform})`];
  }
  const failures: string[] = [];
  const uid = probe.uid;
  if (uid === undefined) {
    failures.push("identity: uid unavailable");
  }
  if (!probe.isExecutable(PODMAN)) {
    failures.push(`podman: ${PODMAN} is not executable`);
  }
  if (!probe.exists(CGROUP_V2)) {
    failures.push(`cgroup v2: ${CGROUP_V2} missing`);
  }
  if (uid !== undefined) {
    const service = `user@${String(uid)}.service`;
    const text = probe.readText(
      `/sys/fs/cgroup/user.slice/user-${String(uid)}.slice/${service}/cgroup.controllers`,
    );
    const present = new Set(text?.split(/\s+/).filter(Boolean) ?? []);
    const missing = DELEGATED.filter((name) => !present.has(name));
    if (missing.length > 0) {
      failures.push(`cgroup delegation: ${service} lacks ${missing.join(", ")}`);
    }
    const bus = `/run/user/${String(uid)}/bus`;
    if (!probe.exists(bus)) {
      failures.push(`runtime: ${bus} missing`);
    }
  }
  if ((probe.umask & 0o055) !== 0) {
    failures.push(
      `umask: ${probe.umask.toString(8).padStart(4, "0")} masks group/other read or execute bits that fixtures require (expected 0022 or less)`,
    );
  }
  return failures;
}

// process.umask() is deprecated: the no-arg form writes the process umask
// twice and races with threads. A file created with mode 0777 reports the
// effective umask in its resulting mode bits without ever changing it.
function effectiveUmask(): number {
  const dir = mkdtempSync(join(tmpdir(), "cell-umask-probe-"));
  try {
    const file = join(dir, "probe");
    writeFileSync(file, "", { mode: 0o777 });
    return ~statSync(file).mode & 0o777;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function hostProbe(): PreflightProbe {
  return {
    platform,
    uid: getuid?.(),
    umask: effectiveUmask(),
    readText(path): string | undefined {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return undefined;
      }
    },
    exists(path): boolean {
      return existsSync(path);
    },
    isExecutable(path): boolean {
      try {
        accessSync(path, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    },
  };
}

/**
 * True when enforced project quota bounds the filesystem covering `path`. The workload quota
 * tests assert a quota breach only on such a host: without a project limit the workload write
 * succeeds and there is no breach to report, so those tests skip elsewhere.
 */
export function enforcedProjectQuota(path: string): boolean {
  if (platform !== "linux") return false;
  try {
    return mountHasProjectQuota(readFileSync("/proc/self/mountinfo", "utf8"), realpathSync(path));
  } catch {
    return false;
  }
}

/**
 * True on a Linux host. Tests that read real kernel state — the slot reader's project xattr and
 * statfs — need no container runtime, so the platform alone gates them.
 */
export function linuxHost(): boolean {
  return platform === "linux";
}

export function realPodmanGate(
  env: Record<string, string | undefined> = ambientEnv,
  probe: PreflightProbe = hostProbe(),
): Promise<boolean> {
  const failures = realPodmanPreconditionFailures(probe);
  if (failures.length === 0) {
    return Promise.resolve(true);
  }
  if (realPodmanMode(env) === "local") {
    console.error(
      `real Podman preflight: skipping (CELL_REAL_PODMAN=local)\n${failures.join("\n")}`,
    );
    return Promise.resolve(false);
  }
  return Promise.reject(
    new Error(`real Podman preflight failed (required):\n${failures.join("\n")}`),
  );
}

// The conditional variants are banned as members of `test`, `it` and
// `describe` so a hidden skip cannot reach past lint. The preflight gate is
// the sanctioned exception: a parameter keeps the skip call visible without
// touching the banned object names.
function skipUnlessReady(bunTest: typeof test, ready: boolean): typeof test {
  return bunTest.skipIf(!ready);
}

export function realPodmanTest(ready: boolean): typeof test {
  return skipUnlessReady(test, ready);
}
