import type { Resources } from "@cell/contract";
import type {
  CacheTuple,
  DependencyInputs,
  DependencyPreparer,
  EntryCheck,
  FillOutcome,
  ValidatedInputs,
} from "@cell/executor";

import { registryIdentity } from "@cell/executor";

import type { ContainerLifecycle } from "./container.js";
import type { UnitEngine } from "./podman-dialect.js";
import type { CreateUnitArgs, LinuxBackendOptions } from "./types.js";

import { BackendConfigError } from "./backend-config-error.js";
import { configuredCacheRoot, DependencyCache, stageInputs } from "./dependency-cache.js";
import { dependencyCaps } from "./dependency-caps.js";
import { dependencyExposure } from "./dependency-exposure.js";
import { type DependencyHelperCommands, runDependencyHelper } from "./dependency-helper-process.js";
import { dependencyExit } from "./dependency-helper.js";
import { decodeDependencyInputs } from "./dependency-inputs.js";
import {
  type LinuxDependencyRetention,
  LinuxRetention,
  retentionOwnerId,
} from "./dependency-retention.js";
import {
  FetchRemovalUnproven,
  fetchSettings,
  FetchUnit,
  type OrphanFetchRemoval,
  sweepDependencyFetchContainers,
  unitsListed,
} from "./fetch-unit.js";
import { mountedSources } from "./unit-mounts.js";
import { text } from "./validation.js";

export interface DependencyFetchRequest {
  readonly leaseId: string;
  readonly image: string;
  readonly limits: Resources;
  readonly tuple: CacheTuple;
  readonly inputs: ValidatedInputs;
  /** Node-owned staging directory. The validated inputs are in tree/ and cache/ is empty. */
  readonly staging: string;
  readonly signal: AbortSignal;
}

export type DependencyFetchOutcome = { readonly ok: true } | Extract<FillOutcome, { ok: false }>;
/** Success means the isolated fetch has stopped and artifact integrity has been verified. */
export type DependencyFetcher = (
  request: DependencyFetchRequest,
) => Promise<DependencyFetchOutcome>;

const fetchUnavailable: FillOutcome = {
  ok: false,
  reason: "unavailable",
  detail: "Dependency fetch unit unavailable",
};

function publicRegistryOrigin(value: string): string {
  const url = URL.parse(value);
  if (url?.username !== "" || url.password !== "")
    throw new BackendConfigError("INVALID_OPTION", "Invalid registry URL");
  if (
    url.protocol === "http:" &&
    ((url.hostname !== "127.0.0.1" && url.hostname !== "[::1]") ||
      // URL normalizes alternate IPv4/IPv6 spellings. The policy requires literals as written.
      !/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?:[:/]|$)/iu.test(value))
  )
    throw new BackendConfigError(
      "INVALID_OPTION",
      "plain-http registry origins must be loopback IP literals",
    );
  return url.origin;
}

function configuredRegistry(
  config: LinuxBackendOptions["registry"],
): Pick<DependencyPreparer, "registryIdentity" | "registryOrigins"> | undefined {
  if (config === undefined) return undefined;
  if (Object.values(config.auth).some((token) => token !== undefined && token !== ""))
    throw new BackendConfigError("INVALID_OPTION", "registry credentials are not supported in v1");
  if (Object.keys(config.scopes).some((scope) => !/^@[a-z0-9][a-z0-9._-]*$/u.test(scope)))
    throw new BackendConfigError("INVALID_OPTION", "Invalid registry scope");
  const origins = [config.default, ...Object.values(config.scopes)].map(publicRegistryOrigin);
  return {
    registryIdentity: registryIdentity(config),
    registryOrigins: Object.freeze([...new Set(origins)].sort()),
  };
}

function fillFailure(error: unknown, signal: AbortSignal, closed: boolean): FillOutcome {
  if (error instanceof Error && error.message.startsWith("slot must be retired:")) throw error;
  if (signal.aborted || closed) return stopped();
  return { ok: false, reason: "unavailable", detail: "Dependency fill unavailable" };
}

function stopped(): FillOutcome {
  return { ok: false, reason: "aborted", detail: "Dependency fill was aborted" };
}

interface PreparationLease {
  readonly assertOpen: () => void;
  readonly assertAvailable: () => void;
  readonly isCurrent: () => boolean;
}

