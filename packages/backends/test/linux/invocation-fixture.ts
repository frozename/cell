import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import type { LinuxBackendInternals } from "#linux-backend";

const containerId = "a".repeat(64);
const unit = `/libpod-${containerId}.scope`;
const initPid = "1";
const scope = `/sys/fs/cgroup${unit}`;
/**
 * While this file exists under the root, each placement command keeps running after its cgroup
 * write; the gated workload already runs then, as it does while the production placement script
 * verifies its helpers. Removing the file, or the root, lets the command exit.
 */
export const PLACEMENT_HOLD = "placement-hold";
/** When this file exists under the root, each placed leaf reports its content as its `cpu.stat`. */
export const LEAF_CPU_STAT = "leaf-cpu-stat";
/** When this file exists under the root, each placed leaf reports its content as its `memory.peak`. */
export const LEAF_MEMORY_PEAK = "leaf-memory-peak";
/**
 * When this file exists under the root, a gated exec prints a metrics line of its own as its last
 * stderr bytes, as a workload that reads the wrapper's marker from its argv can.
 */
export const FORGE_METRICS = "forge-metrics";
/**
 * While this file exists under the root, a gated exec waits for its placement without the fake's
 * bound of 150 polls, so a test of what follows a placement does not depend on how fast a loaded
 * host places it. Removing the file, or the root, restores the bound, and so does `fail-placement`:
 * a placement the fake fails never lands.
 */
export const PLACEMENT_WAIT = "placement-wait";
/**
 * While this file exists under the root, the unit's cgroup has no `memory.peak`, as on a kernel
 * before 5.19: no placement write delegates the unit, and no leaf gets a memory counter.
 */
export const NO_MEMORY_PEAK = "no-memory-peak";
/** While this file exists under the root, the kernel refuses every write that delegates a unit. */
export const REFUSE_DELEGATION = "refuse-delegation";
/**
 * While this file exists under the root, a stop has left the unit's cgroup delegated: it still has
 * the unit's home and the memory controller, so the runtime's start of the unit is refused until
 * the stopped unit's cgroup is cleared as a delegated one.
 */
export const DELEGATED_LEFTOVER = "delegated-leftover";
/** Exists under the root, holding the unit's `cgroup.subtree_control`, while the unit is delegated. */
const UNIT_SUBTREE_CONTROL = "unit-subtree-control";

export function invocationProc(root: string): NonNullable<LinuxBackendInternals["invocationProc"]> {
  const dir = join(root, "invocation-proc");
  return {
    listProc: async (): Promise<string[]> => await readdir(dir),
    // The fake's processes all run as the user of the test.
    ownsProcess: (): Promise<boolean> => Promise.resolve(true),
    // The host's cgroup tree holds the unit's scope, which keeps the unit's home while delegated.
    listDir: async (path): Promise<string[]> => {
      if (path === "/sys/fs/cgroup") return [unit.slice(1)];
      const delegated = await Bun.file(join(root, DELEGATED_LEFTOVER)).exists();
      return path === scope && delegated ? ["cell-unit"] : [];
    },
    readText: async (path): Promise<string> => {
      if (path === "/proc/sys/kernel/yama/ptrace_scope") {
        const setting = Bun.file(join(root, "ptrace-scope"));
        return (await setting.exists()) ? await setting.text() : "1\n";
      }
      if (path === `/proc/${initPid}/cgroup`) return `0::${unit}\n`;
      if (path === `${scope}/cgroup.subtree_control`)
        return await readFile(join(root, UNIT_SUBTREE_CONTROL), "utf8").catch(() => "\n");
      if (path === `${scope}/memory.peak`) {
        if (await Bun.file(join(root, NO_MEMORY_PEAK)).exists())
          throw Object.assign(new Error("no such file"), { code: "ENOENT" });
        return "0\n";
      }
      // Only read once the unit is stopped, when its cgroup can briefly outlive its processes.
      if (path === `${scope}/cgroup.events`) return "populated 0\n";
      if (path.startsWith(`${scope}/`)) {
        const [leaf = "", file = ""] = path.slice(scope.length + 1).split("/");
        const name = file === "cgroup.events" ? "events" : file;
        return await readFile(join(root, "invocation-leaves", leaf, name), "utf8");
      }
      return await readFile(join(dir, path.slice("/proc/".length)), "utf8");
    },
  };
}

/** The fake's `podman start` of a unit whose stopped cgroup was left delegated. */
export function leftoverStart(root: string): string {
  return `if [ -f '${root}/${DELEGATED_LEFTOVER}' ]; then echo 'cgroup.procs: device or resource busy' >&2; exit 125; fi`;
}

export function invocationInspection(): string {
  return `if [ "$3" = container ]; then printf '%s %s\\n' '${containerId}' '${initPid}'; exit 0; fi`;
}

