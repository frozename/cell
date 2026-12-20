# Linux rootless Podman backend: path-handling audit

Scope: `packages/backends/src/linux/paths.ts`, `cleanup.ts` and `dependency-tree.ts`. Focus: path traversal, symlink following, and time-of-check/time-of-use (TOCTOU) races where workspace or cache paths are created, copied or removed.

## Pinned revisions

| Role     | Full commit                                | Commit date |
| -------- | ------------------------------------------ | ----------- |
| Original | `61f0cd4bdff7907e6fdeef8918c4b311a21cba8b` | 2026-12-18  |
| Checked  | `e99f5928b40da2c2f3141a18414402c89fcbe818` | 2026-12-20  |

- **Original** is the revision the first version of this audit was written against.
- **Checked** is a fixed, dated commit, not a moving branch tip. Every claim below was re-read against it, and line references are valid at it.
- Between the two revisions, `paths.ts`, `cleanup.ts`, `dependency-tree.ts`, `workspace-fs.ts`, `dependency-helper.ts` and `dependency-inputs.ts` are unchanged, so their line references hold at both. The dependency fetch path changed (#199), and references to it are by function name.

## Method and limits

- Static read only. Nothing was executed, and no dynamic or race testing was done. Race findings are reasoned from the code and are not reproduced.
- Besides the three scoped files, the filesystem primitives they call (`workspace-fs.ts`, `dependency-inputs.ts`) were read, and for call-site context only `dependency-preparer.ts`, `fetch-unit.ts`, `container.ts`, `dependency-cache.ts`, `validation.ts` and `backend-options.ts`.
- No tests were run for the revision. Statements about #199 describe the code, not a test result.

## Result

**No HIGH findings.** `dependency-tree.ts` walks by file descriptor with `O_NOFOLLOW` at every step, which closes the direct traversal and symlink-following routes. The remaining findings are residual races and hardening gaps. Finding IDs F1 to F11 match the numbering of the original record.

## Findings

| ID  | Location                             | Severity | Status                                 |
| --- | ------------------------------------ | -------- | -------------------------------------- |
| F1  | `dependency-tree.ts:121-131`         | MED      | Refuted (default fetch); open (custom) |
| F2  | `dependency-tree.ts:174-200`         | LOW      | Refuted (default fetch); open (custom) |
| F3  | `dependency-tree.ts:121`, `:143-159` | LOW      | Open                                   |
| F4  | `dependency-tree.ts:162-167`         | LOW      | Open, unconfirmed                      |
| F5  | `dependency-tree.ts:73-87`           | LOW      | Open                                   |
| F6  | `dependency-tree.ts:222-239`         | LOW      | Open                                   |
| F7  | `dependency-tree.ts:338-350`         | LOW      | Open                                   |
| F8  | `paths.ts:212`, `:216`               | LOW      | Open, no current caller affected       |
| F9  | `paths.ts:63-108`, `:212-216`        | LOW      | Open, accepted by trust boundary       |
| F10 | `dependency-tree.ts:121-128`         | LOW      | Open                                   |
| F11 | `cleanup.ts:17-18`                   | LOW      | Open, reduced by call site             |

### F1 and F2: fetch container still running at publish

Weakness: the tree walker hashes a file after it has changed its ownership and mode, and sets directory modes only after listing the children. If a process from the fetch container were still alive at publish, it could change content the manifest had already recorded. F2 is the same root cause for directory entries.

Disposition for the default fetch path: **refuted** by #199. At the checked commit:

- `LinuxDependencies.fill` publishes only after the fetcher returns `ok: true`.
- The default fetcher (`FetchUnit.fetch`) always runs `finishFetch` in a `finally` block. That calls `endFetch` through `requireFetchRemoval`, and a failure there throws `FetchRemovalUnproven`. `fill` rethrows it as a lease retirement and does not turn it into an outcome, so publish is not reached.
- `endFetch` waits for the create process to exit, force-removes the unit with `podman rm --force --volumes --time 0`, and then requires an independent absence proof: `podman container exists` must exit 1 with empty output. It then removes the unit's tmpfs volumes. Anything unproven retires the lease.

Limits: the refutation rests on Podman's forced removal ending the container's processes. It was not exercised dynamically for this record.

Disposition for custom fetchers: **open**. `dependencyFetcher` replaces the default unit, and `fill` publishes whenever the custom fetcher returns `ok: true`. The `DependencyFetcher` type documents that success means the isolated fetch has stopped and its integrity has been verified, but the backend does not check this. For a custom fetcher the guarantee is whatever that embedder provides. A later full `verify` still detects a tree that differs from its manifest.

Follow-up direction: require a removal proof from the custom fetcher contract, or state the obligation in the embedder documentation. Optionally compare file metadata after hashing.

### Remaining findings

- **F3. Name re-opened after the type check.** `walkEntry` classifies an entry from one descriptor and then re-opens the name for the mutation, so the two opens could in principle see different objects. Symlink following stays blocked by `O_NOFOLLOW`, device and mount are re-checked, and `walkFile` re-checks `isFile()`. Impact is limited to inodes inside the staging tree and needs a concurrent writer there. Direction: derive type, mode and size from the descriptor that is mutated.
- **F4. Symlink ownership repair.** The repair removes and re-creates the entry by name while the directory is still being iterated, so it acts on the name and not on the inspected object, and the iterator may report the re-created entry again. Not confirmed on the target filesystems. Effect would be a manifest that fails later verification: availability, not integrity. Direction: create the replacement under a temporary name and rename it over the original, or repair after iteration.
- **F5. Link depth counted from the tree root.** `linkTarget` allows as many leading `..` segments as the link's depth below the tree root, and that depth includes the components above the mounted view root. The root view is the tree's `node_modules` directory, and each member view is that member's `node_modules` directory. At any depth, in the root view or in a member view, a link may therefore climb past the top of its own mounted view and resolve to workspace content inside the sandbox. The surplus is one hop for the root view and more for a member view. Absolute targets and `..` after a named segment are refused. The cache entry is not hermetic for such a link, and the effect stays inside the sandbox. Direction: count depth from the mounted view root of the view that contains the link.
- **F6. Unbounded cleanup of the fetch-controlled `cache` directory.** `removeTree` has no depth or entry cap, unlike the 1,000,000-entry cap in `walkDirectory`, and it can fail on a directory it cannot unlink from. Failure fails the publish. It does not follow links and does not cross devices or mounts, so the impact is availability only. Direction: move the directory into trash for the existing removal path, or add a cap.
- **F7. Publish renames by name.** The tree is validated through a descriptor, but the final rename uses the staging name. Exploiting it needs write access to the staging parent as the service user, not sandbox access. The cache compares the manifest hash with the one publish returned and a `verify` runs before use. Direction: compare `dev` and `ino` of the destination with the validated descriptor after the rename.
- **F8. No validation of two `--volume` sources in `podmanCreateArgv`.** `args.workspace` and `args.dependencies` are inserted without the check that `dependencyVolume` applies to its own source. Today the callers constrain them (`safeVolumeSource` and `confinedPath` on the configured roots in `backend-options.ts`, the workspace check in `validation.ts`, and `safeLeaseName`), so no current caller is affected. Direction: assert the same check inside `podmanCreateArgv`.
- **F9. Bind sources are path-based.** `leaseMountsReason` compares the source Podman reports with the expected realpath, but Podman resolves the source again at start, and cache verification is path-based as well. Closing the gap needs write access to the directories above the mount sources, which belong to the service user and not to the sandbox. Accepted as a trust-boundary assumption. Direction: keep those directories private to the service user, and run the realpath comparison as late as possible before start.
- **F10. `nlink` not checked.** A regular file with several links is treated as one entry, so two manifest paths could share an inode. No route to files outside the staging tree was found. Integrity hygiene only. Direction: reject `nlink !== 1n` for regular files.
- **F11. PID and process-group reuse in the cleanup script.** Cleanup collects member PIDs and their process groups, then signals both by number after a short delay, so either number could be reused in between. The call site (`scanInvocation` in `container.ts`) runs it through `podman exec` inside the unit as the sandbox user, so a reused PID or group can only reach other processes in the same unit. Remaining risk is low. Direction: re-check the process start time (and, for groups, that the group still has the expected members) before each signal.

## Checked and fine

Line references are valid at the checked commit.

- **Descriptor-relative walking.** Tree operations in `dependency-tree.ts` go through `openat`-style calls on a parent descriptor. `workspace-fs.ts` opens directories with `O_DIRECTORY|O_NOFOLLOW`, regular files with `O_NOFOLLOW|O_NONBLOCK` and other leaves with an `O_PATH|O_NOFOLLOW` handle. Symlinks are never traversed.
- **Component validation.** `component()` in `workspace-fs.ts` rejects `""`, `.`, `..`, `/` and NUL for every name passed to the descriptor-relative calls.
- **Absolute paths.** `openParent` in `workspace-fs.ts` opens each component with `O_NOFOLLOW`, and a symlink anywhere in the path is refused.
- **Helper arguments.** `dependency-helper.ts` requires safe volume paths and a 64-hex cache key, and restricts plan inputs to `bun.lock`, `package.json`, patches and member `package.json` files.
- **Mount and device boundaries.** `checkedStat` (`dependency-tree.ts:56-63`) pins `st_dev` and the mount ID for every entry. `removeTree` calls it before descending (line 232).
- **Tree layout.** With `allowed` set (publish), names outside `node_modules` and the declared member paths are rejected (line 187), as are non-directories outside `node_modules` and setuid or setgid bits (lines 147, 181). Modes are normalised to 0444, 0555 or, for directories, 0555.
- **Symlink targets.** `linkTarget` (lines 73-87) refuses absolute targets and `..` after a non-`..` segment, and names are strict UTF-8 in a JSON-encoded manifest. Ownership repair uses `fchownat` with `AT_SYMLINK_NOFOLLOW`.
- **Trash and publish.** `moveToTrash` (lines 310-316) uses a 128-bit random name and ignores only `ENOENT`. Publish moves any existing entry for the key to trash and then renames the staging tree into place with a plain rename. Two concurrent publishers of the same key never merge their trees: depending on ordering, the second either fails because the key is already occupied, or displaces the first one's published entry. Whichever tree ends up in place is still validated by `verify` before use.
- **Verification is fail-closed.** `verifyManifest` (lines 396-421) is read-only, rejects extra top-level names, and recomputes the manifest length and hash. The cache also pins the manifest hash and checks directory owner and mode.
- **`paths.ts` path helpers.** `containerCwd` (lines 110-120) rejects absolute paths, backslashes, `..`, `.` and empty segments. `dependencyPath` and `dependencyMemberPath` (lines 127-137) reject backslash, NUL, empty, `.` and `..` segments, and member paths also reject `:` and `,`.
- **Container hardening.** `sandboxHardeningArgs` sets `--network=none`, `--cap-drop=ALL`, `no-new-privileges` and `--read-only`. Dependency binds are read-only with `nosuid,nodev`.
- **`leaseMountsReason` (lines 69-108).** Fails closed on missing inspect data, requires the exact bind count, and rejects plain `--tmpfs` entries and any extra volume or bind.
- **`cleanup.ts` input handling.** It touches no paths other than `/proc`, compares the marker only with quoted `case` patterns, skips PID 1 and the management process group, and strips the comm field safely.

## Not covered

- `workspace-fs.ts` as a whole, the `confinedIO` helper in `dependency-cache.ts`, `makeWorkspaceDirectory`, `removeProbeWorkspace`, and the workspace slot code.
- The path-based staging removal (`removeStage` in `dependency-cache.ts`) and the permissions of the fetch unit's control directory and proxy socket (`fetch-unit.ts`). These deserve their own review.
- Dynamic and race testing of every finding above.
- Platforms other than Linux, and configurations other than rootless Podman.
