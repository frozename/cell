import { OpaqueCursor, type Resources } from "@cell/contract";
import { isAbsolute, join, relative, sep } from "node:path";

import { probeMountsReason } from "./paths.js";
import { type Inspection, probeConfigurationReason, probeResourceReason } from "./probe-checks.js";

export interface PodmanInfo {
  readonly host?: {
    readonly security?: { readonly rootless?: boolean };
    readonly cgroupManager?: string;
    readonly cgroupVersion?: string;
    readonly cgroupControllers?: readonly string[];
  };
  readonly store?: { readonly graphRoot?: string; readonly runRoot?: string };
}

export function text(value: Uint8Array): string {
  return new TextDecoder().decode(value);
}

export async function realPath(path: string): Promise<string> {
  const child = Bun.spawn({
    cmd: ["/bin/sh", "-c", 'cd "$1" && pwd -P', "cell-realpath", path],
    env: { PATH: "/usr/bin:/bin" },
    stdout: "pipe",
    stderr: "ignore",
  });
  const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (code !== 0) throw new Error("probe mount source could not be resolved");
  return output.endsWith("\n") ? output.slice(0, -1) : output;
}

export async function makeWorkspaceDirectory(path: string): Promise<void> {
  const created = await Bun.spawn({
    cmd: ["/bin/mkdir", path],
    env: { PATH: "/usr/bin:/bin" },
    stdout: "ignore",
    stderr: "ignore",
  }).exited;
  if (created !== 0) throw new Error("workspace directory could not be created");
}

// Lease and invocation ids share one rule: printable ASCII, safe for argv and /proc matching.
const SAFE_ID = /^[A-Za-z0-9_-]+$/u;
export const LEASE_UNIT_PREFIX = "cell-";
export const FETCH_UNIT_PREFIX = "cell.fetch-";
export const PROBE_UNIT_PREFIX = "cell.probe-";

/** Begins the name of a probe's workspace directory, which lies beside those of leases and slots. */
export const PROBE_WORKSPACE_PREFIX = "probe-";
/** The id of a probe unit records its host process, so a sweep can tell owners apart. */
export const OWNED_PROBE_ID = /^p([1-9][0-9]{0,9})-[A-Za-z0-9_-]+$/u;

/**
 * Whether a sweep may take a workspace of this name for one that an ended process left. No lease
 * and no slot may use such a name.
 */
export function isProbeWorkspaceName(name: string): boolean {
  return (
    name.startsWith(PROBE_WORKSPACE_PREFIX) &&
    OWNED_PROBE_ID.test(name.slice(PROBE_WORKSPACE_PREFIX.length))
  );
}

export function safeLeaseName(leaseId: string): string {
  if (!isSafeId(leaseId) || isProbeWorkspaceName(leaseId)) throw new Error("invalid lease id");
  return LEASE_UNIT_PREFIX + leaseId;
}

export function leaseIdFromUnitName(name: string): string | undefined {
  if (!name.startsWith(LEASE_UNIT_PREFIX)) return undefined;
  const id = name.slice(LEASE_UNIT_PREFIX.length);
  return isSafeId(id) ? id : undefined;
}

export function leaseIdFromFetchUnitName(name: string): string | undefined {
  if (!name.startsWith(FETCH_UNIT_PREFIX)) return undefined;
  const id = name.slice(FETCH_UNIT_PREFIX.length);
  return isSafeId(id) ? id : undefined;
}

export function probeUnitName(probeId: string): string {
  return PROBE_UNIT_PREFIX + probeId;
}

export function isSafeId(id: string): boolean {
  return SAFE_ID.test(id);
}

export function assertValidExecId(execId: string): void {
  if (!OpaqueCursor.safeParse(execId).success) throw new Error("invalid exec id");
}

export function confinedPath(path: string, root: string): boolean {
  if (!isAbsolute(path) || path.includes(":") || path.includes(",") || path.includes("\0"))
    return false;
  const segments = path.slice(1).split(sep);
  if (segments.some((part) => part === ".." || part === "." || part === "")) return false;
  const pathRelative = relative(root, path);
  return (
    pathRelative !== "" &&
    pathRelative !== ".." &&
    !pathRelative.startsWith(`..${sep}`) &&
    !isAbsolute(pathRelative)
  );
}

