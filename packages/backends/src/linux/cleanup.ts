export function invocationCleanupScript(): string {
  return [
    "marker=$1; IFS= read -r self < /proc/self/stat || exit 1;",
    'fields=${self##*) }; set -- $fields; management_group=$3; members=""; groups="";',
    'for stat in /proc/[0-9]*/stat; do [ -r "$stat" ] || continue;',
    'pid=${stat#/proc/}; pid=${pid%/stat}; cmdline=$(/bin/cat "/proc/$pid/cmdline") || continue;',
    'case "$cmdline" in *"$marker"*) : ;; *) continue ;; esac;',
    'IFS= read -r row < "$stat" || continue; fields=${row##*) }; set -- $fields;',
    '[ "$3" = "$management_group" ] && continue; members="$members $pid"; groups="$groups $3";',
    'done; [ -n "$members" ] || exit 1; changed=1;',
    'while [ "$changed" = 1 ]; do changed=0; for stat in /proc/[0-9]*/stat; do',
    '[ -r "$stat" ] || continue; pid=${stat#/proc/}; pid=${pid%/stat};',
    'IFS= read -r row < "$stat" || continue; fields=${row##*) }; set -- $fields;',
    'parent=$2; group=$3; case " $members " in *" $parent "*)',
    'case " $members " in *" $pid "*) : ;; *) [ "$group" = "$management_group" ] && continue;',
    'members="$members $pid"; groups="$groups $group"; changed=1 ;; esac ;; esac;',
    'done; done; for group in $groups; do kill -TERM -- "-$group" 2>/dev/null || :; done;',
    '/bin/sleep 0.1; for group in $groups; do kill -KILL -- "-$group" 2>/dev/null || :; done;',
    '/bin/sleep 0.1; for group in $groups; do kill -0 -- "-$group" 2>/dev/null && exit 1; done',
  ].join(" ");
}
