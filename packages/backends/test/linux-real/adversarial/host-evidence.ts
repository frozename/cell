import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { safeLeaseName } from "#linux-backend";

import type { ContainerState, HostMemoryCounters } from "./types.js";

import { CONTAINER_STATUSES } from "./types.js";

/**
 * Evidence about a unit that does not need the unit. The unit runs in a systemd slice of its own,
 * started before it and stopped after its release, whose memory counters include everything below
 * the slice. Podman keeps the container's last state until release. A reading that fails is
 * undefined and never throws, so it cannot discard the readings already taken. An inspection that
 * does not end in time is such a reading.
 */
export interface MemoryHostObserver {
  containerState(leaseId: string): Promise<ContainerState | undefined>;
  memoryCounters(): Promise<HostMemoryCounters>;
}

// Far above what a healthy host needs for one of these commands, and far below the case's own limit.
const HOST_COMMAND_TIMEOUT_MS = 15_000;

export interface MemoryHostObserverOptions {
  /** Host directory of the slice that holds the unit. */
  readonly cgroup: string;
  /**
   * Runs one Podman command against the backend's storage and returns its stdout. The signal aborts
   * once the wait is over and must end the command.
   */
  readonly podman: (args: readonly string[], signal: AbortSignal) => Promise<string>;
  /** Longest wait for one inspection. */
  readonly timeoutMs?: number;
}

export interface SystemctlOptions {
  readonly systemctl?: string;
  readonly timeoutMs?: number;
}

// A new name per run starts every counter at zero. systemd reads a dash as nesting, which would
// put the slice at another path.
export function evidenceSliceName(): string {
  return `cell_memory_${randomUUID().replaceAll("-", "")}.slice`;
}

export function userSliceCgroup(uid: number, slice: string): string {
  const user = String(uid);
  return `/sys/fs/cgroup/user.slice/user-${user}.slice/user@${user}.service/${slice}`;
}

/**
 * Waits for a host command no longer than the bound, then aborts it and rejects. The wait does not
 * depend on the command dying: a descendant can keep its output open after the abort.
 */
async function withinBound<T>(
  command: (signal: AbortSignal) => Promise<T>,
  timeoutMs = HOST_COMMAND_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  const expiry = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    expiry.reject(new Error("host command did not end in time"));
    controller.abort();
  }, timeoutMs);
  try {
    return await Promise.race([command(controller.signal), expiry.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/** Fails when the user manager refuses or does not answer in time: the case needs the slice. */
export async function userSystemctl(
  verb: "start" | "stop",
  slice: string,
  uid: number,
  { systemctl = "/usr/bin/systemctl", timeoutMs }: SystemctlOptions = {},
): Promise<void> {
  const runtime = `/run/user/${String(uid)}`;
  const exitCode = await withinBound(
    (signal) =>
      Bun.spawn({
        cmd: [systemctl, "--user", verb, slice],
        env: {
          PATH: "/usr/bin:/bin",
          XDG_RUNTIME_DIR: runtime,
          DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus`,
        },
        stdout: "ignore",
        stderr: "ignore",
        signal,
        killSignal: "SIGKILL",
      }).exited,
    timeoutMs,
  ).catch(() => undefined);
  if (exitCode !== 0) throw new Error(`evidence slice ${verb} failed`);
}

const STATE_FORMAT = "{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}";

export function parseContainerState(output: string): ContainerState | undefined {
  const [, word, code, oomKilled] = /^([a-z]+) (-?\d+) (true|false)$/.exec(output.trim()) ?? [];
  const status = CONTAINER_STATUSES.find((known) => known === word);
  const exitCode = Number(code);
  if (status === undefined || !Number.isSafeInteger(exitCode)) return undefined;
  return { status, exitCode, oomKilled: oomKilled === "true" };
}

async function readCounterFile(cgroup: string, file: string): Promise<string> {
  try {
    return await readFile(join(cgroup, file), "utf8");
  } catch {
    return "";
  }
}

function counter(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

export function createMemoryHostObserver(options: MemoryHostObserverOptions): MemoryHostObserver {
  return {
    async containerState(leaseId): Promise<ContainerState | undefined> {
      try {
        return parseContainerState(
          await withinBound(
            (signal) =>
              options.podman(
                ["container", "inspect", "--format", STATE_FORMAT, safeLeaseName(leaseId)],
                signal,
              ),
            options.timeoutMs,
          ),
        );
      } catch {
        return undefined;
      }
    },
    async memoryCounters(): Promise<HostMemoryCounters> {
      const events = new Map(
        (await readCounterFile(options.cgroup, "memory.events")).split("\n").map((line) => {
          const [key = "", value = ""] = line.split(" ");
          return [key, value] as const;
        }),
      );
      return {
        oomKillEvents: counter(events.get("oom_kill")),
        oomEvents: counter(events.get("oom")),
        peakBytes: counter((await readCounterFile(options.cgroup, "memory.peak")).trim()),
      };
    },
  };
}
