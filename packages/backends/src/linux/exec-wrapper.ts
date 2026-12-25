const DIRECT_LAUNCH =
  'exec 3<&0; "$@" <&3 3<&- 4<&- >"$directory/out" 2>"$directory/err" & child=$!';
// An asynchronous list without job control starts with SIGINT and SIGQUIT ignored, and an ignored
// disposition survives exec, so a SIGINT could never end the payload. Here the payload leads its own
// session and process group with both at their defaults instead: the signal verb then addresses
// exactly that group, apart from the wrapper and its relays, and a SIGINT death reports rc 130.
const SIGNALLABLE_LAUNCH = DIRECT_LAUNCH.replace(
  '"$@"',
  () => 'setsid env --default-signal=INT,QUIT -- "$@"',
);

/**
 * Lets output relays drain for at most ~200 ms after the primary exits: the poll waits in ~10 ms
 * steps and each `wait` reaps finished children, because kill -0 still reports an unreaped relay
 * as alive. Descendant output after the bound may be dropped; the wrapper marker only feeds a
 * diagnostic flag that sandboxed code can forge.
 */
export const EXEC_WRAPPER = [
  "marker=$1; leaf=$2; shift 2",
  // The cgroup namespace makes this path relative to the unit, with no release channel to spoof.
  // The host placement writer accounts for the sleep that may already be waiting in the unit.
  'if [ -n "$leaf" ]; then i=0; while :; do IFS= read -r line 2>/dev/null < /proc/self/cgroup || exit 125; [ "$line" != "0::/$leaf" ] || break; i=$((i+1)); [ "$i" -lt 500 ] || exit 125; sleep 0.01; done; fi',
  'directory=$(mktemp -d) || exit 125; trap \'rm -rf "$directory"\' EXIT; chmod 700 "$directory" || exit 125',
  'mkfifo "$directory/out" "$directory/err" || exit 125',
  'cat "$directory/out" & out_relay=$!',
  'cat "$directory/err" >&2 & err_relay=$!',
  // The CPU and memory readings below cover the whole unit, and the workload can print the metrics
  // line itself. For a placed exec the backend replaces the CPU reading with the host's read of
  // its leaf, and the memory reading as well where the memory peak option is on.
  'cpu_before=0; while IFS=" " read -r key value; do if [ "$key" = usage_usec ]; then cpu_before=$value; fi; done 2>/dev/null < /sys/fs/cgroup/cpu.stat || cpu_before=0',
  // A failed redirection on `exec` ends a POSIX shell such as dash, so probe the open in a subshell
  // first; the reset write's error must not reach the invocation's stderr.
  "peak_reset=0; if (: <> /sys/fs/cgroup/memory.peak) 2>/dev/null; then exec 4<> /sys/fs/cgroup/memory.peak && printf 0 >&4 2>/dev/null && peak_reset=1; fi",
  DIRECT_LAUNCH,
  'wait "$child"; result=$?',
  'cpu_after=0; while IFS=" " read -r key value; do if [ "$key" = usage_usec ]; then cpu_after=$value; fi; done 2>/dev/null < /sys/fs/cgroup/cpu.stat || cpu_after=0; peak_bytes=0; if [ "$peak_reset" -eq 1 ]; then IFS= read -r peak_bytes <&4 || peak_bytes=0; else IFS= read -r peak_bytes 2>/dev/null < /sys/fs/cgroup/memory.peak || peak_bytes=0; fi; case "$cpu_before:$cpu_after:$peak_bytes" in *[!0-9:]*|::*|:*:*) cpu_delta=0; peak_bytes=0 ;; *) cpu_delta=$((cpu_after - cpu_before)); [ "$cpu_delta" -ge 0 ] || cpu_delta=0 ;; esac',
  'i=0; while [ "$i" -lt 20 ] && { kill -0 "$out_relay" 2>/dev/null || kill -0 "$err_relay" 2>/dev/null; }; do (sleep 0.01) & tick=$!; wait "$tick"; i=$((i+1)); done',
  'closed=0; if kill -0 "$out_relay" 2>/dev/null || kill -0 "$err_relay" 2>/dev/null; then closed=1; kill "$out_relay" "$err_relay" 2>/dev/null || :; fi',
  'wait "$out_relay" 2>/dev/null || :; wait "$err_relay" 2>/dev/null || :',
  'if [ "$closed" -eq 1 ]; then printf \'\\n%s:streams-closed\\n\' "$marker" >&2; fi',
  'printf \'\\n%s:metrics:%s:%s\\n\' "$marker" "$cpu_delta" "$peak_bytes" >&2',
  'exit "$result"',
].join("; ");

/** The wrapper for an exec the signal verb may target; it differs only in how it starts the payload. */
export const SIGNALLABLE_EXEC_WRAPPER = EXEC_WRAPPER.replace(
  DIRECT_LAUNCH,
  () => SIGNALLABLE_LAUNCH,
);
