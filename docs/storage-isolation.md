# Storage isolation for the Linux backend

On Linux, lease workspaces (`<state-root>/workspaces/<leaseId>`), the dependency cache (`<state-root>/dependency-cache`) and the Podman storage root (`<state-root>/podman/root`) sit under one state root by default. A workload that fills the filesystem they share can exhaust the space the cache and the storage root need.

The backend's probe reports a `storageLimit` value:

| `storageLimit` | meaning                                                                                          |
| -------------- | ------------------------------------------------------------------------------------------------ |
| `"enforced"`   | the workspace root and the dependency cache root both sit on a mount with enforced project quota |
| `"separated"`  | both roots sit on a different filesystem (device) than the Podman storage root                   |
| `"unenforced"` | at least one root shares the storage root's filesystem and no enforced project quota covers it   |

The `storageIsolation` option controls what the probe does with this:

- `"report"` (default): the probe only reports `storageLimit`.
- `"required"`: when `storageLimit` is `"unenforced"` the probe returns unavailable — `storage isolation required: workspace and dependency cache roots share a filesystem with the Podman storage root and no project quota is active` — and never creates a probe unit.

## Recommended layout

Mount a separate partition or volume at `<state-root>/workspaces` and `<state-root>/dependency-cache`, or set `workspaceRoot`/`dependencyCacheRoot` to paths on another filesystem that are still confined under the state root, as the backend requires. That layout reports `"separated"`.

## Project quota

Alternatively keep one filesystem and turn on enforced project quota for the two roots:

- XFS: mount with `-o prjquota`, tag each root with a project ID (`chattr -R +P -p <project-id> <root>`), then set hard block and inode limits and leave both soft limits at zero:

  ```sh
  xfs_quota -x -c 'limit -p bsoft=0 bhard=<bytes> isoft=0 ihard=<inodes> <project-id>' <mount>
  ```

  `xfs_quota` reads a suffix-less block number as **bytes** — xfsprogs converts it into 512-byte blocks internally — and only `setquota` counts blocks in 1 KiB; the two tools do not share a unit. Name the project by its numeric ID, which `chattr -p` has already assigned: resolving a project by name needs `/etc/projects` and `/etc/projid` entries this layout never creates.

- ext4: mount with project quota enabled, mark both roots with `chattr -R +P -p <project-id> <root>`, then `setquota -P <project-id> 0 <block-hard> 0 <inode-hard> <mount>` — `setquota` counts blocks in 1 KiB units, and both soft limits must stay at `0`.

The `-R` matters: the inherit flag reaches only entries created after the tag, so tagging a root that already holds entries would leave them untagged — either tag with `-R`, or tag only when the roots are empty. XFS reports the `P` flag only from kernel 5.13 on, where its flag ioctls were unified with the fileattr layer; on older XFS kernels the flag never appears and the backend fails the slot closed.

The soft limits must be zero on every axis: `statfs`, the only limit source the backend can read without privilege, reports the soft limit whenever one is set, and the backend cannot tell it from the hard limit (see the slot verification below).

The probe reports `"enforced"` only when the covering mount's options show enforced project quota (`prjquota` or `pquota`, not `pqnoenforce`). The mount option alone bounds nothing: operators must actually assign the roots to a project with a limit.

The limit applies to the whole workspace root and the whole cache root; per-lease budgets are covered by the slot pool below.

## Workspace slots

When the node configures a workspace slot pool, each lease binds to one provisioned slot directory:

- `<workspaces>/<slot>/workspace` holds the lease's workspace tree.
- `<workspaces>/<slot>/.stage` is the staging area used while syncing the workspace.
- `<workspaces>/.cell-slots/bindings.json` persists the lease-to-slot bindings.

Provisioning owns the slot directories and their project IDs: each slot directory carries its own XFS/ext4 project with hard block and inode limits and the project-inheritance flag, so every file created under the slot, including the staging area, inherits that slot's quota. The backend never assigns a project ID and never creates a slot directory; it allocates a slot only when the directory already exists. The probe refuses a configured slot pool unless every slot directory sits under enforced project quota, reporting `storage isolation required: workspace slot pool is configured and no enforced project quota covers the slot directories` rather than serving an unbounded lease.

