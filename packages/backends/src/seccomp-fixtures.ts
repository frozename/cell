import checkBuild from "../fixtures/seccomp/check-build.json" with { type: "json" };
import terminal from "../fixtures/seccomp/terminal.json" with { type: "json" };

/**
 * The seccomp profile documents the Linux backend ships, by profile name. They are data files
 * under the package's fixtures so that a reviewer reads, and a snapshot carries, the exact JSON
 * Podman is given; `fixtures/seccomp/NOTICE` states their origin and licence.
 */
export const SECCOMP_PROFILE_DOCUMENTS: Readonly<Record<"check-build" | "terminal", unknown>> = {
  "check-build": checkBuild,
  terminal,
};
