#!/bin/sh
set -eu
umask 022

usage() {
  echo "usage: $0 setup <base-dir> <owner-uid> <owner-gid>" >&2
  echo "       $0 cleanup <base-dir>" >&2
  exit 2
}

validate_base_path() {
  validate_path=$1
  case $validate_path in
    "" | *[[:space:]]*)
      echo "base directory must be a whitespace-free absolute path" >&2
      exit 2
      ;;
  esac
  case $validate_path in
    /*) ;;
    *)
      echo "base directory must be a whitespace-free absolute path" >&2
      exit 2
      ;;
  esac
  case $validate_path in
    */ | *//* | */. | */.. | */./* | */../*)
      echo "base directory must not contain dot, empty or trailing path components" >&2
      exit 2
      ;;
  esac
}

require_secure_directory() {
  secure_dir=$1
  if [ ! -d "$secure_dir" ] || [ -L "$secure_dir" ]; then
    echo "required directory is missing or is a symbolic link" >&2
    exit 1
  fi
  if [ "$(stat -c '%u' "$secure_dir")" != "0" ]; then
    echo "required directory must be owned by root" >&2
    exit 1
  fi
  secure_mode=$(stat -c '%a' "$secure_dir")
  if [ $((0$secure_mode & 022)) -ne 0 ]; then
    echo "required directory must not be group or world writable" >&2
    exit 1
  fi
}

