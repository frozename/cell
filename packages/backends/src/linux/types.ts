import type { Resources, SandboxKind } from "@cell/contract";
import type { BackendProbe, RegistryConfig } from "@cell/executor";

import type { DependencyFetcher } from "./dependency-preparer.js";

/**
 * How the Linux backend launches its two helper processes inside `podman unshare`.
 * Omit to run the helper sources next to this module with the current Bun (source checkouts only).
 */
export interface LinuxHelperEntry {
  /** Absolute host path of the executable to run. For a compiled host, pass `process.execPath`. */
  readonly executable: string;
  /**
   * Absolute host path of the host's bundled entry script, when the host runs as
   * `bun <script>` rather than as a compiled binary. Omit for a compiled binary.
   */
  readonly script?: string;
}

/** An OCI runtime the Linux backend can create its units with, by its `containers.conf` name. */
export type OciRuntime = "crun" | "runsc";

export interface LinuxBackendOptions {
  readonly root?: string;
  readonly workspaceRoot: string;
  readonly dependencyRoot: string;
  /** Absolute cache root under root. Defaults to the dependency-cache subdirectory. */
  readonly dependencyCacheRoot?: string;
  /** Without node registry configuration, dependency preparation is unavailable. */
  readonly registry?: RegistryConfig;
  /** Overrides the default rootless Podman fetch unit, which is used whenever `registry` is set. */
  readonly dependencyFetcher?: DependencyFetcher;
  /** Parent of per-fill proxy control directories. Default `/run/user/<serviceUid>/cell-fetch`. Absolute, at most 64 bytes. */
  readonly dependencyFetchControlRoot?: string;
  /** Deadline for one fetch unit run (`podman start --attach`). Default 600_000 ms. */
  readonly dependencyFetchTimeoutMs?: number;
  /**
   * Opt in to dependency retention: published entries carry a publication for this owner id, and
   * the backend exposes `dependencyRetention` for the node service. Nothing is removed unless the
   * embedder runs collection or a residue sweep. Default off.
   */
  readonly dependencyRetention?: { readonly id: string };
  /**
   * Opt in to dependency cache caps. `fillBytes` and `fillInodes` bound the tree one fill
   * publishes; `namespaceBytes` and `namespaceInodes` bound every tree published in one client
   * namespace, the tree being published included and the entry it replaces excluded. Inodes are
   * published entries, as the fill reports them; bytes are regular-file sizes, as the fill reports
   * them, plus the size of the tree's manifest. A breach fails the fill with `quota` and publishes
   * nothing. Each cap is a positive safe integer. Default unset: no cap beyond the fixed bounds
   * every tree has.
   */
  readonly dependencyCaps?: DependencyCaps;
  readonly imageAllowlist: readonly string[];
  readonly podmanPath: string;
  /** Launch helpers through the host entry point instead of from source. */
  readonly helperEntry?: LinuxHelperEntry;
  readonly home: string;
  readonly configHome: string;
  readonly containersConfig: string;
  readonly serviceUid: number;
  readonly serviceGid: number;
  readonly identityProvider: () => { readonly uid: number; readonly gid: number };
  readonly idSource?: () => string;
  readonly envAllowlist: readonly string[];
  /** Bound on the probe's `podman info`; a cold rootless start can take several seconds. Default 30 s. */
  readonly probeInfoTimeoutMs?: number;
  /** Deadline for workspace helper upload and staging, not publication. Default 30 s. */
  readonly workspaceStagingTimeoutMs?: number;
  /** Deadline for read-only workspace inspection, including hashing and startup. Default 60 s. */
  readonly workspaceInspectionTimeoutMs?: number;
  /** Deadline per workspace tree measurement or removal. Default 300 s. */
  readonly workspaceGcTimeoutMs?: number;
  /** systemd slice verified by the probe and passed as the cgroup parent. */
  readonly cgroupParentSlice?: string;
  /** "report" (default) only reports storageLimit; "required" makes the probe unavailable when storageLimit is "unenforced". */
  readonly storageIsolation?: StorageIsolation;
  /**
   * The provisioned workspace slot directories under the workspaces root, each with the
   * filesystem project ID provisioning assigned to it. Set it to keep every lease workspace,
   * and its staging directory, inside one quota unit. A bare name is accepted but can never
   * pass the probe: without a configured project ID the backend cannot verify the slot's
   * quota. Omit it for the legacy layout, where each lease owns a direct child of the
   * workspaces root.
   */
  readonly workspaceSlots?: readonly (string | WorkspaceSlotConfig)[];
  /**
   * Opt in to creating a lease's container at its first use (first exec, prepare or other
   * operation that needs it) instead of at `createLease`. A lease that prepares dependencies
   * then pays for one container lifecycle rather than two, because prepare replaces the
   * container that `createLease` would have created only to discard it. Default false: new
   * behaviour ships off, and `createLease` creates and starts the container as before. Enable
   * it for deployments where leases normally prepare dependencies; a lease that never runs
   * anything creates no container, and the first exec pays the create.
   */
  readonly lazyLeaseContainer?: boolean;
  /**
   * Opt in to the signal verb for kinds whose invocations run in their own cgroup leaf. Each
   * such payload then leads its own session and process group with SIGINT and SIGQUIT at their
   * defaults, and the image must provide util-linux `setsid` and GNU coreutils `env` 8.31 or
   * later. Default false: payloads launch as before and no unit offers signal delivery.
   */
  readonly execSignals?: boolean;
  /**
   * Opt in to proving a targeted invocation stop on a kernel without `cgroup.kill` (before 5.14):
   * the backend freezes the invocation's cgroup, sends each member SIGKILL, thaws it and then
   * reads it empty. Default false: on such a kernel the stop cannot be proven, so the probe reports
   * the invocation boundary unavailable and terminal and scratch commands run ungated, with every
   * stop a whole-unit restart. Turning it on there lets the probe pass, so each terminal or scratch
   * exec is gated and adds two `podman unshare` launches, one to place it and one to remove its
   * leaf, plus one more for the kill when it is stopped. Kernels with `cgroup.kill` use it either
   * way.
   */
  readonly invocationFreezeKill?: boolean;
  /**
   * Opt in to reporting a gated invocation's `peakRssKiB` from its own cgroup, read on the host.
   * The first placement in a unit then moves the unit's own processes into a `cell-unit` cgroup
   * beside the invocation cgroups and enables the memory controller for the unit's children, and
   * the capability probe checks that an exec still lands in such a unit. Default false: no unit
   * cgroup is restructured, the probe runs no further exec, and a gated invocation reports the
   * wrapper's memory figure, which covers the whole unit and which sandboxed code can forge.
   * Turning it on has a cost that the lease pays from its own memory limit: an invocation cgroup
   * removed while a page is still charged to it stays as kernel accounting. See the operator
   * guide before enabling it for leases with a small memory limit, many invocations or no swap.
   */
  readonly invocationMemoryPeak?: boolean;
  /**
   * Opt in to the `git-in` importer for terminal and scratch leases. Each import runs once in a
   * short-lived, networkless, read-only container of the lease's image with Git's hooks and
   * config disabled and strict object checks, and nothing from the bundle is checked out by Git:
   * the host walks the checked tree itself. The image must provide `/bin/sh` and `git` on
   * `/usr/bin`. The container gets the backend's `seccompProfiles` and `ociRuntime` options.
   * Default false: no unit offers an importer and git-in stays unimplemented.
   */
  readonly gitImport?: boolean;
  /**
   * The most `git-in` imports this backend runs at once, default 2, each counted until its tree
   * is published or its publication has failed. Until then it holds its bundle and up to
   * `maxExpandedBytes` plus 16 MiB of importer output in the node process, outside any cgroup. It
   * also runs its own 2 GiB, one-CPU container outside the lease's limits. An import past the
   * bound is refused as `unavailable`. Must be a positive integer.
   */
  readonly gitImportConcurrency?: number;
  /**
   * Opt in to the shipped seccomp profiles. Every unit is then created with
   * `--security-opt seccomp=<profile>`: check and build leases, dependency fetch units, `git-in`
   * import containers and the probe unit get the check-build profile, terminal and scratch leases
   * the terminal profile.
   * Both are the default profile of containers/common 0.57.4 resolved for a unit with no
   * capabilities, without the kernel keyring and without new user namespaces; check-build also
   * refuses process tracing. The backend writes the profiles under `<root>/seccomp`, and the
   * probe is unavailable unless its unit runs under its profile with a filter in force. Default
   * false: units run under the host's default profile, as before.
   */
  readonly seccompProfiles?: boolean;
  /**
   * The OCI runtime every unit is created with, by name: `crun` or `runsc`. Podman resolves the
   * name through its built-in runtime table or the `[engine.runtimes]` table of
   * `containersConfig`; it runs with `CONTAINERS_CONF` set to that file, so the host's own
   * `containers.conf` is not read. The probe is unavailable unless its unit reports that runtime,
   * and no unit or import container is created under `runsc` until a probe in this process has
   * passed with it.
   * Default unset: Podman's own default runtime, as before.
   */
  readonly ociRuntime?: OciRuntime;
}

