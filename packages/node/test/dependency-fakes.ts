import type {
  CacheTuple,
  DependencyInputs,
  DependencyPreparer,
  DependencyViews,
  EntryCheck,
  FillOutcome,
  ValidatedInputs,
} from "@cell/executor";

import { createHash } from "node:crypto";

import { encode } from "./data-plane-fixtures.js";

const lockfile = {
  name: "bun.lock",
  bytes: encode(
    JSON.stringify({
      lockfileVersion: 1,
      workspaces: { "": { name: "demo" } },
      packages: {},
    }),
  ),
} as const;
const manifestSha256 = "b".repeat(64);
export const prepareArgs = {
  lockfileDigest: createHash("sha256").update(lockfile.bytes).digest("hex"),
  bun: "1.4.3",
  gitContext: null,
};
export const built = { ok: true, manifestSha256, bytes: 4096, inodes: 2 } satisfies FillOutcome;
export const failedFill = {
  ok: false,
  reason: "build_failed",
  detail: "Synthetic build failure",
} satisfies FillOutcome;

export class FakeDependencyPreparer implements DependencyPreparer {
  readonly platform = {
    os: "linux",
    arch: "amd64",
    imageDigest: "sha256:" + "a".repeat(64),
  } as const;
  readonly registryIdentity = "synthetic-registry";
  readonly registryOrigins = ["https://registry.example.org"];
  readonly fetchPermitted = true;
  readonly calls: string[] = [];
  readonly reading = Promise.withResolvers<undefined>();
  readonly filling = Promise.withResolvers<AbortSignal>();
  readonly tuples: CacheTuple[] = [];
  onFill: (signal: AbortSignal) => Promise<FillOutcome> = () => Promise.resolve(built);
  private mounted: DependencyViews | null = null;

  readInputs(): Promise<DependencyInputs> {
    this.calls.push("readInputs");
    this.reading.resolve(undefined);
    return Promise.resolve({
      lockfile,
      rootManifest: encode('{"name":"demo"}'),
      members: [],
      patches: [],
    });
  }

  checkEntry(_t: CacheTuple, digest: string): Promise<EntryCheck> {
    this.calls.push("checkEntry");
    return Promise.resolve(digest === manifestSha256 ? "valid" : "corrupt");
  }

  discard(): Promise<void> {
    this.calls.push("discard");
    return Promise.resolve();
  }

  suspend(): Promise<void> {
    this.calls.push("suspend");
    this.mounted = null;
    return Promise.resolve();
  }

  fill(tuple: CacheTuple, _inputs: ValidatedInputs, signal: AbortSignal): Promise<FillOutcome> {
    this.calls.push("fill");
    this.tuples.push(tuple);
    this.filling.resolve(signal);
    return this.onFill(signal);
  }

  expose(views: DependencyViews | null): Promise<void> {
    this.calls.push("expose");
    this.mounted = views;
    return Promise.resolve();
  }

  currentViews(): DependencyViews | null {
    return this.mounted;
  }
}