export class LinuxDependencies {
  readonly retention: LinuxDependencyRetention | undefined;
  private readonly owner: string | undefined;
  private readonly cache: DependencyCache;
  private readonly registry: ReturnType<typeof configuredRegistry>;
  private readonly fetcher: DependencyFetcher | undefined;
  private readonly fetchUnit: FetchUnit | undefined;
  private readonly commands: DependencyHelperCommands;
  private readonly architectures = new Map<string, Promise<string>>();

  constructor(
    root: string,
    options: LinuxBackendOptions,
    storeIdentity: string,
    commands: DependencyHelperCommands & { readonly fetchEngine?: UnitEngine | undefined },
  ) {
    const cache = configuredCacheRoot(root, options);
    this.cache = new DependencyCache(
      root,
      cache,
      options.serviceUid,
      commands,
      dependencyCaps(options.dependencyCaps),
    );
    this.owner =
      options.dependencyRetention === undefined
        ? undefined
        : retentionOwnerId(options.dependencyRetention.id);
    this.retention =
      this.owner === undefined
        ? undefined
        : new LinuxRetention(
            this.cache,
            this.owner,
            options.serviceUid,
            () => unitsListed(commands),
            () => mountedSources(commands),
          );
    this.registry = configuredRegistry(options.registry);
    this.fetcher = options.dependencyFetcher;
    const settings = fetchSettings(options);
    if (this.fetcher === undefined && this.registry !== undefined && options.registry !== undefined)
      this.fetchUnit = new FetchUnit({
        ...settings,
        storeIdentity,
        commands,
        registry: options.registry,
        origins: this.registry.registryOrigins,
        cgroupParent: options.cgroupParentSlice,
        engine: commands.fetchEngine,
        serviceUid: options.serviceUid,
        sweepStaging: (): Promise<void> => this.cache.sweepStaging(),
        removeStage: (staging): Promise<void> => this.cache.removeStage(staging),
      });
    this.commands = commands;
  }

  reclaimOrphanedUnits(removeOrphan: OrphanFetchRemoval): Promise<void> {
    return sweepDependencyFetchContainers(this.commands, removeOrphan);
  }

  attach(
    lifecycle: ContainerLifecycle,
    args: CreateUnitArgs,
    workspace: string,
    generation: symbol,
    assertAvailable: () => void,
  ): { dependencies?: (assertOpen: () => void) => DependencyPreparer } {
    const registry = this.registry;
    if (registry === undefined) return {};
    const isCurrent = (): boolean => lifecycle.isCurrentGeneration(args.leaseId, generation);
    return {
      dependencies: (assertHandleOpen): DependencyPreparer => {
        const assertOpen = (): void => {
          assertHandleOpen();
          if (!isCurrent()) throw new Error("isolation lease is closed");
        };
        return this.preparer(registry, lifecycle, args, workspace, {
          assertOpen,
          assertAvailable,
          isCurrent,
        });
      },
    };
  }

  private preparer(
    registry: NonNullable<ReturnType<typeof configuredRegistry>>,
    lifecycle: ContainerLifecycle,
    args: CreateUnitArgs,
    workspace: string,
    lease: PreparationLease,
  ): DependencyPreparer {
    const { assertOpen, assertAvailable } = lease;
    let arch: string | undefined;
    const digest = args.image.slice(args.image.lastIndexOf("@") + 1);
    const exposure = lifecycle.dependencyExposureControls;
    return {
      ...registry,
      ...dependencyExposure(exposure, this.commands, this.cache, args, workspace, lease),
      fetchPermitted: this.fetcher !== undefined || this.fetchUnit !== undefined,
      get platform(): DependencyPreparer["platform"] {
        if (arch === undefined) throw new Error("Dependency image architecture is unknown");
        return { imageDigest: digest, os: "linux", arch };
      },
      readInputs: async (signal): Promise<DependencyInputs> => {
        assertOpen();
        assertAvailable();
        signal.throwIfAborted();
        arch = await this.architecture(args.image);
        assertOpen();
        assertAvailable();
        signal.throwIfAborted();
        const result = await runDependencyHelper(this.commands, "inputs", [workspace], { signal });
        assertOpen();
        if (result.code !== dependencyExit.ok) throw new Error("Dependency inputs unavailable");
        return await decodeDependencyInputs(result.stdout, () => {
          signal.throwIfAborted();
          assertOpen();
        });
      },
      checkEntry: async (t, hash, depth): Promise<EntryCheck> => {
        assertOpen();
        const entry = await this.cache.checkEntry(t, hash, depth, assertOpen);
        assertOpen();
        return entry;
      },
      discard: async (t): Promise<void> => {
        assertOpen();
        await this.cache.discard(t, assertOpen);
        assertOpen();
      },
      fill: async (tuple, inputs, signal): Promise<FillOutcome> => {
        assertOpen();
        if (!exposure.suspended.has(args.leaseId) || exposure.teardown.busy(args.leaseId))
          return { ok: false, reason: "unavailable", detail: "lease not suspended" };
        lifecycle.assertDependencyLease(args.leaseId);
        return await this.fill(lifecycle, { ...args, tuple, inputs, signal }, lease);
      },
    };
  }

