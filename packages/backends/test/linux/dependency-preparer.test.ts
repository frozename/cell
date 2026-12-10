import { runPrepare, TupleLocks } from "@cell/executor";
import { expect, test } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { LinuxContainerBackend } from "#linux-backend";

import {
  dependencyHarness,
  digest,
  encoder,
  entry,
  fixtureOptions,
  inputs,
  openLease,
  registry,
  relax,
  signal,
  store,
  tuple,
  writeModules,
} from "./dependency-fixtures.js";
import { cleanup, harness, limits, rejectionReason } from "./harness.js";

// Kills: unconditional attachment or suspending the runtime unit when no fetcher is configured.
test("registry opts in to prepare but a default cache miss leaves the container alone", async () => {
  const plain = await harness();
  const configured = await dependencyHarness();
  try {
    const workspaceRoot = await plain.backend.createWorkspace("without-registry");
    const unit = await plain.backend.createLease({
      leaseId: "without-registry",
      kind: "check",
      limits,
      workspaceRoot,
    });
    expect(unit.dependencies).toBeUndefined();
    await unit.cleanup();
    const lease = await openLease(configured);
    await writeFile(join(lease.workspace, "bun.lock"), inputs.lockfile.bytes);
    await writeFile(join(lease.workspace, "package.json"), inputs.rootManifest);
    expect(lease.dependencies.fetchPermitted).toBe(false);
    expect(await Bun.file(join(configured.root, "dependency-cache", "staging")).exists()).toBe(
      false,
    );
    expect(
      await runPrepare({
        bun: "1.4.3",
        lockfileDigest: digest(inputs.lockfile.bytes),
        preparer: lease.dependencies,
        leaseId: "dependency-lease",
        client: tuple.client,
        namespace: tuple.namespace,
        kind: "check",
        prepareNetwork: "registry",
        nowS: () => 0,
        leaseError: () => undefined,
        signal,
        retire: () => {
          throw new Error("unexpected retirement");
        },
        locks: new TupleLocks(),
        store: store(),
      }),
    ).toMatchObject({ ok: false, error: { code: "unavailable" } });
    expect((await readFile(configured.argvLog, "utf8")).split("\n")).not.toContain("rm");
    await lease.dependencies.suspend();
    expect(await lease.dependencies.fill(tuple, inputs, signal)).toEqual({
      ok: false,
      reason: "unavailable",
      detail: "fetch unit not implemented",
    });
    expect(await Bun.file(join(configured.root, "dependency-cache", "staging")).exists()).toBe(
      false,
    );
  } finally {
    await cleanup(plain.root);
    await cleanup(configured.root);
  }
});

