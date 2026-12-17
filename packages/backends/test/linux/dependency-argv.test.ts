import { expect, test } from "bun:test";

import { leaseMountsReason, podmanCreateArgv, probeMountsReason } from "#linux-backend";

import { image, limits } from "./harness.js";

const base = {
  container: "cell-dependency",
  image,
  limits,
  workspace: "/state/workspace",
  dependencies: "/state/placeholder",
};

const dependencyViews = {
  root: "/state/tree/node_modules",
  members: [{ path: "packages/a", source: "/state/tree/packages/a/node_modules" }],
};

// Kills: keeping the placeholder or making dependency volume mounts writable.
test("prepared binds replace only the placeholder", () => {
  const baseline = podmanCreateArgv(base);
  const argv = podmanCreateArgv({ ...base, ...{ dependencyViews } });
  const placeholder = "/state/placeholder:/workspace/node_modules:ro,nosuid,nodev";
  const offset = baseline.indexOf(placeholder);
  expect(offset).toBeGreaterThan(0);
  expect(argv).toEqual([
    ...baseline.slice(0, offset),
    "/state/tree/node_modules:/workspace/node_modules:ro,nosuid,nodev",
    "--volume",
    "/state/tree/packages/a/node_modules:/workspace/packages/a/node_modules:ro,nosuid,nodev",
    ...baseline.slice(offset + 1),
  ]);
});

// Kills: allowing unsafe fields into Podman's colon- and comma-delimited bind arguments.
test.each(["bad:path", "bad,path", "a/../b", "/a", "a\\b", "a//b", "a/./b", "a\0b"])(
  "rejects unsafe member path %j",
  (path) => {
    expect(() =>
      podmanCreateArgv({
        ...base,
        dependencyViews: {
          ...dependencyViews,
          members: [{ path, source: "/state/member" }],
        },
      }),
    ).toThrow("unsafe dependency member path");
  },
);

const binds = [
  { source: "/state/workspace", destination: "/workspace", rw: true },
  { source: dependencyViews.root, destination: "/workspace/node_modules", rw: false },
  { source: "/state/member", destination: "/workspace/packages/a/node_modules", rw: false },
];

function observed(mounts: typeof binds): Parameters<typeof leaseMountsReason>[0] {
  return {
    HostConfig: {
      Binds: [...mounts.map(({ source }) => source), "tmp-volume", "home-volume"],
      Tmpfs: {},
    },
    Mounts: [
      ...mounts.map(({ source, destination, rw }) => ({
        Type: "bind",
        Source: source,
        Destination: destination,
        RW: rw,
        Options: ["nosuid", "nodev"],
      })),
      ...["/tmp", "/home/sandbox"].map((destination) => ({
        Type: "volume",
        Source: "/state/anonymous-volume",
        Destination: destination,
        RW: true,
        Options: ["volume-opt=type=tmpfs", "noexec", "nosuid", "nodev"],
      })),
    ],
  };
}

// Kills: a probe that accepts member binds or a lease check that ignores its exact bind set.
test("only the lease inspection accepts extra declared member binds", () => {
  const mounted = observed(binds);
  expect(leaseMountsReason(mounted, binds)).toBeUndefined();
  expect(probeMountsReason(mounted, "/state/workspace", dependencyViews.root)).toContain(
    "observed 5 binds, expected 4",
  );
  const baseline = observed(binds.slice(0, 2));
  expect(probeMountsReason(baseline, "/state/workspace", dependencyViews.root)).toBeUndefined();
  expect(leaseMountsReason(baseline, binds)).toBeDefined();
  expect(
    leaseMountsReason(
      observed([...binds, { source: "/extra", destination: "/extra", rw: false }]),
      binds,
    ),
  ).toBeDefined();
  expect(
    leaseMountsReason(observed(binds.map((bind) => ({ ...bind, rw: true }))), binds),
  ).toBeDefined();
  expect(
    leaseMountsReason(observed(binds.map((bind) => ({ ...bind, source: "/wrong" }))), binds),
  ).toBeDefined();
});
