# 0011. Let the workspace helper read content store files the node offers

- Status: proposed
- Date: 2026-12-24
- Note: `docs/adr/` ends at 0010. This decision takes the next free number at merge; if another ADR merges first, renumber this file and its references.

## Context

`AGENTS.md` requires that file access with a computed path goes through a validating boundary that confines it to the workspace. The Linux workspace helper is that boundary for sync: it reaches every workspace entry through directory descriptors, follows no link, and until now took no absolute path from its input. Every path it opened came from its command line or from the kernel-owned `/proc/self`.

Issue #290 asks sync to place a file the per-client content store supplies by reflink instead of writing its bytes again. A reflink needs the store's own file as its source. That file is under the store root, outside every workspace, and the runtime's clone call takes its source by path. So the helper has to open one path that is neither inside the workspace nor fixed in the code, which the rule above does not cover.

The content store already reads computed paths under its root in the node process (`packages/node/src/content-files.ts`), through a table of filesystem steps whose paths derive from the embedder's store root, a namespace digest and a validated hex digest, never from client input. What is new is that the helper does so too.

## Decision

With the content store's `reflink` option on (it is off by default), the node may name the store's file for a supplied entry in the batch header, and the helper may read that file. The boundary for these paths is:

- **Origin.** Only `WorkspaceSync` builds the offer, from the plan's pin, and passes it to the applier in an argument of its own. An archive entry cannot carry a source, so nothing a client uploads can name a host file. The path itself is the store's own: its root, a namespace digest and a file name from its index.
- **Shape.** The helper refuses a batch whose source is not an absolute, normalized path of at most 4096 bytes without a NUL, paired with a 64-character lowercase hex digest, on a file entry.
- **Use.** The path reaches two calls, both in the `storeFiles` table in `packages/backends/src/linux/workspace-fs.ts`: an `lstat` that requires a regular file, and a forced clone into the helper's private batch stage. The source is never written, linked, renamed or removed.
- **Result.** What the clone staged is trusted for nothing. It is opened without following a link and must be a regular file with one link, the planned size and the planned SHA-256, or it is discarded and the bytes the node sent are written instead. A path that names the wrong file therefore installs nothing from it.
- **Identity.** The helper runs in the node user's own rootless user namespace, and the node already reads each offered blob and sends its bytes to the helper. The offer lets the helper read no file the node could not read and send.

No other computed path may go through `storeFiles`. A change that needs one records its own decision or supersedes this one.

## Consequences

Sync can share disk blocks with the store on a filesystem that reflinks, with the installed file unchanged. The helper's rule becomes "the workspace, plus offered store files under the conditions above" instead of "the workspace only", and a reviewer of any change to `storeFiles`, `StoreClones` or the source check in `workspace-protocol.ts` must hold it to this list. Lint cannot: the table exists because `security/detect-non-literal-fs-filename` would otherwise reject the calls, so it is silent about a new use.

One gap stays open. The regular-file check and the clone are two lookups of the same path. Someone who can write to the store root can swap the file between them. The swap cannot change what is installed, because the staged file is verified, but a FIFO swapped in at that moment holds the helper until its timeout and fails that apply as unavailable. `store.materialize` has the same pattern in the node process. Closing it needs a clone from an open descriptor, which the runtime does not offer.

## Alternatives considered

- **Give the helper the store root and confine sources beneath it.** The same node process that would pass the root also names the workspace on the helper's command line and writes the header, so the second value adds no independent check. Worth revisiting if a source ever comes from another author.
- **Open the blob in the node and hand the helper a descriptor.** This would close the gap above, but the runtime's clone takes paths, so it needs either a foreign-function `ioctl` or a `/proc/self/fd` path, neither of which can be exercised on a filesystem that reflinks in CI today.
- **Clone in the node process, into the workspace.** The node never resolves a workspace path itself; only the helper has the descriptor-relative, no-follow discipline.
- **A hard link.** It shares the file, not only its extents, so a write in the workspace would change the stored blob.
- **Copy only, as before.** Keeps the rule intact and stays the default; the option exists for operators who want the disk blocks back.
