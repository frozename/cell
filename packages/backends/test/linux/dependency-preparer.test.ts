import { InputSlots, runPrepare, TupleLocks } from "@cell/executor";
import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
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

// Kills: unconditional attachment, a missing default fetcher, or suspending the unit when no fetch can run.
test("registry opts in to prepare with the podman fetch unit as default", async () => {
  const plain = await harness();
  const control = await mkdtemp("/tmp/cfu-");
  const configured = await dependencyHarness({
    dependencyOptions: { dependencyFetchControlRoot: control },
  });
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
    expect(lease.dependencies.fetchPermitted).toBe(true);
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
        prepareNetwork: "none",
        nowS: () => 0,
        leaseError: () => undefined,
        signal,
        retire: () => {
          throw new Error("unexpected retirement");
        },
        locks: new TupleLocks(),
        slots: new InputSlots(),
        store: store(),
      }),
    ).toMatchObject({ ok: false, error: { code: "unavailable" } });
    expect((await readFile(configured.argvLog, "utf8")).split("\n")).not.toContain("rm");
    await writeFile(join(configured.root, "dependency-create-fail"), "");
    await lease.dependencies.suspend();
    expect(await lease.dependencies.fill(tuple, inputs, signal)).toEqual({
      ok: false,
      reason: "unavailable",
      detail: "Dependency fetch unit unavailable",
    });
    expect(await readdir(join(configured.root, "dependency-cache", "staging"))).toEqual([]);
    expect(await readdir(control)).toEqual([]);
    expect(await readFile(configured.argvLog, "utf8")).toContain("cell.fetch-dependency-lease");
  } finally {
    await cleanup(plain.root);
    await cleanup(configured.root);
    await cleanup(control);
  }
});

// Kills: surfacing FillOutcome.detail in the client-visible prepare error.
test("prepare returns a fixed unavailable error for a failed fill", async () => {
  let fetches = 0;
  const state = await dependencyHarness({
    dependencyOptions: {
      dependencyFetcher: () => {
        fetches += 1;
        return Promise.resolve({
          ok: false,
          reason: "build_failed",
          detail: "operator-only fixture diagnostic",
        });
      },
    },
  });
  try {
    const { dependencies, workspace } = await openLease(state);
    await writeFile(join(workspace, "bun.lock"), inputs.lockfile.bytes);
    await writeFile(join(workspace, "package.json"), inputs.rootManifest);
    expect(
      await runPrepare({
        bun: "1.4.3",
        lockfileDigest: digest(inputs.lockfile.bytes),
        preparer: dependencies,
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
        slots: new InputSlots(),
        store: store(),
      }),
    ).toEqual({
      ok: false,
      error: { code: "unavailable", sshExit: 69, message: "Dependency prepare unavailable" },
    });
    expect(fetches).toBe(1);
  } finally {
    await cleanup(state.root);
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

// Kills: accepting HTTP registry userinfo as part of a loopback authority.
test.each(["http://127.0.0.1@evil.example/", "http://[::1]:4873@evil.example/"] as const)(
  "rejects registry userinfo in %s",
  async (url) => {
    expect(
      await rejectionReason(
        dependencyHarness({ dependencyOptions: { registry: { ...registry, default: url } } }),
      ),
    ).toContain("Invalid registry URL");
  },
);

// Kills: plaintext non-loopback registries or malformed scope keys reaching the unit config.
test("public scopes and loopback plaintext registry origins are validated", async () => {
  expect(
    await rejectionReason(
      dependencyHarness({
        dependencyOptions: { registry: { ...registry, default: "http://registry.example/" } },
      }),
    ),
  ).toContain("plain-http registry origins must be loopback IP literals");
  expect(
    await rejectionReason(
      dependencyHarness({
        dependencyOptions: { registry: { ...registry, scopes: { "@fx": "http://127.1/" } } },
      }),
    ),
  ).toContain("plain-http registry origins must be loopback IP literals");
  expect(
    await rejectionReason(
      dependencyHarness({
        dependencyOptions: { registry: { ...registry, scopes: { scope: registry.default } } },
      }),
    ),
  ).toContain("Invalid registry scope");
  const f = await dependencyHarness({
    dependencyOptions: {
      registry: {
        default: "http://127.0.0.1:4873/",
        scopes: { "@fx": "https://registry.example/" },
        auth: {},
      },
    },
  });
  try {
    const { dependencies, unit } = await openLease(f);
    expect(dependencies.registryOrigins).toEqual([
      "http://127.0.0.1:4873",
      "https://registry.example",
    ]);
    await unit.cleanup();
  } finally {
    await cleanup(f.root);
  }
});

// Kills: invalid control paths or deadlines reaching the first fill.
test("fetch control root and timeout options are checked at construction", async () => {
  const f = await dependencyHarness();
  try {
    const options = fixtureOptions(f.root);
    for (const path of ["relative", "/a/../b", "/a,b", "/" + "a".repeat(64)]) {
      expect(
        () => new LinuxContainerBackend({ ...options, dependencyFetchControlRoot: path }),
      ).toThrow("dependency fetch control root is invalid");
    }
    for (const timeout of [0, 1.5, Number.POSITIVE_INFINITY]) {
      expect(
        () => new LinuxContainerBackend({ ...options, dependencyFetchTimeoutMs: timeout }),
      ).toThrow("dependency fetch deadline must be a positive integer");
    }
  } finally {
    await cleanup(f.root);
  }
});
