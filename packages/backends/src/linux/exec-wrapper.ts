/**
 * Lets output relays drain for 200 ms after the primary exits. Descendant output after that grace
 * may be dropped; the wrapper marker only feeds a diagnostic flag that sandboxed code can forge.
 */
export const EXEC_WRAPPER = [
  'marker=$1; shift; directory=$(mktemp -d) || exit 125; trap \'rm -rf "$directory"\' EXIT; chmod 700 "$directory" || exit 125',
  'cpu_before=0; while IFS=" " read -r key value; do [ "$key" = usage_usec ] && cpu_before=$value; done < /sys/fs/cgroup/cpu.stat 2>/dev/null || cpu_before=0',
  'mkfifo "$directory/out" "$directory/err" || exit 125',
  'cat "$directory/out" & out_relay=$!',
  'cat "$directory/err" >&2 & err_relay=$!',
  'exec 3<&0; "$@" <&3 3<&- >"$directory/out" 2>"$directory/err" & child=$!',
  'wait "$child"; result=$?',
  '(sleep 0.2) & grace=$!; wait "$grace"',
  'closed=0; if kill -0 "$out_relay" 2>/dev/null || kill -0 "$err_relay" 2>/dev/null; then closed=1; kill "$out_relay" "$err_relay" 2>/dev/null || :; fi',
  'wait "$out_relay" 2>/dev/null || :; wait "$err_relay" 2>/dev/null || :',
  'cpu_after=0; while IFS=" " read -r key value; do [ "$key" = usage_usec ] && cpu_after=$value; done < /sys/fs/cgroup/cpu.stat 2>/dev/null || cpu_after=0; peak_bytes=0; IFS= read -r peak_bytes < /sys/fs/cgroup/memory.peak 2>/dev/null || peak_bytes=0; case "$cpu_before:$cpu_after:$peak_bytes" in *[!0-9:]*|::*|:*:*) cpu_delta=0; peak_bytes=0 ;; *) cpu_delta=$((cpu_after - cpu_before)); [ "$cpu_delta" -ge 0 ] || cpu_delta=0 ;; esac',
  'if [ "$closed" -eq 1 ]; then printf \'\\n%s:streams-closed\\n\' "$marker" >&2; fi',
  'printf \'\\n%s:metrics:%s:%s\\n\' "$marker" "$cpu_delta" "$peak_bytes" >&2',
  'exit "$result"',
].join("; ");