Mount options alone do not prove a slot's limits exist, so the backend verifies each slot individually. Every configured slot carries its project ID in the pool configuration (`{ name, project }`; a bare name is accepted but can never pass the probe), and before the probe admits a lease it requires, per slot: a configured project ID, an existing slot directory that carries that same project ID with the project-inheritance flag, and block and inode limits readable for that project. None of these reads needs privilege: the project ID comes from the directory's project xattr (the `FS_IOC_FSGETXATTR` ioctl, which `lsattr -p` reads) and the inheritance flag from the directory's flag bits (the `FS_IOC_GETFLAGS` ioctl, also reported by `lsattr -p`; XFS only reports the `P` flag from kernel 5.13 on, where its flag ioctls were unified with the fileattr layer — older XFS kernels fail the slot closed). The limits come from `statfs` on the slot directory. `statfs` reports the project's **soft** limit whenever one is set — XFS answers `soft ? soft : hard` and ext4 the lesser non-zero of soft and hard — and a rootless reader cannot tell the two apart. Provisioning must therefore leave both soft limits unset (`bsoft=isoft=0`): with a soft limit set, the backend reads and enforces the soft number while the kernel lets writes continue to the hard limit, and the overrun is caught only after the fact. A zero limit is no limit, not a limit of zero: the probe, the budget match and the breach check all treat a zero or unreadable limit as missing; a slot missing any of these refuses with a per-slot `storage isolation required: ...` detail naming the slot. Limits are read through the injectable storage prober. The reader decides each axis independently against the filesystem's own limits — a count equal to the reference's, or one that drifts between two reads of the slot the way a dynamically computed XFS inode count does, is a missing limit — so a slot limited on only one axis is rejected for want of the other, which the probe requires on both. The breach evidence does not come from the prober — it comes from measuring the workspace tree after the execution, as described below.

The reader verifies a slot's limits only against a reference on the slot's own filesystem: the slot directory's parent chain must reach a directory without the project-inheritance flag on the same filesystem, and that directory's filesystem-sized statfs is what a project without a hard limit reports. A dedicated prjquota mount whose own mount root carries the inheritance flag is refused: its parent chain reaches an untagged directory only across the mount boundary, on another filesystem, whose size says nothing about the slot's quota, and the probe refuses the slot naming the rule rather than only the missing limits.

A lease is admitted only against a slot that enforces its budget: the bound slot's hard limits must match, on every axis the budget sets, the lease class's `diskGiB` and `inodes` budgets — within one filesystem block on the byte axis, exactly on the inode axis — and an unreadable or zero quota never matches. A quota below the budget would stop the workload's writes early, and a quota above it would let the workload past what the class allows; both refuse before the unit is created.

After an execution the backend measures the workspace tree once. Measured usage beyond the lease disk budget on either axis is a breach whatever the workload exited with. A workload that exited non-zero near the slot's hard limits is reported as the quota code, because the kernel refused the write, rather than the workload's own error text. Where the kernel stops a write depends on the filesystem's reservation granularity, and the saturation window covers it: a stopped write leaves measured usage within one filesystem block of the hard byte limit — the prober's reported block size, or 64 KiB when it reports none — plus the two directory blocks the slot's own directories charge to the project (ext4), plus — on every filesystem, not XFS only — one buffered write's delalloc reservation, which the kernel refuses all or nothing: XFS reserves up to 1024 pages per buffered write and refuses the whole reservation with EDQUOT, and ext4 on kernels with large folios fails a whole folio chunk (up to 2 MiB) the same way, so a workload stopped by EDQUOT can sit well short of the hard limit. O_DIRECT writes are not bounded by the widening — they reserve no delalloc range and stop at the limit itself. The reservation ceiling derives from 1024 pages of the largest page size any supported host uses (64 MiB) and is capped at one slot's hard byte limit divided by eight, so the window can never swallow a whole small slot. On the inode axis no widening applies — the limit is charged per name — and the window reaches two inodes below the hard limit. The slot directory and the staging directory carry the project ID and so hold two project inodes the workspace tree walk never counts — the walk counts the workspace directory itself as one of the names — and the saturation window accounts for them: a lease whose inode budget exactly matches the slot's hard limit creates at most budget minus two names, budget minus three entries inside the workspace directory, before the kernel refuses one. The byte axis carries the same shortfall in different units: on ext4 the two directories charge up to two filesystem blocks to the project outside the measured tree, and the refused write can leave a partial block, so a tree whose byte budget exactly matches the slot's hard limit stops up to that much below the limit. A hard limit of zero never saturates, an unusable measurement reports nothing, and every other non-zero exit keeps its own code.

