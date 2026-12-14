# Lease database fixtures

Each `<pin>.sql` file is a deterministic dump of a lease database built by the
`LeaseStore` of the Cell checkout at that commit, captured by `capture.ts`.
`manifest.json` maps every committed fixture to its source pin and recorded
`user_version`.

`lease-upgrade.test.ts` replays each fixture and opens it with the current
build, so a schema change must keep every pinned fixture's leases and events
intact through migration.

When the vendored pin moves, capture a fixture for the new pin **before** the
pin advances and append its manifest entry:

```sh
bun packages/node/test/fixtures/lease-db/capture.ts --source <checkout> --out packages/node/test/fixtures/lease-db/<pin>.sql
```

`<checkout>` is a worktree of this repository at the pin with dependencies
installed (`bun install --frozen-lockfile`). The dump is byte-stable across
runs; regenerate only through `capture.ts`, never by hand.
