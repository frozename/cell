import { join } from "node:path";
import { pid } from "node:process";

/** The id source of the harness gives this id; a probe unit is named after it and its process. */
export const PROBE_ID = "fake-probe";
const UNIT_ID = `p${String(pid)}-${PROBE_ID}`;
export const PROBE_UNIT = `cell.probe-${UNIT_ID}`;
export const PROBE_WORKSPACE = `probe-${UNIT_ID}`;

export type BadInspection =
  | "caps"
  | "capeff"
  | "dependency-rw"
  | "extra-mount"
  | "memory"
  | "network"
  | "pids"
  | "readonly"
  | "runtime"
  | "seccomp-absent"
  | "seccomp-extra"
  | "seccomp-other"
  | "security-opt-substring"
  | "tmpfs-option"
  | "user";

/** Stands in the inspection for the seccomp option the latest create was given, if any. */
export const CREATED_SECCOMP = "@created-seccomp@";
/** Stands in the inspection for the runtime the latest create named, or the fake default crun. */
export const CREATED_RUNTIME = "@created-runtime@";

/**
 * The probe unit as the fake podman inspects it. Like Podman, the fake reports the seccomp option
 * and the OCI runtime a unit was created with: the two placeholders are filled in by the fake from
 * what its latest create recorded, unless `bad` asks for an inspection that disagrees with it.
 */
function fakeInspection(
  bad: BadInspection | undefined,
  root: string,
  canonicalRoot: string,
): string {
  const inspection = JSON.stringify([
    {
      OCIRuntime: bad === "runtime" ? "runc" : CREATED_RUNTIME,
      Config: { User: bad === "user" ? "0:0" : "1000:1000" },
      EffectiveCaps: bad === "capeff" ? ["CAP_CHOWN"] : null,
      Mounts: [
        {
          Type: "bind",
          Source: join(canonicalRoot, "workspaces", PROBE_WORKSPACE),
          Destination: "/workspace",
          RW: true,
          Options: ["nosuid", "nodev", "rbind"],
        },
        {
          Type: "bind",
          Source: join(canonicalRoot, "dependencies"),
          Destination: "/workspace/node_modules",
          RW: bad === "dependency-rw",
          // Real Podman 4.9.3 output: read-only shows as RW:false, and tmpfs mounts are absent here.
          Options: ["nosuid", "nodev", "rbind"],
        },
        // The sandbox tmpfs mounts are the unit's two named tmpfs volumes; real Podman 4.9.3 lists
        // them with the volume's _data path as Source and the processed --mount options.
        ...[
          ["/tmp", "tmp"],
          ["/home/sandbox", "home"],
        ].map(([destination, suffix]) => ({
          Type: "volume",
          Name: `${PROBE_UNIT}-${String(suffix)}`,
          Source: join(
            root,
            "podman",
            "root",
            "volumes",
            `${PROBE_UNIT}-${String(suffix)}`,
            "_data",
          ),
          Destination: destination,
          Driver: "local",
          RW: true,
          Options: [
            ...(bad === "tmpfs-option" && destination === "/tmp" ? [] : ["noexec"]),
            "nosuid",
            "nodev",
            "U",
            "rbind",
          ],
        })),
        ...(bad === "extra-mount"
          ? [{ Type: "bind", Source: "/unexpected", Destination: "/unexpected", RW: true }]
          : []),
      ],
      HostConfig: {
        Binds: [
          `${join(root, "workspaces", PROBE_WORKSPACE)}:/workspace:U,nosuid,nodev`,
          `${join(root, "dependencies")}:` +
            `/workspace/node_modules:${bad === "dependency-rw" ? "rw" : "ro"},nosuid,nodev`,
          `${PROBE_UNIT}-tmp:/tmp:rw,noexec,nosuid,nodev,U,rprivate,rbind`,
          `${PROBE_UNIT}-home:/home/sandbox:rw,noexec,nosuid,nodev,U,rprivate,rbind`,
        ],
        Tmpfs: {},
        CapDrop: [
          ...(bad === "caps" ? [] : ["CAP_AUDIT_WRITE"]),
          "CAP_CHOWN",
          "CAP_DAC_OVERRIDE",
          "CAP_FOWNER",
          "CAP_FSETID",
          "CAP_KILL",
          "CAP_MKNOD",
          "CAP_NET_BIND_SERVICE",
          "CAP_NET_RAW",
          "CAP_SETFCAP",
          "CAP_SETGID",
          "CAP_SETPCAP",
          "CAP_SETUID",
          "CAP_SYS_CHROOT",
        ],
        NetworkMode: bad === "network" ? "bridge" : "none",
        UsernsMode: "private",
        Privileged: false,
        SecurityOpt: [
          bad === "security-opt-substring" ? "prefix-no-new-privileges" : "no-new-privileges",
          ...(bad === "seccomp-other" || bad === "seccomp-extra"
            ? ["seccomp=/elsewhere/profile.json"]
            : []),
          ...(bad === "seccomp-absent" || bad === "seccomp-other" ? [] : [CREATED_SECCOMP]),
        ],
        ReadonlyRootfs: bad !== "readonly",
        Memory: bad === "memory" ? 1073741823 : 1073741824,
        PidsLimit: bad === "pids" ? 31 : 32,
        NanoCpus: 1000000000,
      },
    },
  ]);
  // The seccomp placeholder stands for a whole optional array element, its comma included.
  return inspection.replace(`,"${CREATED_SECCOMP}"`, CREATED_SECCOMP);
}

/**
 * The shell that prints an inspection with its placeholders filled in from the `created-seccomp`
 * and `created-runtime` files a fake create writes under the root.
 */
function printInspection(inspection: string, root: string): string {
  // Each placeholder leaves the single-quoted inspection for one double-quoted expansion.
  const filled = inspection
    .replace(CREATED_SECCOMP, () => `'"\${fake_seccomp:+,\\"$fake_seccomp\\"}"'`)
    .replace(CREATED_RUNTIME, () => `'"\${fake_runtime:-crun}"'`);
  const read = (name: string): string =>
    `fake_${name}=; [ ! -f '${root}/created-${name}' ] || read -r fake_${name} < '${root}/created-${name}'`;
  return `${read("seccomp")}; ${read("runtime")}; printf '%s' '${filled}'`;
}

/** The shell with which the fake podman answers an inspect of the probe unit. */
export function inspectionCommand(
  bad: BadInspection | undefined,
  root: string,
  canonicalRoot: string,
): string {
  return printInspection(fakeInspection(bad, root, canonicalRoot), root);
}

/**
 * The shell a fake create runs first: it records the runtime and the seccomp option the create
 * was given, each empty when it was given none. `fake_runtime_arg` is set where the fake strips
 * a leading `--runtime` option.
 */
export function recordCreate(root: string): string {
  const seccomp = `'${root}/created-seccomp'`;
  return [
    `printf '%s' "$fake_runtime_arg" > '${root}/created-runtime'; : > ${seccomp}`,
    `for create_arg in "$@"; do case "$create_arg" in --security-opt=seccomp=*) printf '%s' "\${create_arg#--security-opt=}" > ${seccomp} ;; esac; done`,
  ].join("\n");
}
