#!/bin/sh
set -eu

usage() {
  echo "usage: $0 setup <base-dir> <owner-uid> <owner-gid>" >&2
  echo "       $0 cleanup <base-dir>" >&2
  exit 2
}

cleanup_mount() {
  cleanup_base=$1
  cleanup_point="$cleanup_base/mount"
  cleanup_loop=""
  if [ -f "$cleanup_base/loop-device" ]; then
    cleanup_loop=$(cat "$cleanup_base/loop-device")
  fi
  umount "$cleanup_point" 2>/dev/null || true
  if [ -n "$cleanup_loop" ]; then
    losetup -d "$cleanup_loop" 2>/dev/null || true
  fi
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
workspaces="$mount_point/workspaces"
temporary="$mount_point/tmp"
loop_file="$base_dir/loop-device"
loop_device=""
mounted=0

cleanup_failed_setup() {
  status=$?
  trap - EXIT INT TERM
  if [ "$status" -ne 0 ]; then
    if [ "$mounted" -eq 1 ]; then
      umount "$mount_point" 2>/dev/null || true
    fi
    if [ -n "$loop_device" ]; then
      losetup -d "$loop_device" 2>/dev/null || true
    fi
  fi
  exit "$status"
}

interrupted_setup() {
  trap - EXIT INT TERM
  if [ "$mounted" -eq 1 ]; then
    umount "$mount_point" 2>/dev/null || true
  fi
  if [ -n "$loop_device" ]; then
    losetup -d "$loop_device" 2>/dev/null || true
  fi
  exit "$1"
}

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
  xfsprogs_version=$(apt-cache madison xfsprogs | awk 'NR == 1 { print $3 }')
  if [ -z "$xfsprogs_version" ]; then
    echo "no xfsprogs package candidate available" >&2
    exit 1
  fi
  apt-get install -y --no-install-recommends "xfsprogs=$xfsprogs_version"
fi

for tool in truncate losetup mount umount chattr chown mkfs.xfs xfs_quota; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "required tool missing: $tool" >&2
    exit 1
  fi
done

trap cleanup_failed_setup EXIT
trap 'interrupted_setup 130' INT
trap 'interrupted_setup 143' TERM

mkdir -p "$base_dir"
mkdir "$mount_point"
truncate -s 4G "$image"
mkfs.xfs -f -q "$image"
loop_device=$(losetup --find --show "$image")
mount -t xfs -o prjquota "$loop_device" "$mount_point"
mounted=1

mkdir "$workspaces"
mkdir "$workspaces/slot-0" "$workspaces/slot-b"
mkdir "$temporary"
chown "$owner_uid:$owner_gid" "$mount_point" "$workspaces" "$temporary"

chattr +P -p 101 "$workspaces/slot-0"
xfs_quota -x -c 'limit -p bsoft=0 bhard=1048576 isoft=0 ihard=64 101' "$mount_point"
chattr +P -p 102 "$workspaces/slot-b"
xfs_quota -x -c 'limit -p bsoft=0 bhard=1048576 isoft=0 ihard=64 102' "$mount_point"
chown "$owner_uid:$owner_gid" "$workspaces/slot-0" "$workspaces/slot-b"
chmod 700 "$temporary"

printf '%s\n' "$loop_device" >"$loop_file"
printf '101\n' >"$base_dir/project-slot-0"
printf '102\n' >"$base_dir/project-slot-b"
: >"$base_dir/provisioned"

trap - EXIT INT TERM
printf 'quota mount: %s\n' "$mount_point"
printf 'workspace root: %s\n' "$workspaces"
printf 'slot projects: 101 102\n'