export interface DependencyCaps {
  readonly fillBytes?: number;
  readonly fillInodes?: number;
  readonly namespaceBytes?: number;
  readonly namespaceInodes?: number;
}

export interface CreateUnitArgs {
  readonly leaseId: string;
  readonly kind: SandboxKind;
  readonly limits: Resources;
  readonly image: string;
  readonly runtimeNetwork?: "none" | "brokered" | "lease-private" | "open";
  readonly beforeUnitReplacement?: () => void;
}

/** Outcome of a public invocation stop. `"unproven"` means the lease's slot must be retired. */
export type InvocationStopResult = "proven" | "unproven";

/** Storage-limit posture of the filesystem layout the backend reports. */
export type StorageLimitStatus = "enforced" | "separated" | "unenforced";

export type StorageIsolation = "report" | "required";

/** One provisioned workspace slot: its directory name and its filesystem project ID. */
export interface WorkspaceSlotConfig {
  readonly name: string;
  readonly project: number;
}

/** A configured slot resolved against the workspaces root, for the storage probe. */
export interface WorkspaceSlotEntry {
  readonly name: string;
  readonly directory: string;
  readonly project: number | undefined;
}

export interface LinuxBackendProbe extends BackendProbe {
  readonly storageLimit?: StorageLimitStatus;
}

export interface SpawnInArgs {
  readonly leaseId: string;
  /** Addresses this invocation for `stopInvocation`; validated like a lease id. */
  readonly execId: string;
  readonly argv: readonly [string, ...string[]];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly stdin: Uint8Array | null;
  readonly limits: Resources;
  readonly signal: AbortSignal;
}
