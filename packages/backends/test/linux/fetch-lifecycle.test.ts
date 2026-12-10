import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { dependencyHarness, inputs, openLease, signal, tuple } from "./dependency-fixtures.js";
import { cleanup, rejectionReason } from "./harness.js";

async function waitFor(path: string): Promise<void> {
  const end = Date.now() + 5000;
  while (!(await Bun.file(path).exists())) {
    if (Date.now() >= end) throw new Error("fake Podman did not reach start");
    await Bun.sleep(20);
  }
}

// Kills: a fetch unit surviving lease release.
test("lease cleanup removes the registered fetch unit before the lease container", async () => {
  const control = await mkdtemp("/tmp/cfu-");
  const f = await dependencyHarness({ dependencyOptions: { dependencyFetchControlRoot: control } });
  const resume = (): Promise<void> => writeFile(join(f.root, "fetch-start-release"), "");
  try {
    const { unit, dependencies } = await openLease(f);
    await dependencies.suspend();
    await writeFile(join(f.root, "fetch-start-block"), "");
    const filling = dependencies.fill(tuple, inputs, signal);
    try {
      await waitFor(join(f.root, "fetch-started"));
      const before = (await readFile(f.argvLog, "utf8")).length;
      await unit.cleanup();
      const release = (await readFile(f.argvLog, "utf8")).slice(before);
      expect(release.match(/rm\n--force\n--volumes\n--time\n0\n[^\n]+/gu)).toEqual([
        "rm\n--force\n--volumes\n--time\n0\ncell.fetch-dependency-lease",
        "rm\n--force\n--volumes\n--time\n0\ncell-dependency-lease",
      ]);
    } finally {
      await resume();
      expect(await filling).toMatchObject({ ok: false, reason: "aborted" });
    }
    expect(await readdir(join(f.root, "dependency-cache", "staging"))).toEqual([]);
    expect(await readdir(control)).toEqual([]);
  } finally {
    await cleanup(control);
    await cleanup(f.root);
  }
});

// Kills: forgetting an unproven fetch unit, or releasing a slot whose fetch unit may still run.
test("unproven fetch removal retires the lease and is retried by release", async () => {
  const control = await mkdtemp("/tmp/cfu-");
  const f = await dependencyHarness({ dependencyOptions: { dependencyFetchControlRoot: control } });
  try {
    const { dependencies } = await openLease(f);
    await dependencies.suspend();
    await writeFile(join(f.root, "fetch-rm-fail"), "");
    expect(await rejectionReason(dependencies.fill(tuple, inputs, signal))).toMatch(
      /^Error: slot must be retired:/u,
    );
    expect(await readdir(control)).toEqual([]);
    const before = (await readFile(f.argvLog, "utf8")).length;
    expect(await rejectionReason(f.backend.releaseUnit("dependency-lease"))).toMatch(
      /^Error: slot must be retired:/u,
    );
    const release = (await readFile(f.argvLog, "utf8")).slice(before);
    expect(release).toContain("rm\n--force\n--volumes\n--time\n0\ncell.fetch-dependency-lease");
    expect(release).not.toContain("\ncell-dependency-lease\n");
  } finally {
    await cleanup(control);
    await cleanup(f.root);
  }
});
