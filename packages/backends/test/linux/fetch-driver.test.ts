import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  FETCH_DRIVER_SCRATCH_UNPROVEN,
  fetchBunfig,
  fetchDriverSource,
  fetchScratchExpectations,
  startRegistryProxy,
} from "#linux-backend";

import { openRegistry, slowTarPath } from "../linux-real/registry-fixture.js";

const bun = Bun.argv[0] ?? "bun";

async function writeDriver(root: string, registry: string): Promise<string> {
  const config = join(root, "bunfig.toml");
  const driver = join(root, "driver.js");
  const source = fetchDriverSource()
    // Run the emitted bridge unchanged, apart from its container paths and port. The host has no
    // sandbox scratch mounts, so the scratch check is covered by its own tests below.
    .replace("if (!scratchMountsProven()) process.exit(87);\n", "")
    .replace('"/cell/ctl/proxy.sock"', JSON.stringify(join(root, "proxy.sock")))
    .replace('"--config=/cell/ctl/bunfig.toml"', JSON.stringify("--config=" + config))
    .replace('"/work"', JSON.stringify(root))
    .replace('"/home/sandbox"', JSON.stringify(root))
    .replace('"/cell/cache"', JSON.stringify(join(root, "driver-cache")))
    .replace("bridge.listen(3128,", "bridge.listen(0,")
    .replaceAll('"http://127.0.0.1:3128"', '"http://127.0.0.1:" + bridge.address().port');
  await Promise.all([
    mkdir(join(root, "driver-cache")),
    writeFile(driver, source),
    writeFile(config, fetchBunfig({ default: registry, scopes: {}, auth: {} })),
    writeFile(join(root, "package.json"), JSON.stringify({ dependencies: { slow: "1.0.0" } })),
  ]);
  const lock = Bun.spawn(
    [bun, "install", "--lockfile-only", "--ignore-scripts", "--config=" + config],
    {
      cwd: root,
      env: { HOME: root, BUN_INSTALL_CACHE_DIR: join(root, "lock-cache") },
      stdout: "ignore",
      stderr: "pipe",
      timeout: 10_000,
    },
  );
  const [code, stderr] = await Promise.all([lock.exited, new Response(lock.stderr).text()]);
  if (code !== 0) throw new Error("Fixture lockfile generation failed: " + stderr);
  return driver;
}

// Kills: half-closing the registry socket before Bun install receives a held tarball.
test("a frozen Bun install waits for the held tarball through the fetch driver bridge", async () => {
  const root = await mkdtemp("/tmp/cfd-");
  const registry = await openRegistry();
  try {
    const driver = await writeDriver(root, registry.home);
    const proxy = await startRegistryProxy({
      socketPath: join(root, "proxy.sock"),
      origins: [registry.home],
    });
    const release = registry.holdSlow();
    const before = registry.count(slowTarPath);
    const requests = (): number => registry.count(slowTarPath) - before;
    const install = Bun.spawn([bun, driver], {
      stdout: "ignore",
      stderr: "pipe",
      timeout: 20_000,
    });
    const stderr = new Response(install.stderr).text();
    try {
      const deadline = performance.now() + 5_000;
      while (requests() === 0 && install.exitCode === null && performance.now() < deadline)
        await Bun.sleep(20);
      expect(requests()).toBeGreaterThan(0);
      await Bun.sleep(5_500);
      expect({ exitCode: install.exitCode, slowRequests: requests() }).toEqual({
        exitCode: null,
        slowRequests: 1,
      });
      release();
      const [code, detail] = await Promise.all([install.exited, stderr]);
      expect(code, detail).toBe(0);
      expect(requests()).toBe(1);
      expect(proxy.stats().allowed).toBe(1);
      expect(await readFile(join(root, "node_modules", "slow", "index.js"), "utf8")).toBe(
        'module.exports = "slow";\n',
      );
    } finally {
      release();
      if (install.exitCode === null) install.kill();
      await Promise.all([install.exited, stderr, proxy.stop()]);
    }
  } finally {
    await registry.close();
    await rm(root, { recursive: true, force: true });
  }
}, 35_000);

const scratchCall = "if (!scratchMountsProven()) process.exit(87);\n";
const scratchMounts = 'const scratchMounts = ["/tmp", "/home/sandbox"];';

