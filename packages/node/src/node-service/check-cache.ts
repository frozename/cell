import type {
  ActionToolchain,
  CheckCacheOptions,
  InspectionSlot,
  ShadowOutcome,
} from "@cell/executor";

import { CheckResultCache } from "@cell/executor";
import { z } from "zod";

import type { ControlUnitLease } from "../control-plane/types.js";
import type { NodeServiceDependencies } from "./types.js";

import { invalidConfiguration } from "../node-service-error.js";

const limit = z.int().positive();
// Only shadow: serving cached results waits for the shadow evidence to be signed off (#134).
const CheckCacheConfigSchema = z.strictObject({
  mode: z.literal("shadow"),
  maxEntries: limit,
  maxBytes: limit,
});

export function parseCheckCache(value: unknown): CheckResultCache | undefined {
  if (value === undefined) return undefined;
  const config = CheckCacheConfigSchema.safeParse(value);
  if (!config.success) throw invalidConfiguration("Invalid check cache configuration");
  return new CheckResultCache(config.data);
}

/** The node's one cache, shared by its check leases, and where their comparisons are counted. */
export interface NodeCheckCache {
  readonly cache: CheckResultCache;
  readonly onShadow: (outcome: ShadowOutcome) => void;
}

// An image reports its architecture by its Go name; a host report may use the runtime's or the
// kernel's name for the same machine.
const GO_ARCH: Readonly<Record<string, string>> = {
  aarch64: "arm64",
  x64: "amd64",
  x86_64: "amd64",
};

// Everything here is what the node was configured with, never what the unit says of itself: the
// cache compares the two and shadows nothing when they disagree.
function configuredToolchain(
  deps: NodeServiceDependencies,
  { flavour, class: classId }: ControlUnitLease,
  image: string | undefined,
): ActionToolchain | undefined {
  const imageDigest = /@(sha256:[0-9a-f]{64})$/.exec(image ?? "")?.[1];
  if (imageDigest === undefined) return undefined;
  const { os, arch } = deps.hostReport();
  return {
    bun: deps.describeDataPlane(flavour, classId).toolchains.bun.toSorted().join(","),
    imageDigest,
    os,
    arch: GO_ARCH[arch] ?? arch,
  };
}

/** The shadow cache options for one lease; none when it is off or the image is not digest-pinned. */
export function leaseCheckCache(
  deps: NodeServiceDependencies,
  shared: NodeCheckCache | undefined,
  lease: ControlUnitLease,
  image: string | undefined,
  inspectionSlot: InspectionSlot,
): { readonly checkCache?: CheckCacheOptions } {
  if (shared === undefined || lease.kind !== "check") return {};
  const toolchain = configuredToolchain(deps, lease, image);
  if (toolchain === undefined) return {};
  return {
    checkCache: { ...shared, mode: "shadow", toolchain, scope: lease.client, inspectionSlot },
  };
}
