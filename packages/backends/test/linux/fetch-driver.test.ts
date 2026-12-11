import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { fetchBunfig, fetchDriverSource, startRegistryProxy } from "#linux-backend";

import { openRegistry, slowTarPath } from "../linux-real/registry-fixture.js";

const bun = Bun.argv[0] ?? "bun";

async function writeDriver(root: string, registry: string): Promise<string> {
  const config = join(root, "bunfig.toml");
  const driver = join(root, "driver.js");
  const source = fetchDriverSource()
    // Run the emitted bridge unchanged, apart from its container paths and port.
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
