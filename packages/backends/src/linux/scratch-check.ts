import type { Resources } from "@cell/contract";

import {
  probeTmpfsInodesReason,
  probeTmpfsMountsReason,
  probeTmpfsSizesReason,
} from "./probe-checks.js";

/** The argv[0] the in-unit scratch check runs under, so a process listing names it. */
export const SCRATCH_CHECK_NAME = "cell-scratch-check";

/**
 * How a scratch check ended. A failed check carries why the mounts could not be proven; a
 * superseded one reached no verdict, because a later start replaced it or its unit is being
 * removed.
 */
export type ScratchOutcome =
  | { readonly outcome: "ok" }
  | { readonly outcome: "failed"; readonly reason: string }
  | { readonly outcome: "superseded" };

const SECTION = "cell-scratch-section";

/**
 * One shell run that prints, in order, the unit's mountinfo, `df -B1` and `df -i` for both sandbox
 * mounts, and the `stat` mode and owner of each root, separated by a marker line. Every step must
 * succeed for the next to run, so a missing tool or mount ends the run with a nonzero status.
 */
const SCRATCH_CHECK_SCRIPT = [
  "/bin/cat /proc/self/mountinfo",
  `echo ${SECTION}`,
  "df -B1 /tmp /home/sandbox",
  `echo ${SECTION}`,
  "df -i /tmp /home/sandbox",
  `echo ${SECTION}`,
  "stat -c '%n %a %u %g' /tmp /home/sandbox",
].join(" && ");

/** The `podman exec` argv that reads the unit's scratch mounts in one exec. */
export function scratchCheckArgv(container: string): string[] {
  return ["exec", container, "/bin/sh", "-c", SCRATCH_CHECK_SCRIPT, SCRATCH_CHECK_NAME];
}

/**
 * Why the unit's /tmp and /home/sandbox cannot be served, or undefined when both are what the
 * backend asked for. It reuses the probe's checks: each mount must be a tmpfs mounted
 * rw,noexec,nosuid,nodev with the sandbox owner on its root, df -B1 must report the page-aligned
 * size split (within the probe's one-page slack) when the lease sets diskGiB, and df -i must report
 * exactly the inode split when the lease sets inodes. A volume Podman failed to mount as tmpfs
 * binds its host directory instead, which fails the mount type check whatever its contents.
 */
export function scratchCheckReason(output: string, limits: Resources): string | undefined {
  const sections = output.split(`\n${SECTION}\n`);
  if (sections.length !== 4) return "scratch check output is incomplete";
  const [mountinfo = "", sizes = "", inodes = "", stats = ""] = sections;
  return (
    probeTmpfsMountsReason(mountinfo, stats) ??
    probeTmpfsSizesReason(sizes, limits) ??
    probeTmpfsInodesReason(inodes, limits)
  );
}