  private architecture(image: string): Promise<string> {
    let arch = this.architectures.get(image);
    if (arch === undefined) {
      arch = this.inspectArchitecture(image).catch((error: unknown) => {
        this.architectures.delete(image);
        throw error;
      });
      this.architectures.set(image, arch);
    }
    return arch;
  }

  private async inspectArchitecture(image: string): Promise<string> {
    const result = await this.commands.run(
      this.commands.base(["image", "inspect", "--format", "{{.Architecture}}", image], {
        outputMaxBytes: 4096,
      }),
    );
    const arch = text(result.stdout).replace(/\r?\n$/u, "");
    if (
      result.code !== 0 ||
      result.timedOut ||
      result.outputLimitReached ||
      !/^[a-z0-9_]{1,32}$/u.test(arch)
    )
      throw new Error("Dependency image architecture unavailable");
    return arch;
  }

  private async fill(
    lifecycle: ContainerLifecycle,
    args: Omit<DependencyFetchRequest, "staging">,
    lease: PreparationLease,
  ): Promise<FillOutcome> {
    const { signal, inputs, tuple, leaseId } = args;
    const assertFill = (): void => {
      signal.throwIfAborted();
      lease.assertOpen();
      if (!lifecycle.fetchOpen(leaseId)) throw new Error("lease not suspended");
    };
    let staging: string | undefined;
    let cleanupStage = true;
    try {
      assertFill();
      await this.fetchUnit?.ready(lifecycle);
      assertFill();
      await this.cache.assertUsable(tuple);
      assertFill();
      staging = await this.cache.stage(assertFill);
      assertFill();
      const paths = await stageInputs(staging, inputs, assertFill);
      assertFill();
      const outcome = await this.fetch({ ...args, staging }, lifecycle, lease.isCurrent);
      signal.throwIfAborted();
      if (!outcome.ok) return outcome;
      assertFill();
      const result = await this.cache.publish(
        tuple,
        staging,
        paths,
        inputs.members.map(({ path }) => path),
        signal,
        assertFill,
      );
      cleanupStage = !result.ok;
      // The entry is in place, so it is reported even if the lease ended while it was published:
      // the caller records it before it looks at the lease.
      if (result.ok) return await this.published(tuple, result);
      assertFill();
      return result;
    } catch (error) {
      if (error instanceof FetchRemovalUnproven) cleanupStage = false;
      return fillFailure(error, signal, !lease.isCurrent());
    } finally {
      if (cleanupStage && staging !== undefined) await this.cache.cleanupStage(staging);
    }
  }

  /** An entry the cache cannot name stays unretained, so collection never reaches it. */
  private async published(
    tuple: CacheTuple,
    result: Extract<FillOutcome, { ok: true }>,
  ): Promise<FillOutcome> {
    if (this.owner === undefined) return result;
    // The entry is already published, so a failure to name it leaves the fill successful.
    const generation = await this.cache
      .generation(tuple, result.manifestSha256)
      .catch(() => undefined);
    return generation === undefined
      ? result
      : { ...result, publication: { owner: this.owner, generation } };
  }

  private async fetch(
    request: DependencyFetchRequest,
    lifecycle: ContainerLifecycle,
    isCurrent: () => boolean,
  ): Promise<DependencyFetchOutcome> {
    if (this.fetcher !== undefined) return await this.fetcher(request);
    return (await this.fetchUnit?.fetch(request, lifecycle, isCurrent)) ?? fetchUnavailable;
  }
}
