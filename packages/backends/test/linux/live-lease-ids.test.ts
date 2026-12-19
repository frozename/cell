import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { runPodmanProcess, safeLeaseName } from "#linux-backend";

import { cleanup, harness } from "./harness.js";

async function withInventory(
  script: string,
  check: (list: () => Promise<ReadonlySet<string>>) => Promise<void>,
  timeout = false,
): Promise<void> {
  const { backend, root } = await harness({
    internals: {
      run: (request) => {
        expect(request.argv.slice(5)).toEqual(["ps", "--all", "--format", "json"]);
        expect(request.timeoutMs).toBeGreaterThan(0);
        expect(request.outputMaxBytes).toBeGreaterThan(0);
        return runPodmanProcess(timeout ? { ...request, timeoutMs: 50 } : request);
      },
    },
  });
  try {
    await writeFile(join(root, "bin", "podman"), `#!/bin/sh\n${script}\n`);
    await check(() => backend.listLiveLeaseIds());
  } finally {
    await cleanup(root);
  }
}

// Kills: listing only running containers, returning names instead of IDs, ignoring lease-owned
// fetch units, or treating a current probe as a lease while missing an ambiguous legacy probe name.
test("inventory lists lease IDs for lease and fetch units, even for stopped containers", async () => {
  const rows = [
    { Names: [safeLeaseName("First_1")], State: "running" },
    { Names: [safeLeaseName("second-2")], State: "exited" },
    { Names: ["cell.fetch-third", "cell-probe-legacy"] },
    { Names: ["other-third", "cell-", "cell-invalid.id", "cell.probe-check", "cell.fetch-"] },
  ];
  await withInventory(`printf '%s' '${JSON.stringify(rows)}'`, async (list) => {
    expect(await list()).toEqual(new Set(["First_1", "second-2", "third", "probe-legacy"]));
  });
});

// Kills: rejecting a pre-existing lease id merely because it starts with the legacy probe prefix.
test("legacy probe-prefixed lease IDs keep their lookup and teardown name", () => {
  expect(safeLeaseName("probe-smoke")).toBe("cell-probe-smoke");
});

// Kills: treating a legitimate empty inventory as an error.
test("an explicit empty Podman inventory proves no containers remain", async () => {
  await withInventory("printf '[]'", async (list) => {
    expect(await list()).toEqual(new Set());
  });
});

// Kills: accepting partial output, a failed command, or malformed JSON as evidence of absence.
test.each([
  ["non-zero exit", "printf '[]'; exit 125", false],
  ["timeout", "printf '[]'; exec /bin/sleep 3", true],
  [
    "output limit",
    "printf '[]'; /usr/bin/head -c 1100000 /dev/zero | /usr/bin/tr '\\000' ' '",
    false,
  ],
  ["invalid JSON", "printf '['", false],
  ["unexpected row shape", `printf '%s' '[{"Names":[]},{"Names":[42]}]'`, false],
] as const)("inventory rejects %s", async (_scenario, script, timeout) => {
  await withInventory(
    script,
    async (list) => {
      let failure: unknown;
      try {
        await list();
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(Error);
    },
    timeout,
  );
});
