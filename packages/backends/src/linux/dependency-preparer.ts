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
import type { CreateUnitArgs, LinuxBackendOptions } from "./types.js";

import { configuredCacheRoot, DependencyCache, stageInputs } from "./dependency-cache.js";
import { dependencyExposure } from "./dependency-exposure.js";
import { type DependencyCommands, runDependencyHelper } from "./dependency-helper-process.js";
import { dependencyExit } from "./dependency-helper.js";
import { decodeDependencyInputs } from "./dependency-inputs.js";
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

const notImplemented: FillOutcome = {
  ok: false,
  reason: "unavailable",
  detail: "fetch unit not implemented",
};

function configuredRegistry(
  config: LinuxBackendOptions["registry"],
): Pick<DependencyPreparer, "registryIdentity" | "registryOrigins"> | undefined {
  if (config === undefined) return undefined;
  if (Object.values(config.auth).some((token) => token !== undefined && token !== ""))
    throw new Error("registry credentials are not supported in v1");
  return {
    registryIdentity: registryIdentity(config),
    registryOrigins: [
      ...new Set(
        [config.default, ...Object.values(config.scopes)].map((url) => new URL(url).origin),
      ),
    ].sort(),
  };
}

function stopped(): FillOutcome {
  return { ok: false, reason: "aborted", detail: "Dependency fill was aborted" };
}

export class LinuxDependencies {
  private readonly cache: DependencyCache;
  private readonly registry: ReturnType<typeof configuredRegistry>;
  private readonly fetcher: DependencyFetcher | undefined;
  private readonly commands: DependencyCommands;
  private readonly architectures = new Map<string, Promise<string>>();

  constructor(root: string, options: LinuxBackendOptions, commands: DependencyCommands) {
    const cache = configuredCacheRoot(root, options);
    this.cache = new DependencyCache(root, cache, options.serviceUid, commands);
    this.registry = configuredRegistry(options.registry);
    this.fetcher = options.dependencyFetcher;
    this.commands = commands;
  }

  attach(
    lifecycle: ContainerLifecycle,
    args: CreateUnitArgs,
    workspace: string,
    assertAvailable: () => void,
  ): { dependencies?: (assertOpen: () => void) => DependencyPreparer } {
    const registry = this.registry;
    if (registry === undefined) return {};
    return {
      dependencies: (assertOpen) =>
        this.preparer(registry, lifecycle, args, workspace, assertOpen, assertAvailable),
    };
  }

  private preparer(
    registry: NonNullable<ReturnType<typeof configuredRegistry>>,
    lifecycle: ContainerLifecycle,
    args: CreateUnitArgs,
    workspace: string,
    assertOpen: () => void,
    assertAvailable: () => void,
  ): DependencyPreparer {
    let arch: string | undefined;
    const digest = args.image.slice(args.image.lastIndexOf("@") + 1);
    const exposure = lifecycle.dependencyExposureControls;
    return {
      ...registry,
      ...dependencyExposure(exposure, this.commands, this.cache, args, workspace, assertOpen),
      fetchPermitted: this.fetcher !== undefined,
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
        if (result.code !== dependencyExit.ok) throw new Error("Dependency inputs unavailable");
        return decodeDependencyInputs(result.stdout);
      },
      checkEntry: async (t, hash, depth): Promise<EntryCheck> => {
        assertOpen();
        return await this.cache.checkEntry(t, hash, depth);
      },
      discard: async (t): Promise<void> => {
        assertOpen();
        await this.cache.discard(t);
      },
      fill: async (tuple, inputs, signal): Promise<FillOutcome> => {
        assertOpen();
        if (!exposure.suspended.has(args.leaseId) || exposure.teardown.busy(args.leaseId))
          return { ok: false, reason: "unavailable", detail: "lease not suspended" };
        lifecycle.assertDependencyLease(args.leaseId);
        return await this.fill(args, tuple, inputs, signal);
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
    args: CreateUnitArgs,
    tuple: CacheTuple,
    inputs: ValidatedInputs,
    signal: AbortSignal,
  ): Promise<FillOutcome> {
    const fetcher = this.fetcher;
    if (fetcher === undefined) return notImplemented;
    let staging: string | undefined;
    let published = false;
    try {
      signal.throwIfAborted();
      staging = await this.cache.stage();
      const paths = await stageInputs(staging, inputs);
      signal.throwIfAborted();
      const outcome = await fetcher({ ...args, tuple, inputs, signal, staging });
      signal.throwIfAborted();
      if (!outcome.ok) return outcome;
      const result = await this.cache.publish(
        tuple,
        staging,
        paths,
        inputs.members.map(({ path }) => path),
        signal,
      );
      published = result.ok;
      return result;
    } catch (error) {
      if (signal.aborted) return stopped();
      if (error instanceof Error && error.message.startsWith("slot must be retired:")) throw error;
      return { ok: false, reason: "unavailable", detail: "Dependency fill unavailable" };
    } finally {
      if (!published && staging !== undefined) await this.cache.cleanupStage(staging);
    }
  }
}