// Kills: invoking the fetcher without first suspending the lease.
test("fill without suspension refuses before invoking the fetcher", async () => {
  let fetches = 0;
  const state = await dependencyHarness({
    dependencyOptions: {
      dependencyFetcher: () => {
        fetches += 1;
        return Promise.resolve({ ok: false, reason: "build_failed", detail: "unexpected fetch" });
      },
    },
  });
  try {
    const { dependencies } = await openLease(state);
    const result = await dependencies.fill(tuple, inputs, signal);
    expect(fetches).toBe(0);
    expect(result).toEqual({ ok: false, reason: "unavailable", detail: "lease not suspended" });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: per-lease image inspection, skipped architecture validation, or use of the image name as the digest.
test("architecture is validated and cached across leases", async () => {
  const state = await dependencyHarness();
  const invalid = await dependencyHarness({ dependencyArchitecture: "ARM-64" });
  try {
    const first = await openLease(state, "first");
    const second = await openLease(state, "second");
    expect(() => first.dependencies.platform).toThrow("architecture is unknown");
    await Promise.all([
      first.dependencies.readInputs(signal),
      second.dependencies.readInputs(signal),
    ]);
    expect(first.dependencies.platform).toEqual({
      imageDigest: `sha256:${"a".repeat(64)}`,
      os: "linux",
      arch: "amd64",
    });
    expect(second.dependencies.platform).toEqual(first.dependencies.platform);
    expect((await readFile(state.argvLog, "utf8")).match(/\{\{\.Architecture\}\}/gu)).toHaveLength(
      1,
    );
    expect(
      await rejectionReason((await openLease(invalid)).dependencies.readInputs(signal)),
    ).toContain("architecture unavailable");
  } finally {
    await cleanup(state.root);
    await cleanup(invalid.root);
  }
});

// Kills: accepting unsafe cache root configurations.
test("cache paths cannot overlap workspace or placeholder roots", async () => {
  const state = await dependencyHarness();
  try {
    const options = fixtureOptions(state.root);
    for (const path of [
      "../outside",
      ".",
      "workspaces",
      "workspaces/child",
      "dependencies/child",
      "other:cache",
    ]) {
      expect(
        () =>
          new LinuxContainerBackend({ ...options, dependencyCacheRoot: join(state.root, path) }),
      ).toThrow("cache root");
    }
    expect(
      () =>
        new LinuxContainerBackend({
          ...options,
          workspaceRoot: join(state.root, "cache/workspaces"),
          dependencyCacheRoot: join(state.root, "cache"),
        }),
    ).toThrow("cache root");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: accepting registry credentials or an invalid registry URL.
test("only public, valid registry configuration is accepted", async () => {
  expect(
    await rejectionReason(
      dependencyHarness({ dependencyOptions: { registry: { ...registry, default: "not a URL" } } }),
    ),
  ).toContain("Invalid registry URL");
  expect(
    await rejectionReason(
      dependencyHarness({
        dependencyOptions: {
          registry: { ...registry, auth: { [registry.default]: "example fixture" } },
        },
      }),
    ),
  ).toContain("registry credentials are not supported in v1");
});

// Kills: changing validated bytes before fetch or failing to publish the manifest hash.
test("staging gives the fetcher only exact validated inputs and an empty cache", async () => {
  const patch = {
    key: "pkg@1.0.0",
    path: "patches/pkg.patch",
    bytes: encoder.encode("patch bytes"),
  };
  const member = { path: "packages/a", manifest: encoder.encode('{"name":"a"}') };
  const state = await dependencyHarness({
    dependencyOptions: {
      dependencyFetcher: async ({ staging }) => {
        const tree = join(staging, "tree");
        expect((await readdir(tree)).sort()).toEqual([
          "bun.lock",
          "package.json",
          "packages",
          "patches",
        ]);
        expect(await readdir(join(staging, "cache"))).toEqual([]);
        for (const [name, bytes] of [
          ["bun.lock", inputs.lockfile.bytes],
          ["package.json", inputs.rootManifest],
          [patch.path, patch.bytes],
          [`${member.path}/package.json`, member.manifest],
        ] as const) {
          expect(Uint8Array.from(await readFile(join(tree, name)))).toEqual(Uint8Array.from(bytes));
        }
        await writeModules(staging);
        return { ok: true };
      },
    },
  });
  try {
    const { dependencies } = await openLease(state);
    expect(dependencies.fetchPermitted).toBe(true);
    await dependencies.suspend();
    const fill = await dependencies.fill(
      tuple,
      { ...inputs, patches: [patch], members: [member] },
      signal,
    );
    expect(fill).toMatchObject({
      ok: true,
      manifestSha256: digest(await readFile(join(entry(state.root), "manifest.json"))),
    });
  } finally {
    await relax(join(state.root, "dependency-cache"));
    await cleanup(state.root);
  }
});

// Kills: leaking staging or rewriting a failed or aborted fetch outcome.
test.each(["build_failed", "aborted"] as const)("cleans staging after %s", async (reason) => {
  const abort = new AbortController();
  const state = await dependencyHarness({
    dependencyOptions: {
      dependencyFetcher: ({ signal: fetchSignal }) => {
        expect(fetchSignal).toBe(abort.signal);
        if (reason === "aborted") abort.abort();
        return Promise.resolve({ ok: false, reason: "build_failed", detail: "fixture failure" });
      },
    },
  });
  try {
    const { dependencies } = await openLease(state);
    await dependencies.suspend();
    const result = await dependencies.fill(tuple, inputs, abort.signal);
    expect(result).toEqual({
      ok: false,
      reason,
      detail: reason === "aborted" ? "Dependency fill was aborted" : "fixture failure",
    });
    expect(await readdir(join(state.root, "dependency-cache", "staging"))).toEqual([]);
  } finally {
    await cleanup(state.root);
  }
});
