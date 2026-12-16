# 0007. Pin the Linux sandbox image and dependency prepare boundary

- Status: accepted
- Date: 2026-12-09
- Accepted: 2026-12-10
- Amended: 2026-12-10, 2026-12-14

## Context

The Linux container backend needs a pinned runtime image. Dependency installation needs registry access without granting it to lease processes. The v1 draft already defines the prepare wire shapes and the boundary between prepare and runtime networking. This decision fixes how the Linux backend enforces that boundary and how it identifies, publishes and exposes dependency trees.

## Decision

### Linux image

Build `images/Containerfile` from the multi-architecture OCI index for `oven/bun:1.4.3`, pinned to `sha256:ec06c3b6cea04192ae6770c434f668ca41d343ad19fa6472216c7b48be39c598`. The Containerfile installs `git` and `ca-certificates` and runs as the base image's UID and GID 1000. A node builds the image locally and records the resulting local image digest in its allowlist, whose entry format is `name@sha256:<64 lowercase hex characters>`. Runtime units use the allowlisted local image with `--pull=never`; the node does not push the image to a registry.

The digest was checked on the Docker Hub image detail page for the amd64 manifest, which reports the index digest above and platform manifest `sha256:c017a211c49a21adc0e49dda7b60ac8112887c3d9465e01427f434ed107c830e`. The following anonymous registry request reproduces the index-header check (no credentials are required):

```sh
TOKEN="$(curl -fsSL 'https://auth.docker.io/token?service=registry.docker.io&scope=repository:oven/bun:pull' | bun -e 'const value = await Bun.stdin.json(); console.log(value.token)')"
curl -fsSI -H "Authorization: Bearer $TOKEN" -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' 'https://registry-1.docker.io/v2/oven/bun/manifests/1.4.3'
```

Expected `Docker-Content-Digest`: `sha256:ec06c3b6cea04192ae6770c434f668ca41d343ad19fa6472216c7b48be39c598`.

**Apt layer (2026-12-14 amendment).** The apt layer is now version-pinned against a fixed snapshot.debian.org timestamp instead of the moving deb.debian.org mirrors, which drop superseded package versions. The deb822 sources carry `Check-Valid-Until: no` so the frozen `trixie-security` Release stays usable past its expiry, and `apt-get install` names the exact `ca-certificates` and `git` versions present at that snapshot. CI additionally records the built image digest in the job summary.

### Dependency prepare

