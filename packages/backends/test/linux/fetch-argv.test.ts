import { expect, test } from "bun:test";

import {
  fetchBunfig,
  fetchDriverSource,
  fetchUnitName,
  podmanCreateArgv,
  podmanFetchArgv,
  safeLeaseName,
} from "#linux-backend";

import { image, limits } from "./harness.js";

const lease = { container: "cell-fixture", image, limits, workspace: "/state/workspace" };
const hardening = [
  "--network=none",
  "--pull=never",
  "--image-volume=ignore",
  "--log-driver=none",
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges",
  "--read-only",
  "--read-only-tmpfs=false",
  "--entrypoint",
  '["sleep","infinity"]',
  "--init",
  "--mount",
  "type=volume,source=cell-fixture-tmp,destination=/tmp,rw,noexec,nosuid,nodev,U=true",
  "--mount",
  "type=volume,source=cell-fixture-home,destination=/home/sandbox,rw,noexec,nosuid,nodev,U=true",
  "--env",
  "HOME=/home/sandbox",
  "--pids-limit",
  "64",
  "--memory",
  "4g",
  "--cpus",
  "2",
  "--userns=auto",
  "--user=1000:1000",
];

// Kills: hardening drift in the lease argv while extracting the shared helper.
test("lease create argv retains the complete hardening and mount order", () => {
  const workspaceBind = ["--volume", "/state/workspace:/workspace:U,nosuid,nodev"];
  const end = ["--workdir", "/workspace", "--", image];
  expect(podmanCreateArgv({ ...lease, dependencies: "/state/placeholder" })).toEqual([
    "create",
    "--name",
    lease.container,
    ...hardening,
    ...workspaceBind,
    "--volume",
    "/state/placeholder:/workspace/node_modules:ro,nosuid,nodev",
    ...end,
  ]);
  expect(
    podmanCreateArgv({
      ...lease,
      dependencies: "/state/placeholder",
      cgroupParent: "fixture.slice",
      dependencyViews: {
        root: "/state/root",
        members: [{ path: "packages/a", source: "/state/a" }],
      },
    }),
  ).toEqual([
    "create",
    "--name",
    lease.container,
    ...hardening,
    "--cgroup-parent",
    "fixture.slice",
    ...workspaceBind,
    "--volume",
    "/state/root:/workspace/node_modules:ro,nosuid,nodev",
    "--volume",
    "/state/a:/workspace/packages/a/node_modules:ro,nosuid,nodev",
    ...end,
  ]);
});

const fetchArgs = {
  leaseId: "fixture",
  image,
  limits,
  staging: "/state/stage",
  control: "/run/ctl",
};

// Kills: a workspace bind, a writable control dir, a missing --network=none/--pull=never/--cap-drop, a shared cache dir, or a dropped cgroup parent in the fetch unit.
test("fetch uses the lease hardening, exactly three dedicated binds, and only a per-fill cache", () => {
  // The fetch unit shares the lease hardening with its own entrypoint and its own tmpfs volumes.
  const common = hardening.map((arg) =>
    arg === '["sleep","infinity"]'
      ? '["bun","/cell/ctl/driver.js"]'
      : arg.replace("source=cell-fixture-", "source=cell.fetch-fixture-"),
  );
  const tail = [
    "--env",
    "BUN_INSTALL_CACHE_DIR=/cell/cache",
    "--env",
    "HTTP_PROXY=http://127.0.0.1:3128",
    "--env",
    "HTTPS_PROXY=http://127.0.0.1:3128",
    "--env",
    "NO_PROXY=",
    "--env",
    "DO_NOT_TRACK=1",
    "--volume",
    "/state/stage/tree:/work:U,nosuid,nodev,noexec",
    "--volume",
    "/state/stage/cache:/cell/cache:U,nosuid,nodev,noexec",
    "--volume",
    "/run/ctl:/cell/ctl:ro,nosuid,nodev,noexec",
    "--workdir",
    "/work",
    "--",
    image,
  ];
  const prefix = ["create", "--name", "cell.fetch-fixture", ...common];
  const argv = podmanFetchArgv(fetchArgs);
  expect(argv).toEqual([...prefix, ...tail]);
  expect(argv.some((arg) => arg.includes("/workspace"))).toBe(false);
  expect(podmanFetchArgv({ ...fetchArgs, cgroupParent: "fixture.slice" })).toEqual([
    ...prefix,
    "--cgroup-parent",
    "fixture.slice",
    ...tail,
  ]);
  expect(
    argv
      .slice(3, prefix.length)
      .map((arg, index) => (arg === common[index] ? hardening[index] : arg)),
  ).toEqual(podmanCreateArgv(lease).slice(3, prefix.length));
});

// Kills: fetch/lease name collision or unsafe bind fields.
test("fetch names and bind fields cannot escape their namespaces", () => {
  expect(fetchUnitName("fetch-x")).toBe("cell.fetch-fetch-x");
  expect(fetchUnitName("fetch-x")).not.toBe(safeLeaseName("fetch-x"));
  expect(() => fetchUnitName("bad.name")).toThrow("invalid lease id");
  expect(() => podmanFetchArgv({ ...fetchArgs, image: "fixture:latest" })).toThrow();
  for (const path of ["relative", "/a:b", "/a,b", "/a/../b", "/a//b"]) {
    expect(() => podmanFetchArgv({ ...fetchArgs, staging: path })).toThrow();
    expect(() => podmanFetchArgv({ ...fetchArgs, control: path })).toThrow();
  }
});

// Kills: dropping --ignore-scripts/--frozen-lockfile, or a driver syntax error that would quarantine every fill.
test("driver starts a frozen script-free install through the socket bridge", () => {
  const driver = fetchDriverSource();
  expect(() => new Bun.Transpiler({ loader: "js" }).transformSync(driver)).not.toThrow();
  for (const value of [
    "--frozen-lockfile",
    "--ignore-scripts",
    "--config=/cell/ctl/bunfig.toml",
    "--backend=copyfile",
    "/cell/ctl/proxy.sock",
    "3128",
    "86",
  ])
    expect(driver).toContain(value);
  for (const value of ["--production", "--linker", "NPM_TOKEN", "_authToken", "npmrc"])
    expect(driver).not.toContain(value);
});

// Kills: credentials or unsorted/unquoted registry config in the unit.
test("bunfig contains only normalized public registry settings", () => {
  const registry = { default: "https://registry.example/npm", scopes: {}, auth: {} };
  expect(fetchBunfig(registry)).toBe('[install]\nregistry = "https://registry.example/npm/"\n');
  const scoped = fetchBunfig({
    ...registry,
    scopes: { "@z": "https://z.example/path", "@a": "https://a.example" },
    auth: { [registry.default]: "fixture" },
  });
  expect(scoped).toBe(
    '[install]\nregistry = "https://registry.example/npm/"\n\n[install.scopes]\n' +
      '"@a" = "https://a.example/"\n"@z" = "https://z.example/path/"\n',
  );
  expect(scoped).not.toMatch(/token|auth|fixture/u);
});