function isSlotWorkspace(leaf: string): boolean {
  const [slot, name] = leaf.split(sep);
  return (
    name === "workspace" &&
    slot !== undefined &&
    isSafeId(slot) &&
    !slot.startsWith(".") &&
    slot !== ".stage"
  );
}

/**
 * Validates a configured lease workspace path. The legacy layout is exactly
 * `<root>/<leaseId>`; the slot layout is `<root>/<slot>/workspace`, whose slot the caller proves
 * against the persisted binding.
 */
export async function confinedWorkspace(
  path: string,
  root: string,
  leaseId: string,
  slotLayout = false,
): Promise<string> {
  const invalid =
    "lease workspace root must be an existing direct child of the configured workspaces root";
  if (!confinedPath(path, root)) throw new Error(invalid);
  let workspace: string;
  let realRoot: string;
  try {
    [workspace, realRoot] = await Promise.all([realPath(path), realPath(root)]);
  } catch {
    throw new Error(invalid);
  }
  // A nested mount could expose another lease's staging sibling.
  const leaf = relative(realRoot, workspace);
  if (!confinedPath(workspace, realRoot)) throw new Error(invalid);
  if (!slotLayout) {
    if (leaf.includes(sep) || leaf === ".stage") throw new Error(invalid);
    if (workspace !== join(realRoot, leaseId))
      throw new Error("lease workspace root must match the lease ID");
    return workspace;
  }
  if (!isSlotWorkspace(leaf)) throw new Error(invalid);
  return workspace;
}

export function safeVolumeSource(path: string): boolean {
  return (
    isAbsolute(path) &&
    !path.includes(":") &&
    !path.includes(",") &&
    !path
      .slice(1)
      .split(sep)
      .some((part) => part === ".." || part === "." || part === "")
  );
}

export function runtimeUnavailableReason(
  info: PodmanInfo,
  storageRoot: string,
  runRoot: string,
): string | undefined {
  if (info.host?.security?.rootless !== true) return "Podman is not running rootless";
  if (info.host.cgroupManager !== "systemd") return "Podman requires the systemd cgroup manager";
  if (info.host.cgroupVersion !== "v2") return "Podman requires cgroup v2";
  const controllers = new Set(info.host.cgroupControllers ?? []);
  const missingControllers = ["memory", "pids", "cpu"].filter(
    (controller) => !controllers.has(controller),
  );
  if (missingControllers.length > 0)
    return `Podman cgroup v2 controllers are not delegated: ${missingControllers.join(", ")}`;
  if (info.store?.graphRoot !== storageRoot || info.store.runRoot !== runRoot)
    return "Podman is using an unexpected storage root";
  return undefined;
}

/** A systemd slice unit name (for example `cell.slice`), the only cgroup parent shape the backend accepts. */
export function isSystemdSliceName(value: string): boolean {
  return /^[A-Za-z0-9_-]+\.slice$/.test(value);
}

export function isDigestImage(image: string | undefined): image is string {
  return image !== undefined && !image.startsWith("-") && /^.+@sha256:[a-f0-9]{64}$/.test(image);
}

export function probeStaticInspectionReason(
  values: readonly Inspection[],
  limits: Resources,
  workspaceRealpath: string,
  dependenciesRealpath: string,
): string | undefined {
  const configurationProblem = probeConfigurationReason(values);
  if (configurationProblem !== undefined) return configurationProblem;
  const mountProblem = probeMountsReason(values[0], workspaceRealpath, dependenciesRealpath);
  if (mountProblem !== undefined) return mountProblem;
  return probeResourceReason(values[0]?.HostConfig, limits);
}

/** The image of a lease that names none. */
export function soleImage(images: ReadonlySet<string>): string {
  const [image] = images;
  if (images.size !== 1 || image === undefined)
    throw new Error(
      "createLease requires an explicit image unless exactly one image is allowlisted",
    );
  return image;
}
