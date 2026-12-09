export function invocationCleanupScript(): string {
  return [
    'marker=$1; proc_root=${2:-/proc}; [ -n "$marker" ] || { printf "%s\\n" "cleanup marker is required" >&2; exit 64; };',
    'IFS= read -r self < "$proc_root/self/stat" || { printf "%s\\n" "cannot read management process state" >&2; exit 64; };',
    "fields=${self##*) }; set -- $fields; management_group=$3;",
    'case "$management_group" in ""|*[!0-9]*) printf "%s\\n" "invalid management process group" >&2; exit 64 ;; esac; members=""; groups="";',
    'for stat in "$proc_root"/[0-9]*/stat; do [ -r "$stat" ] || continue;',
    'pid=${stat#"$proc_root"/}; pid=${pid%/stat}; cmdline=$(/bin/cat "$proc_root/$pid/cmdline") || continue;',
    'case "$cmdline" in *"$marker"*) : ;; *) continue ;; esac;',
    'IFS= read -r row < "$stat" || continue; fields=${row##*) }; set -- $fields;',
    '[ "$3" = "$management_group" ] && continue; members="$members $pid"; groups="$groups $3";',
    'done; [ -n "$members" ] || exit 0; changed=1;',
    'while [ "$changed" = 1 ]; do changed=0; for stat in "$proc_root"/[0-9]*/stat; do',
    '[ -r "$stat" ] || continue; pid=${stat#"$proc_root"/}; pid=${pid%/stat};',
    'IFS= read -r row < "$stat" || continue; fields=${row##*) }; set -- $fields;',
    'parent=$2; group=$3; case " $members " in *" $parent "*)',
    'case " $members " in *" $pid "*) : ;; *) [ "$group" = "$management_group" ] && continue;',
    'members="$members $pid"; groups="$groups $group"; changed=1 ;; esac ;; esac;',
    'done; done; for group in $groups; do kill -TERM -- "-$group" 2>/dev/null || :; done;',
    '/bin/sleep 0.1; for group in $groups; do kill -KILL -- "-$group" 2>/dev/null || :; done;',
    '/bin/sleep 0.1; for group in $groups; do kill -0 -- "-$group" 2>/dev/null && exit 1; done; exit 0',
  ].join(" ");
}