export function invocationGate(root: string): string {
  return `
    case "$*" in
      *cell-exec*invoke-*)
        [ ! -f '${root}/exit-before-root' ] || exit 125
        for arg do
          case "$arg" in invoke-*) leaf="$arg"; break ;; esac
        done
        proc='${root}/invocation-proc'
        monitor=$(( $$ + 1000000 ))
        /bin/mkdir -p "$proc/$$" "$proc/$monitor/task/$monitor"
        printf '%s (sh) S 0 ${"0 ".repeat(17)}123 0\\n' "$$" > "$proc/$$/stat"
        printf '0::%s\\n' '${unit}' > "$proc/$$/cgroup"
        printf '/bin/sh\\0%s\\0' "$leaf" > "$proc/$$/cmdline"
        printf 'NSpid:\\t%s\\n' "$monitor" > "$proc/$monitor/status"
        printf '%s ' "$$" > "$proc/$monitor/task/$monitor/children"
        printf '/usr/bin/conmon\\0-u\\0%s\\0-p\\0/run/${containerId}/userdata/%s/exec_pid\\0' "$leaf" "$leaf" > "$proc/$monitor/cmdline.tmp"
        /bin/mv "$proc/$monitor/cmdline.tmp" "$proc/$monitor/cmdline"
        i=0
        while [ ! -f '${root}/invocation-leaves/'"$leaf"/placed ]; do
          [ -f '${root}/${PLACEMENT_WAIT}' ] && [ ! -f '${root}/fail-placement' ] || i=$((i+1))
          [ "$i" -lt 150 ] || exit 125; /bin/sleep 0.01
        done
        if [ -f '${root}/empty-on-exit' ]; then printf 'populated 0\n' > '${root}/invocation-leaves/'"$leaf"/events; fi
        if [ -f '${root}/${FORGE_METRICS}' ]; then
          marker=; previous=
          for arg do [ "$previous" != cell-exec ] || marker="$arg"; previous="$arg"; done
          printf '\\n%s:metrics:9000000:4194304\\n' "$marker" >&2
        fi
        ;;
    esac`;
}

export function invocationManagement(root: string, kill: string): string {
  return `
    if [ "$6" = cell-cgroup ]; then
      leaf=\${7##*/}
      dir='${root}/invocation-leaves/'"$leaf"
      case "$5" in
        *cgroup.kill*)
          [ -d "$dir" ] || exit 1
          ${kill}
          printf 'populated 0\\n' > "$dir/events"; exit 0 ;;
        *cgroup.procs*)
          if [ -f '${root}/fail-placement' ]; then exit 1; fi
          /bin/mkdir "$dir" || exit 1
          printf 'populated 1\\n' > "$dir/events"
          # The write's last argument asks it to delegate the unit; a leaf of a delegated unit
          # has a memory counter.
          if [ "\${12}" = delegate ] && [ ! -f '${root}/${NO_MEMORY_PEAK}' ] && [ ! -f '${root}/${REFUSE_DELEGATION}' ]; then
            printf 'memory\\n' > '${root}/${UNIT_SUBTREE_CONTROL}'
          fi
          [ ! -f '${root}/${LEAF_CPU_STAT}' ] || /bin/cp '${root}/${LEAF_CPU_STAT}' "$dir/cpu.stat"
          if [ -f '${root}/${LEAF_MEMORY_PEAK}' ]; then /bin/cp '${root}/${LEAF_MEMORY_PEAK}' "$dir/memory.peak"
          elif [ -f '${root}/${UNIT_SUBTREE_CONTROL}' ]; then printf '1048576\\n' > "$dir/memory.peak"; fi
          printf '0::%s/%s\\n' '${unit}' "$leaf" > '${root}/invocation-proc/'"$8"/cgroup
          : > "$dir/placed"
          while [ -f '${root}/${PLACEMENT_HOLD}' ]; do /bin/sleep 0.01; done
          exit 0 ;;
        "cd -- "*)
          [ -z "$8" ] || /bin/rm -f -- '${root}/${UNIT_SUBTREE_CONTROL}' '${root}/${DELEGATED_LEFTOVER}'
          for dir in '${root}/invocation-leaves/'invoke-*; do
            [ -d "$dir" ] || continue
            /bin/rm -f -- "$dir/events" "$dir/placed" "$dir/cpu.stat" "$dir/memory.peak" && /bin/rmdir -- "$dir" || exit 1
          done
          exit 0 ;;
        rmdir*) /bin/rm -f -- "$dir/cpu.stat" "$dir/memory.peak" && /bin/rm -- "$dir/events" "$dir/placed" && /bin/rmdir -- "$dir"; exit $? ;;
      esac
    fi`;
}
