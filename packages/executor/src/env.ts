import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export interface EnvEntry {
  readonly description: string;
  readonly sensitive: boolean;
}

/**
 * Every CELL_* variable read anywhere in the repository: the runtime and the
 * repository gates. test/env-inventory.test.ts fails when a CELL_* name appears
 * anywhere in the repository without an entry here.
 */
export const ENV = {
  CELL_REAL_PODMAN: {
    description:
      'Set to "local" to skip the real-Podman test suites on an unprovisioned host. Never opts out on CI.',
    sensitive: false,
  },
  CELL_REAL_QUOTA_WORKSPACES: {
    description:
      'Absolute workspace root whose provisioned "slot-0" directory the real-host slot quota test binds a lease into. The test skips without it.',
    sensitive: false,
  },
  CELL_REAL_QUOTA_SLOT_B_PROJECT: {
    description:
      "Project id of a second, distinct operator-provisioned slot on the same root named by CELL_REAL_QUOTA_WORKSPACES. The real-host cross-slot adoption test skips without it.",
    sensitive: false,
  },
  CELL_REAL_QUOTA_SLOT_PROJECT: {
    description:
      "Project id carried by the operator-provisioned slot named by CELL_REAL_QUOTA_WORKSPACES. The real-host slot quota test skips without it.",
    sensitive: false,
  },
  CELL_REQUIRE_ADVERSARIAL_ALL: {
    description:
      'Set to "1" for the operator adversarial-evidence gate: a skipped or unprovisioned disk-fill case fails instead of skipping.',
    sensitive: false,
  },
  CELL_REFLINK_ROOT: {
    description:
      "Repository-test flag: absolute directory on a filesystem that shares extents (the Linux CI job's loopback XFS, made with reflink=1), which the test's temporary directory must be inside. When set, the real-clone workspace test requires a successful clone there and fails, rather than taking the probe's expectation, when the directory is missing or cannot clone.",
    sensitive: false,
  },
  CELL_LEASE_RETENTION_DAYS: {
    description:
      "Positive integer days to retain ended lease history; unset disables pruning. Recommended: 30.",
    sensitive: false,
  },
  CELL_CONTENT_MAX_BYTES: {
    description:
      "Positive integer bytes one per-client content store root may index. An upload past it examines a bounded run of the index and collects just enough of the unreferenced blobs there when they can make room, and is otherwise refused with store-full without collecting; a held blob is never evicted. The cap is one budget for every client of the root. It bounds indexed bytes, not files awaiting removal, and limits the blobs to one for each 4096 bytes of it, or 4096 if that is more; an upload past that makes room or is refused in the same way. Unset means unbounded. Ignored when the embedder passes maxBytes.",
    sensitive: false,
  },
  CELL_CONTENT_COLLECT_INTERVAL_S: {
    description:
      "Positive integer seconds, at most 2147483 (about 24.8 days), between automatic collections of unreferenced blobs in the node's content store. Each pass examines at most 4096 indexed blobs, unindexes at most 256, unlinks at most 256 files and is skipped while any sync apply is in its busy window. Unset means the node never collects on its own. Ignored when the embedder passes contentCollectIntervalS or the node has no content store.",
    sensitive: false,
  },
  CELL_CONTENT_REFLINK: {
    description:
      'Set to "1" to let sync install a file the per-client content store supplies by sharing the store file\'s extents (a reflink) where the filesystem can, falling back to writing the verified bytes. The installed file is the same either way. Off by default; any other value is off. Ignored when the embedder passes reflink.',
    sensitive: false,
  },
  CELL_HELPER_TIMINGS: {
    description:
      'Set to "1" to write one HELPER_TIMING_JSON line to stderr per Linux helper launch: launch mode, identity check, process start, first byte and exit times, and exit status. Off by default; unset means no timing code runs.',
    sensitive: false,
  },
  CELL_SYNC_APPLY_MEMORY_MIB: {
    description:
      'Repository-test opt-in: sync-apply memory fixture complete tar body size in MiB, either "64" or "512". Defaults to 64.',
    sensitive: false,
  },
  CELL_ROOT: {
    description:
      "Absolute directory holding the node's workspaces, caches and state. Default ~/.cell.",
    sensitive: false,
  },
  CELL_PARSER_COVERAGE_OUTPUT: {
    description:
      "Repository coverage plumbing: per-test JSON fragment path written by scripts/parser-branch-coverage-preload.ts. Internal to scripts/parser-branch-coverage.ts.",
    sensitive: false,
  },
  CELL_PRIVATE_DENY: {
    description:
      "Repository-gate secret: extra private-identifier deny literals, one per line. Read only by scripts/private-identifier-scan.ts.",
    sensitive: true,
  },
  CELL_DENY_REQUIRED: {
    description:
      'Repository-gate flag: when "true", the private-identifier scan fails closed if no deny literals are configured.',
    sensitive: false,
  },
  CELL_INVOCATION_DISCOVERY_TIMEOUT_MS: {
    description:
      "Integer milliseconds from 1000 to 300000 the Linux backend allows from an invocation's exec client start until it finds the invocation's process to place in its own cgroup. Default 20000. Raise it on a host that runs many simultaneous invocations under load; the placement write keeps its own fixed bound.",
    sensitive: false,
  },
  CELL_LEAF_TIMINGS: {
    description:
      "Opt-in measurement: when set to a non-empty value, the Linux backend writes one line per gated invocation whose cgroup leaf it removed to stderr, with the durations in milliseconds of the unit lookup, the process discovery, the placement, the time from the start of its root process until the placement was verified, the kill and proof when one ran, and the leaf's removal. Unset, nothing is measured or written. It starts no Podman command and gates no further kind of exec.",
    sensitive: false,
  },
  CELL_REAP_TIMINGS: {
    description:
      "Opt-in measurement: when set to a non-empty value, the Linux backend writes one line per whole-unit reap to stderr with the podman stop, podman start and scratch proof durations in milliseconds. Unset, nothing is measured or written.",
    sensitive: false,
  },
} as const satisfies Record<`CELL_${string}`, EnvEntry>;

export type EnvName = keyof typeof ENV;

export type EnvSource = Readonly<Record<string, string | undefined>>;

export function readEnv(name: EnvName, source: EnvSource = process.env): string | undefined {
  const value = source[name];
  return value === "" && name !== "CELL_LEASE_RETENTION_DAYS" ? undefined : value;
}

export class InvalidRootError extends Error {
  override readonly name = "InvalidRootError";
}

/** The state root. A relative CELL_ROOT is refused rather than resolved against the cwd. */
export function resolveRoot(source: EnvSource = process.env, home: string = homedir()): string {
  const configured = readEnv("CELL_ROOT", source);
  if (configured === undefined) {
    return join(home, ".cell");
  }
  if (!isAbsolute(configured)) {
    throw new InvalidRootError(`CELL_ROOT must be an absolute path, got ${configured}`);
  }
  return configured;
}
