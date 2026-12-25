import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

interface SeccompArg {
  readonly index: number;
  readonly value: number;
  readonly valueTwo: number;
  readonly op: string;
}

interface SeccompFilter {
  readonly caps?: readonly string[];
  readonly arches?: readonly string[];
}

export interface SeccompRule {
  readonly names: readonly string[];
  readonly action: string;
  readonly args: readonly SeccompArg[] | null;
  readonly comment: string;
  readonly includes: SeccompFilter;
  readonly excludes: SeccompFilter;
  readonly errnoRet?: number;
}

export interface SeccompProfile {
  readonly defaultAction: string;
  readonly defaultErrnoRet: number;
  readonly defaultErrno: string;
  readonly archMap: readonly unknown[];
  readonly syscalls: readonly SeccompRule[];
}

export type ProfileName = "check-build" | "terminal";

export const PROFILE_NAMES: readonly ProfileName[] = ["check-build", "terminal"];

/**
 * The documented baseline: `pkg/seccomp/seccomp.json` of containers/common v0.57.4, the default
 * profile Podman 4.9 loads on Ubuntu 24.04, kept byte for byte.
 */
const BASELINE = new URL(
  "../../fixtures/seccomp/baseline/containers-common-0.57.4.json",
  import.meta.url,
);

export async function baselineText(): Promise<string> {
  return await readFile(fileURLToPath(BASELINE), "utf8");
}

export async function baseline(): Promise<SeccompProfile> {
  return JSON.parse(await baselineText()) as SeccompProfile;
}

/** A shipped profile as the repository holds it, or undefined when it is not shipped. */
export async function shippedProfile(name: ProfileName): Promise<SeccompProfile | undefined> {
  const path = fileURLToPath(new URL(`../../fixtures/seccomp/${name}.json`, import.meta.url));
  const text = await readFile(path, "utf8").catch(() => undefined);
  return text === undefined ? undefined : (JSON.parse(text) as SeccompProfile);
}

/** The profile file the backend writes under its state root for a shipped profile. */
export function installedProfile(profile: SeccompProfile | undefined): {
  readonly content: string;
  readonly digest: string;
} {
  const content = `${JSON.stringify(profile)}\n`;
  return { content, digest: createHash("sha256").update(content).digest("hex").slice(0, 16) };
}

/** What a profile does with one syscall when a rule matches: its action, errno and conditions. */
export interface Verdict {
  readonly action: string;
  readonly errno: number | undefined;
  /** The argument conditions, empty for a rule that matches every call. */
  readonly args: string;
}

function applies(rule: SeccompRule, arch: string): boolean {
  // A unit holds no capability, so a rule that needs one never applies and a rule that a
  // capability switches off always does.
  if ((rule.includes.caps?.length ?? 0) > 0) return false;
  if (rule.includes.arches !== undefined && !rule.includes.arches.includes(arch)) return false;
  return rule.excludes.arches?.includes(arch) !== true;
}

function verdict(rule: SeccompRule): Verdict {
  const args = (rule.args ?? []).map(({ index, op, value, valueTwo }) =>
    [index, op, value, valueTwo].join(":"),
  );
  return {
    action: rule.action,
    errno: rule.action === "SCMP_ACT_ERRNO" ? rule.errnoRet : undefined,
    args: args.sort().join(","),
  };
}

export function verdictKey({ action, errno, args }: Verdict): string {
  return `${action}/${String(errno)}/${args}`;
}

/** Every verdict a profile holds per syscall, for a unit of one architecture with no capability. */
export function resolve(profile: SeccompProfile, arch: string): Map<string, Verdict[]> {
  const resolved = new Map<string, Verdict[]>();
  for (const rule of profile.syscalls) {
    if (!applies(rule, arch)) continue;
    for (const name of rule.names) {
      const verdicts = resolved.get(name) ?? [];
      const next = verdict(rule);
      if (!verdicts.some((seen) => verdictKey(seen) === verdictKey(next))) verdicts.push(next);
      resolved.set(name, verdicts);
    }
  }
  return resolved;
}

/** A resolution as sorted `syscall action/errno/args` lines, for comparing two of them. */
export function lines(resolved: ReadonlyMap<string, readonly Verdict[]>): string[] {
  return [...resolved]
    .flatMap(([name, verdicts]) => verdicts.map((entry) => `${name} ${verdictKey(entry)}`))
    .sort();
}

/** Every architecture a profile names in a rule condition, plus one that none of them names. */
export function architectures(profiles: readonly SeccompProfile[]): string[] {
  const named = profiles.flatMap((profile) =>
    profile.syscalls.flatMap((rule) => [
      ...(rule.includes.arches ?? []),
      ...(rule.excludes.arches ?? []),
    ]),
  );
  return [...new Set([...named, "riscv64"])].sort();
}
