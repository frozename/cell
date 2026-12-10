# 0007. Pin the Linux sandbox image and dependency prepare boundary

- Status: proposed
- Date: 2026-12-09

## Context

The Linux container backend needs a pinned runtime image, and dependency installation needs registry access without granting that access to repository processes. The current prepare wire shapes already exist in the v1 contract, but §8 leaves non-Linux cache-key scope and the Prepare-network catalogue column open. D3/D4/D5 have established the streaming exec protocol, execution-ID-addressable cancellation, and cgroup CPU and peak-RSS accounting; this decision builds on those merged slices.

## Decision

### Linux image

Build `images/Containerfile` from the multi-architecture OCI index for `oven/bun:1.4.3`, pinned to `sha256:ec06c3b6cea04192ae6770c434f668ca41d343ad19fa6472216c7b48be39c598`. The Containerfile installs `git` and `ca-certificates` and runs as the base image's UID and GID 1000. A node builds the image locally and records the resulting local image digest in its allowlist, whose entry format is `name@sha256:<64 lowercase hex characters>`. Runtime units use the allowlisted local image with `--pull=never`; the node does not push the image to a registry.

The digest was checked on the Docker Hub image detail page for the amd64 manifest, which reports the index digest above and platform manifest `sha256:c017a211c49a21adc0e49dda7b60ac8112887c3d9465e01427f434ed107c830e`. The following anonymous registry request reproduces the index-header check (no credentials are required):

```sh
TOKEN="$(curl -fsSL 'https://auth.docker.io/token?service=registry.docker.io&scope=repository:oven/bun:pull' | bun -e 'const value = await Bun.stdin.json(); console.log(value.token)')"
curl -fsSI -H "Authorization: Bearer $TOKEN" -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' 'https://registry-1.docker.io/v2/oven/bun/manifests/1.4.3'
```

Expected `Docker-Content-Digest`: `sha256:ec06c3b6cea04192ae6770c434f668ca41d343ad19fa6472216c7b48be39c598`.

### Dependency prepare (DEC-5)

An opted-in `network.prepare: registry` prepare runs in its own short-lived isolation unit. It runs `bun install --frozen-lockfile --ignore-scripts` against validated dependency inputs and node-configured registry settings. It ignores repository `bunfig.toml` and `.npmrc`, rejects git, `file:`, link and tarball dependencies, and executes no lifecycle scripts or repository code. Repositories requiring install scripts are an operator/client obligation outside the node contract: the node cannot detect that requirement because it runs with `--ignore-scripts` and has no repository handle.

The dependency tree is staged outside the workspace and published atomically under its cache key only after validation. Before publication, the node verifies every fetched artifact against the lockfile's integrity hashes and publishes nothing on mismatch. The general rule exposes the published tree read-only at the managed locations defined in §4.3: the sandbox root from `hello` and declared package-workspace members. For `linux-container`, mount `/workspace/node_modules` read-only and run the fetch in a separate short-lived Podman unit. Exec units keep the class's runtime network policy (§6 item 8); on `linux-container` with runtime `none`, they use `--network=none`. Before a network-enabled prepare begins, all lease processes are stopped and new ones are held until the prepare unit exits; lease termination stops the fetch unit. A fill aborted because the lease terminated is not a failed build and is not quarantined.

For `linux-container`, `CacheKey` is lowercase hex SHA-256 over the raw lockfile bytes, exact Bun version, local image digest, sandbox OS, sandbox architecture, kind and node registry configuration identity. The node defines the encoding; the contract fixes these inputs and the 64 lowercase hexadecimal output only. Cache-key inputs for other flavours remain open. The lockfile bytes are used directly, not the request's digest text. The node stores entries under the authenticated client and workspace namespace, with `CacheKey` identifying the content within that namespace. The exclusive fill lock and 600 s quarantine are scoped to the tuple (authenticated client, workspace namespace, `CacheKey`), never to `CacheKey` alone. A failed build quarantines only that tuple. Per-repository sharing via `repoKey` is intentionally given up for now so repository identity stays out of client-controlled key input; `repoKey` currently has no effect on prepare. The general rule exposes the published tree read-only at the managed locations defined in §4.3: the sandbox root from `hello` and declared package-workspace members.

`PrepareRequest` and `PrepareResponse` retain the existing §4.3 wire fields. The contract adds a `CacheKey` schema and validates response keys with it; this is a pre-publication draft change and does not bump the contract version.

### Other D2 boundaries

- Keep `tsc -b` on the local fallback at the first cutover (DEC-6). Remote `tsc -b` requires a later slice and its own shadow gate.
- Preserve the D3/D4/D5 merged design: stream exec output with a final authoritative result, address cancellation by fresh per-lease execution ID, and report CPU time and peak RSS from the lease cgroup.
- `@cell/node` may import `@cell/contract`, `@cell/executor` and `@cell/backends`. This row and direction already exist in `docs/architecture.md`; no architecture edit is needed.
- llamactl consumes cell as a vendored snapshot with a recorded source SHA and a CI drift check (DEC-2).
- Add `Prepare network` to the §3.1 catalogue. `check` and `build` may opt into `registry`; all kinds other than `check` and `build` require `none`. A node must reject an offered class whose prepare network policy is disallowed for its kind. Runtime network policy remains unchanged.

This ADR closes the Linux-container §8 `cacheKey` scope and Prepare-network column items. It leaves cache-key inputs for other flavours, the sandbox OS by flavour and `git-in` ref open. It also leaves the other listed open issues open, including `darwin-native` root-path disclosure and runtime paths, port-0 loopback behavior, ADR status follow-ups, the section 6 editorial cleanup, and the later fixture source-path update.

## Consequences

The base layer is digest-pinned; the apt layer follows Debian and the node pins the resulting local digest at build time. A dependency fetch can use registry access without exposing it to lease processes, and installed trees become immutable to sandbox commands. Linux-container cache identity changes with the lockfile bytes, Bun version, image, sandbox platform, kind and registry configuration identity. Cache entries, fill locks and quarantines are scoped per authenticated client and workspace namespace, and per-repository sharing via `repoKey` is intentionally given up for now so repository identity stays out of client-controlled key input; `repoKey` currently has no effect on prepare. Repositories requiring install scripts are an operator/client obligation outside the node contract; the node cannot detect the requirement because prepare runs with `--ignore-scripts` and has no repository handle. The first remote cutover still uses local `tsc -b`.

CI checks only that the image builds and runs Bun 1.4.3; the backend integration test uses its own pinned images. It never pushes the image. Since the Containerfile copies nothing from the repository, the CI image build context is `images/`.

## Alternatives considered

- **Build from the moving `oven/bun:1.4.3` tag.** Rejected because later tag movement could silently change the sandbox runtime.
- **Give exec units registry access.** Rejected because arbitrary repository commands would inherit egress.
- **Run prepare in the lease container.** Rejected because lease processes and workspace writes would cross the fetch boundary.
- **Run package lifecycle scripts during prepare.** Rejected because scripts execute repository-controlled code while registry access is available; such repositories remain ineligible.
- **Key cache contents only by lockfile.** Rejected because Bun, image, sandbox platform and kind affect the resolved dependency tree and its isolation context.
