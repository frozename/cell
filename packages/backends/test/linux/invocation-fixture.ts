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
/**
 * While this file exists under the root, a gated exec waits for its placement without the fake's
 * bound of 150 polls, so a test of what follows a placement does not depend on how fast a loaded
 * host places it. Removing the file, or the root, restores the bound, and so does `fail-placement`:
 * a placement the fake fails never lands.
 */
export const PLACEMENT_WAIT = "placement-wait";

export function invocationProc(root: string): NonNullable<LinuxBackendInternals["invocationProc"]> {
  const dir = join(root, "invocation-proc");
  return {
    listProc: async (): Promise<string[]> => await readdir(dir),
    readText: async (path): Promise<string> => {
      if (path === "/proc/sys/kernel/yama/ptrace_scope") {
        const setting = Bun.file(join(root, "ptrace-scope"));
        return (await setting.exists()) ? await setting.text() : "1\n";
      }
      if (path === `/proc/${initPid}/cgroup`) return `0::${unit}\n`;
      // Only read once the unit is stopped, when its cgroup can briefly outlive its processes.
      if (path === `${scope}/cgroup.events`) return "populated 0\n";
      if (path.startsWith(`${scope}/`)) {
        const leaf = path.slice(scope.length + 1).split("/")[0] ?? "";
        return await readFile(join(root, "invocation-leaves", leaf, "events"), "utf8");
      }
      return await readFile(join(dir, path.slice("/proc/".length)), "utf8");
    },
  };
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
        ;;
    esac`;
}

export function invocationManagement(root: string, kill: string): string {
  return `
    if [ "$6" = cell-cgroup ]; then
      leaf=\${7##*/}
      dir='${root}/invocation-leaves/'"$leaf"
      case "$5" in
        *cgroup.procs*)
          if [ -f '${root}/fail-placement' ]; then exit 1; fi
          /bin/mkdir "$dir" || exit 1
          printf 'populated 1\\n' > "$dir/events"
          printf '0::%s/%s\\n' '${unit}' "$leaf" > '${root}/invocation-proc/'"$8"/cgroup
          : > "$dir/placed"
          while [ -f '${root}/${PLACEMENT_HOLD}' ]; do /bin/sleep 0.01; done
          exit 0 ;;
        *cgroup.kill*)
          [ -d "$dir" ] || exit 1
          ${kill}
          printf 'populated 0\\n' > "$dir/events"; exit 0 ;;
        "cd -- "*)
          for dir in '${root}/invocation-leaves/'invoke-*; do
            [ -d "$dir" ] || continue
            /bin/rm -f -- "$dir/events" "$dir/placed" && /bin/rmdir -- "$dir" || exit 1
          done
          exit 0 ;;
        rmdir*) /bin/rm -- "$dir/events" "$dir/placed" && /bin/rmdir -- "$dir"; exit $? ;;
      esac
    fi`;
}