require_secure_ancestors() {
  ancestor_dir=$1
  while [ "$ancestor_dir" != "/" ]; do
    require_secure_directory "$ancestor_dir"
    ancestor_parent=${ancestor_dir%/*}
    if [ -z "$ancestor_parent" ]; then
      ancestor_parent=/
    fi
    if [ "$ancestor_parent" = "$ancestor_dir" ]; then
      echo "required directory path is malformed" >&2
      exit 1
    fi
    ancestor_dir=$ancestor_parent
  done
  require_secure_directory /
}

require_secure_parent() {
  parent_path=$1
  parent_dir=${parent_path%/*}
  if [ -z "$parent_dir" ]; then
    parent_dir=/
  fi
  require_secure_ancestors "$parent_dir"
}

cleanup_mount() {
  cleanup_base=$1
  validate_base_path "$cleanup_base"
  require_secure_parent "$cleanup_base"
  if [ ! -e "$cleanup_base" ]; then
    exit 0
  fi
  require_secure_directory "$cleanup_base"
  cleanup_point="$cleanup_base/mount"
  cleanup_loop_file="$cleanup_base/loop-device"
  cleanup_image="$cleanup_base/quota.img"
  if [ ! -f "$cleanup_loop_file" ]; then
    exit 0
  fi
  cleanup_loop=$(cat "$cleanup_loop_file")
  case $cleanup_loop in
    /dev/loop*) ;;
    *)
      echo "recorded loop device is invalid" >&2
      exit 1
      ;;
  esac
  cleanup_loop_number=${cleanup_loop#/dev/loop}
  case $cleanup_loop_number in
    "" | *[!0-9]*)
      echo "recorded loop device is invalid" >&2
      exit 1
      ;;
  esac
  cleanup_backing=$(losetup --list --noheadings -O BACK-FILE "$cleanup_loop" 2>/dev/null || true)
  if [ "$cleanup_backing" != "$cleanup_image" ]; then
    echo "recorded loop device does not back the provisioned image" >&2
    exit 1
  fi
  cleanup_source=""
  while read -r mount_source mount_target mount_rest; do
    if [ "$mount_target" = "$cleanup_point" ]; then
      cleanup_source=$mount_source
      break
    fi
  done </proc/self/mounts
  if [ -n "$cleanup_source" ]; then
    if [ "$cleanup_source" != "$cleanup_loop" ]; then
      echo "quota mount point is mounted from an unexpected device" >&2
      exit 1
    fi
    umount "$cleanup_point"
  fi
  losetup -d "$cleanup_loop"
  rm "$cleanup_loop_file"
}

if [ "${1:-}" = "cleanup" ]; then
  if [ "$#" -ne 2 ]; then
    usage
  fi
  if [ "$(id -u)" -ne 0 ]; then
    echo "provision-quota-slots.sh cleanup must run as root" >&2
    exit 1
  fi
  cleanup_mount "$2"
  exit 0
fi

if [ "${1:-}" != "setup" ] || [ "$#" -ne 4 ]; then
  usage
fi

base_dir=$2
owner_uid=$3
owner_gid=$4
image="$base_dir/quota.img"
mount_point="$base_dir/mount"
temporary="$mount_point/tmp"
state_root="$temporary/cell-podman-integration"
workspaces="$state_root/workspaces"
loop_file="$base_dir/loop-device"
loop_device=""
mounted=0

teardown_created_setup() {
  teardown_failed=0
  if [ "$mounted" -eq 1 ]; then
    umount "$mount_point" 2>/dev/null || teardown_failed=1
  fi
  if [ -n "$loop_device" ]; then
    losetup -d "$loop_device" 2>/dev/null || teardown_failed=1
  fi
  if [ "$teardown_failed" -eq 0 ] && [ -f "$loop_file" ]; then
    rm "$loop_file" 2>/dev/null || true
  fi
}

cleanup_failed_setup() {
  status=$?
  trap - EXIT INT TERM
  if [ "$status" -ne 0 ]; then
    teardown_created_setup
  fi
  exit "$status"
}

interrupted_setup() {
  trap - EXIT INT TERM
  teardown_created_setup
  exit "$1"
}

validate_base_path "$base_dir"
case $owner_uid in
  *[!0-9]* | "") echo "owner uid must be numeric" >&2; exit 2 ;;
esac
case $owner_gid in
  *[!0-9]* | "") echo "owner gid must be numeric" >&2; exit 2 ;;
esac
if [ "$(id -u)" -ne 0 ]; then
  echo "provision-quota-slots.sh setup must run as root" >&2
  exit 1
fi
require_secure_parent "$base_dir"
if [ -e "$base_dir" ] || [ -L "$base_dir" ]; then
  echo "base directory already exists: refusing to reuse it" >&2
  exit 1
fi

if ! command -v mkfs.xfs >/dev/null 2>&1 || ! command -v xfs_quota >/dev/null 2>&1; then
  if ! command -v apt-get >/dev/null 2>&1; then
    echo "mkfs.xfs and xfs_quota are required; install xfsprogs" >&2
    exit 1
  fi
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get install -y --no-install-recommends xfsprogs
fi
if command -v dpkg-query >/dev/null 2>&1; then
  printf 'xfsprogs version: %s\n' "$(dpkg-query -W -f='${Version}' xfsprogs)"
fi

for tool in chmod chown chattr losetup mkdir mkfs.xfs mount stat truncate umount xfs_quota; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "required tool missing: $tool" >&2
    exit 1
  fi
done

trap cleanup_failed_setup EXIT
trap 'interrupted_setup 130' INT
trap 'interrupted_setup 143' TERM

mkdir "$base_dir"
chmod 755 "$base_dir"
mkdir "$mount_point"
truncate -s 4G "$image"
# reflink=1 is the default of current xfsprogs; it is explicit because the real-clone test needs it.
mkfs.xfs -f -q -m reflink=1 "$image"
loop_device=$(losetup --find --show "$image")
mount -t xfs -o prjquota "$loop_device" "$mount_point"
mounted=1

mkdir "$temporary"
mkdir "$state_root"
mkdir "$workspaces"
mkdir "$workspaces/slot-0" "$workspaces/slot-b"
chmod 700 "$temporary"
chmod 755 "$state_root" "$workspaces" "$workspaces/slot-0" "$workspaces/slot-b"

chattr +P -p 101 "$workspaces/slot-0"
xfs_quota -x -c 'limit -p bsoft=0 bhard=1048576 isoft=0 ihard=64 101' "$mount_point"
chattr +P -p 102 "$workspaces/slot-b"
xfs_quota -x -c 'limit -p bsoft=0 bhard=1048576 isoft=0 ihard=64 102' "$mount_point"

printf '101\n' >"$base_dir/project-slot-0"
printf '102\n' >"$base_dir/project-slot-b"
printf '%s\n' "$state_root" >"$base_dir/state-root"
printf '%s\n' "$workspaces" >"$base_dir/workspace-root"
chown "$owner_uid:$owner_gid" \
  "$workspaces/slot-0" \
  "$workspaces/slot-b" \
  "$workspaces" \
  "$state_root" \
  "$temporary"
printf '%s\n' "$loop_device" >"$loop_file"
: >"$base_dir/provisioned"

trap - EXIT INT TERM
printf 'quota mount: %s\n' "$mount_point"
printf 'state root: %s\n' "$state_root"
printf 'workspace root: %s\n' "$workspaces"
printf 'slot projects: 101 102\n'