The backend allocates only configured slots, by the names the node presents. A retained workspace — one whose lease ended but whose tree GC has not yet removed — keeps its slot bound, so a lease admitted to that name is refused; a lease whose admitted name is not in the pool is refused as well. The node places such a lease's workspace in any free slot instead of failing it for want of a name.

Removal proves the workspace tree gone before the binding is forgotten, and the slot becomes available to the next lease only then. Removing a lease that has no binding is a no-op, so a removal left in progress across a crash converges instead of retrying forever. A slot counts as free only when it holds no workspace directory at all: residue from an unfinished lease refuses the slot rather than rebind it, and a fresh binding clears the slot's leftover staging directory first, so neither can count against the next lease's quota.

Qualifying the real-host slot test needs a slot the kernel enforces, and provisioning one needs root — `chattr +P` and the quota tools refuse outside the init user namespace — so the backend never provisions a slot itself. An operator qualifies a host once and by hand: pick a project id, then on the quota-enabled filesystem, as root, run `mkdir -p <root>/slot-0 && chattr +P -p <id> <root>/slot-0`, set the hard limits with both softs left at zero — on ext4 `setquota -P <id> 0 <KiB blocks> 0 <inodes> <mount>` (`setquota` counts blocks in 1 KiB), on XFS `xfs_quota -x -c 'limit -p bsoft=0 bhard=<bytes> isoft=0 ihard=<inodes> <id>' <mount>` (`xfs_quota` reads a suffix-less block number as bytes, and the numeric id needs no `/etc/projid` name lookup) — and hand the pool root and the slot to the test user: `chown <test-uid>:<test-gid> <root> <root>/slot-0`, because the backend runs rootless and creates the pool's bindings file and the slot's workspace and staging directories itself. Then run the real suite with `CELL_REAL_QUOTA_WORKSPACES=<root>` and `CELL_REAL_QUOTA_SLOT_PROJECT=<id>`; without them the slot test skips with this recipe instead of passing unprovisioned. The slot belongs to the test alone — the backend binds a lease inside it and clears its staging directory — and lifting the limits afterwards is `xfs_quota -x -c 'limit -p bsoft=0 bhard=0 isoft=0 ihard=0 <id>' <mount>` on XFS, or the same zeroed `setquota` line on ext4.

## Tmpfs mounts

The backend mounts `/tmp` and `/home/sandbox` as tmpfs on every lease unit. When a class sets `diskGiB`, its byte budget splits across the two mounts: `/tmp` takes the floor of the split and `/home/sandbox` the remainder. Each half is then rounded up to a 64 KiB page multiple before it reaches the runner, because the kernel rounds `size=` up to whole pages and reports the rounded-up value back; the two mounts together can exceed the budget by less than two pages. `inodes` splits into per-mount inode counts without page rounding. A class that sets neither keeps the runtime's default mounts.

The probe verifies the applied size from inside the unit with `df`: each mount must report the page-aligned split the backend requested, within one page of slack in either direction. A runner that ignores or clamps the size beyond that slack makes the probe report unavailable instead of admitting a workload that runs unbounded.
