import type { ArchiveEntry } from "@cell/executor";

import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type CommandRequest, runPodmanProcess } from "#linux-backend";

import { inputs, openLease, registry, signal } from "./dependency-fixtures.js";
import { cleanup, harness, limits } from "./harness.js";
import { helperFs, stubRuntime } from "./helper-test-runtime.js";

async function compiledHarness(
  root: string,
  run?: (request: CommandRequest) => ReturnType<typeof runPodmanProcess>,
): ReturnType<typeof harness> {
  const bun = Bun.argv[0];
  if (bun === undefined) throw new Error("test runtime unavailable");
  const executable = await realpath(bun);
  return await harness({
    workspaceSync: true,
    helperEntry: { executable },
    dependencyOptions: { registry },
    internals: {
      helperRuntime: {
        ...stubRuntime(root, executable),
        fs: helperFs(root, undefined, executable),
      },
      ...(run === undefined ? {} : { run }),
    },
  });
}

// Kills: leaving the workspace publisher or marker on source argv, or dropping the fixture's action tail.
test("compiled-entry applier publishes through the fake Podman", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cell-helper-harness-")));
  try {
    const state = await compiledHarness(root);
    try {
      const leaseId = "compiled-publish";
      const workspaceRoot = join(state.root, "workspaces", leaseId);
      await mkdir(workspaceRoot);
      const unit = await state.backend.createLease({
        kind: "terminal",
        leaseId,
        limits,
        workspaceRoot,
      });
      const applier = unit.workspaceApplier;
      if (applier?.applyBatch === undefined) throw new Error("missing workspace applier");
      const data = new TextEncoder().encode("compiled publish");
      const file: ArchiveEntry = {
        type: "file",
        path: "published",
        data,
        size: data.length,
        mode: 0o640,
        sparse: false,
        mtime: "10",
      };
      let committed = false;
      await applier.applyBatch([], [file], signal, () =>
        Promise.resolve({
          admit: () => true,
          commit: async () => {
            expect(await readFile(join(workspaceRoot, "published"), "utf8")).toBe(
              "compiled publish",
            );
            committed = true;
          },
        }),
      );
      expect(committed).toBe(true);
      expect(await state.backend.hasUnfinishedWorkspacePublish(leaseId)).toBe(false);
      const argv = await readFile(state.argvLog, "utf8");
      expect(argv).toContain("\n__cell-helper\n1\nworkspace\npublish\n");
      expect(argv).toContain("\n__cell-helper\n1\nworkspace\nclear\n");
      expect(argv).not.toContain("dependency-helper.ts");
      expect(argv).not.toContain("workspace-helper.ts");
      await unit.cleanup();
    } finally {
      await cleanup(state.root);
    }
  } finally {
    await cleanup(root);
  }
});

// Kills: letting a helper see anything beyond the six fixed Podman environment keys.
test("workspace and dependency helpers receive only the fixed Podman environment", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cell-helper-env-")));
  const requests: CommandRequest[] = [];
  try {
    const state = await compiledHarness(root, (request) => {
      requests.push(request);
      return runPodmanProcess(request);
    });
    try {
      const { unit, dependencies, workspace } = await openLease(state);
      await writeFile(join(workspace, "bun.lock"), inputs.lockfile.bytes);
      await writeFile(join(workspace, "package.json"), inputs.rootManifest);
      expect((await dependencies.readInputs(signal)).lockfile?.bytes).toEqual(
        inputs.lockfile.bytes,
      );
      expect(await state.backend.hasUnfinishedWorkspacePublish("dependency-lease")).toBe(false);
      expect(await state.backend.measureWorkspaceTree("dependency-lease")).toBeDefined();
      await unit.cleanup();
      await state.backend.removeWorkspaceTree("dependency-lease");

      const helpers = requests.filter(
        ({ argv }) => argv.includes("unshare") && argv.includes("__cell-helper"),
      );
      expect(
        helpers.map(({ argv }) =>
          argv.slice(argv.indexOf("__cell-helper") + 2, argv.indexOf("__cell-helper") + 4),
        ),
      ).toEqual([
        ["dependency", "inputs"],
        ["workspace", "pending"],
        ["workspace", "measure-tree"],
        ["workspace", "sweep"],
        ["workspace", "clear"],
        ["workspace", "remove-tree"],
      ]);
      for (const { env } of helpers) {
        expect(Object.keys(env).sort()).toEqual([
          "CONTAINERS_CONF",
          "DBUS_SESSION_BUS_ADDRESS",
          "HOME",
          "PATH",
          "XDG_CONFIG_HOME",
          "XDG_RUNTIME_DIR",
        ]);
      }
    } finally {
      await cleanup(state.root);
    }
  } finally {
    await cleanup(root);
  }
});