const statfsCall = "const stats = statfsSync(path);";
/** What the fake statfs reports for each stand-in mount: a 576 KiB, 2048-inode tmpfs. */
const reported = { bsize: 65_536, blocks: 9, files: 2048 };

/**
 * Runs only the driver's scratch check, against two host directories standing in for /tmp and
 * /home/sandbox, a fake mountinfo, a fake statfs, and a scratch.json, and returns its exit status.
 */
async function runScratchCheck(
  root: string,
  mountinfo: (first: string, second: string) => string,
  expected: (first: string, second: string) => string,
): Promise<number> {
  const first = join(root, "first");
  const second = join(root, "second");
  await Promise.all([mkdir(first), mkdir(second)]);
  const source = fetchDriverSource();
  expect(source).toContain(scratchCall);
  expect(source).toContain(scratchMounts);
  expect(source).toContain(statfsCall);
  const check = source
    .replace(scratchCall, `process.exit(scratchMountsProven() ? 0 : 87);\n`)
    .replace(scratchMounts, `const scratchMounts = ${JSON.stringify([first, second])};`)
    .replace('"/cell/ctl/scratch.json"', JSON.stringify(join(root, "scratch.json")))
    .replace('"/proc/self/mountinfo"', JSON.stringify(join(root, "mountinfo")))
    .replace(statfsCall, `const stats = ${JSON.stringify(reported)};`);
  await Promise.all([
    writeFile(join(root, "driver.js"), check),
    writeFile(join(root, "mountinfo"), mountinfo(first, second)),
    writeFile(join(root, "scratch.json"), expected(first, second)),
  ]);
  const run = Bun.spawn([bun, join(root, "driver.js")], { stdout: "ignore", stderr: "ignore" });
  return await run.exited;
}

const hardened = (first: string, second: string, firstType = "tmpfs", flags = "noexec,"): string =>
  [
    "1 0 0:1 / / ro,nosuid,nodev - overlay overlay rw",
    `2 1 0:2 / ${first} rw,nosuid,nodev,${flags}relatime - ${firstType} tmpfs rw`,
    `3 1 0:3 / ${second} rw,nosuid,nodev,noexec,relatime - tmpfs tmpfs rw`,
    "",
  ].join("\n");

function caps(scenario: string): { bytes: number; inodes: number } {
  return {
    bytes: reported.blocks * reported.bsize + (scenario === "size" ? 131_072 : 0),
    inodes: reported.files + (scenario === "inodes" ? 1 : 0),
  };
}

// Kills: a driver that installs into a /tmp or /home/sandbox that is not the bounded tmpfs, or one
// that refuses mounts that match.
test.each([
  ["matching mounts and caps", "pass"],
  ["matching mounts with no caps set", "uncapped"],
  ["a host directory under /tmp", "type"],
  ["a /tmp without noexec", "flags"],
  ["an inode total off the cap", "inodes"],
  ["a size two pages off the cap", "size"],
  ["a missing mount", "missing"],
  ["an unreadable scratch file", "unreadable"],
] as const)("the fetch driver's scratch check: %s", async (_case, scenario) => {
  const root = await mkdtemp("/tmp/cfs-");
  try {
    const code = await runScratchCheck(
      root,
      (first, second) =>
        scenario === "missing"
          ? hardened(first, join(root, "elsewhere"))
          : hardened(
              first,
              second,
              scenario === "type" ? "ext4" : "tmpfs",
              scenario === "flags" ? "" : "noexec,",
            ),
      () =>
        scenario === "unreadable"
          ? "not json"
          : scenario === "uncapped"
            ? fetchScratchExpectations([{}, {}])
            : fetchScratchExpectations([caps(scenario), caps("pass")]),
    );
    expect(code).toBe(
      scenario === "pass" || scenario === "uncapped" ? 0 : FETCH_DRIVER_SCRATCH_UNPROVEN,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: a driver that runs the install before proving its scratch mounts.
test("the fetch driver proves its scratch mounts before anything else", async () => {
  const root = await mkdtemp("/tmp/cfs-");
  try {
    await writeFile(join(root, "driver.js"), fetchDriverSource());
    const run = Bun.spawn([bun, join(root, "driver.js")], { stdout: "ignore", stderr: "ignore" });
    expect(await run.exited).toBe(FETCH_DRIVER_SCRATCH_UNPROVEN);
    expect(fetchDriverSource().indexOf(scratchCall)).toBeLessThan(
      fetchDriverSource().indexOf("createServer("),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