[Sandbox v1 §4.3](../contracts/sandbox-v1.md#43-dependency-preparation) defines the normative prepare behavior. In v1, the `linux-container` node performs no offline build. A cache miss without `network.prepare: registry` returns `unavailable`. Other flavours may run offline prepare inside lease isolation as the sandbox identity. A tree built inside lease isolation is never published to the shared cache.

**Fetch isolation.** Registry fetch runs only in a separate short-lived rootless Podman unit, never on the host, as an operator account or in the lease unit. The fetch unit uses the lease's allowlisted local image with `--pull=never`, the lease limits and the configured cgroup parent. It uses `--network=none` and reaches only node-configured registry origins through a node-side egress proxy on a bind-mounted Unix socket. It receives only validated dependency inputs and a separate staging area, with no lease workspace mount. In v1 the node configures public registries without credentials. Registry credential storage is deferred.

**Lease process ordering.** Before creating the fetch unit, kill all lease processes by removing the lease container and proving that it is gone. Block new lease processes until dependency views have been exposed. Lease termination stops the fetch unit. Lease execution retains the class's runtime network policy (§6 item 8), including `--network=none` when that policy is `none`.

**Lockfile policy and integrity.** Accept only the root text `bun.lock`. Reject repositories with only `bun.lockb` in v1, even if its digest matches. Allow only registry tuples at exact versions from configured registries with `sha512` integrity and workspace tuples pointing to members declared in the root manifest. The lockfile's member set must match the manifest's declared member set. Reject all other dependency specifications or tuple shapes, including git, `file:`, link and tarball dependencies. Policy failures return `reject` without quarantine.

**Patched dependencies (2026-12-10 amendment).** The original decision rejected `patchedDependencies`. This amendment allows it in the root `package.json` and `bun.lock` because repositories use Bun patches to carry local fixes to registry packages. The two maps must contain the same keys and path values, treating an omitted map as empty. Before cache lookup, return `reject` without quarantine if any member manifest declares `patchedDependencies`. Each key is `<package name>@<exact version without build metadata>` and must name an existing registry package tuple in the lockfile. Each value is a workspace-root-relative UTF-8 POSIX path ending in `.patch`, with no leading slash, empty, `.` or `..` segment, backslash or NUL. No component may be `node_modules` or `.git`, matched ASCII case-insensitively as in sandbox v1 §4.2.

Patch files are dependency inputs. As with the lockfile and manifests, the node must read them confined to the workspace root without following symlinks. Before cache lookup or fetch, enforce node-configured byte caps for each patch file and for their total size. Exceeding either cap is a policy `reject`, not `quota`, and does not trigger quarantine. An invalid map or path, or a missing or non-regular patch file, returns `reject` without quarantine.

Before cache lookup, the node must parse each patch file's unified diff headers (`---`, `+++` and `diff --git`) and interpret each target relative to the patched package's directory in the staged dependency tree. Return `reject` without quarantine if a file has no parseable header or if any target is absolute, contains an empty, `.` or `..` segment, a backslash, a NUL or a `node_modules` or `.git` component (matched ASCII case-insensitively), or would resolve outside that package directory.

Give the fetch unit the patch files at their validated relative paths with the lockfile and manifests, using the same patch bytes that were validated and hashed. Run `bun install --frozen-lockfile --ignore-scripts` with node-configured settings, ignoring repository `bunfig.toml` and `.npmrc`. Bun applies the patches during the frozen install. Run no repository code or lifecycle scripts. Require `sha512` integrity for every registry package before fetching. The frozen install verifies each fetched artifact against its lockfile integrity. A mismatch fails the fill and nothing is published.

**Cache identity.** Derive the workspace namespace from the authenticated client and lease kind, never from `repoKey`, `leaseId` or a caller-supplied namespace. The namespace is lowercase hex SHA-256 of the domain separator `cell.prepare.namespace.v1\0` followed by the client and kind in that order. Encode each field as its UTF-8 byte length in unsigned 64-bit big-endian form, then its UTF-8 bytes. Store entries and scope the exclusive fill lock and quarantine to `(client, namespace, cacheKey)`, never to `cacheKey` alone.

For `linux-container`, the node-defined `cacheKey` is lowercase hex SHA-256. Start with the domain separator `cell.prepare.cacheKey.v2\0` (`\0` denotes a NUL byte in both separators). Append each of the eight contract fields prefixed with its unsigned 64-bit big-endian byte length, in this order:

1. Raw lockfile bytes, not the request's digest text.
2. Exact Bun version.
3. Allowlisted local image digest, including the `sha256:` prefix.
4. Sandbox OS (`linux`).
5. Sandbox architecture from the lease image.
6. Lease kind.
7. Node registry configuration identity.
8. SHA-256 digest of the patch set (32 raw bytes).

Encode the six text fields as UTF-8. To compute the patch-set digest, encode the entry count as an unsigned 64-bit big-endian integer, then append the entries in ascending UTF-8 byte order of the key. Encode each entry as its key and path, each prefixed with its unsigned 64-bit big-endian UTF-8 byte length, followed by the 32 raw SHA-256 bytes of the patch file. The empty set encodes as eight zero bytes before hashing, giving the fixed digest `af5570f5a1810b7af78caf4bc70a660f0df51e42baf91d4de5b2328de0e83dfc` in hexadecimal. For repositories without patches, the eighth field is always that fixed empty-set digest and the original seven inputs are unchanged. The encoding version changes from `v1` to `v2`, and entries from the previous encoding are not reused. The contract fixes the inputs, the empty-set digest and the 64 lowercase hexadecimal output, not the node-defined encoding.

A successful prepare reports `hit: true` if it exposed a published, verified tree for the tuple without running a fetch unit. The tree may already have existed or may have been published by a concurrent filler while this verb waited. Otherwise it reports `hit: false`.

**Publish and expose.** Stage the dependency tree outside the workspace and publish it atomically only after validation. Exposing a different tree recreates the lease container with read-only binds at `/workspace/node_modules` and at `node_modules` directly under declared workspace member directories where the prepared tree contains them. Recreation terminates all lease processes and resets non-workspace writable state (the `/tmp` and `HOME` tmpfs mounts). Exposing the tree already mounted is a no-op. Clients of process-preserving kinds should prepare before starting background processes. Detach managed views before re-sync without modifying cache contents (§4.2).

A nonzero fetch unit exit, a fetch timeout, an artifact integrity verification failure, Bun failing to apply a validated patch, or a publish-time tree validation failure is a failed fill. Return `unavailable` and quarantine the tuple for 600 s. Node-side start failures return `unavailable` without quarantine. A fill aborted because the lease terminated is not a failed fill and is not quarantined.

### Related boundaries

- Keep `tsc -b` on the local fallback at the first cutover. Remote `tsc -b` needs its own shadow gate.
- Preserve streamed exec with a final authoritative result, cancellation by fresh per-lease execution ID, and lease-cgroup CPU and peak-RSS accounting.
- Preserve the dependency directions in [the architecture](../architecture.md). llamactl consumes cell as a vendored snapshot with a recorded source SHA and a CI drift check.
- The Prepare network column in §3.1 permits `registry` only for `check` and `build`. Reject an offered class whose prepare network policy is disallowed for its kind. Runtime network policy is unchanged.

This decision closes the `linux-container` cache-key scope and Prepare network policy in the v1 draft. For other flavours, cache-key inputs and whether and how to support registry fetch remain open (sandbox v1 §8). The prepare wire fields are unchanged.

## Consequences

The base layer is digest-pinned. The apt layer is pinned to a fixed Debian snapshot with exact package versions, and the node pins the resulting local digest at build time. A dependency fetch can use registry access without exposing it to lease processes, and published trees are immutable to sandbox commands. Leases of the same client and kind can reuse a tree when all eight cache-key inputs match. Recreating the lease container adds overhead when exposing a different tree. Operators or clients must exclude repositories whose dependencies require install scripts because the node uses `--ignore-scripts` and cannot detect that requirement.

The 2026-12-10 amendment makes a change to patch bytes affect the cache key even if the lockfile is unchanged. Valid patches do not grant lifecycle script execution or broaden fetch access. Even repositories without patches need a new fill before a warm hit is possible under the new encoding.

Other disagreements between the root or member `package.json` and `bun.lock` that cause the frozen install to fail are failed fills and quarantine the tuple for 600 s. The manifest files themselves are not `cacheKey` inputs. Update the lockfile to match the manifests and obtain a new `cacheKey`, or wait out the 600 s quarantine before retrying the same tuple.

CI checks that the image builds, runs Bun 1.4.3 and records the built image digest in the job summary; the backend integration test uses its own pinned images. It never pushes the image. Since the Containerfile copies nothing from the repository, the CI image build context is `images/`.

## Alternatives considered

- **Build from the moving `oven/bun:1.4.3` tag.** Rejected because later tag movement could silently change the sandbox runtime.
- **Give exec units registry access.** Rejected because arbitrary repository commands would inherit egress.
- **Run prepare in the lease container.** Rejected because lease processes and workspace writes would cross the fetch boundary.
- **Install on the host as an operator account.** Rejected because it reads the operator's HOME, package manager configuration and credentials, and bypasses fetch isolation.
- **Run package lifecycle scripts during prepare.** Rejected because scripts execute repository-controlled code while registry access is available; such repositories remain ineligible.
- **Key cache contents only by lockfile.** Rejected because Bun, image, sandbox platform and kind affect the resolved dependency tree and its isolation context.
