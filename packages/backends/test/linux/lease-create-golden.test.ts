import { expect, test } from "bun:test";
import { join } from "node:path";

import { fakeCalls, goldenLeaseCreate } from "./fake-calls.js";
import { cleanup, harness, image, limits } from "./harness.js";

// Kills: an argument added to, dropped from or reordered in a lease unit's create argv for any
// lease kind when the backend is given no engine option.
test.each(["check", "build", "terminal", "scratch"] as const)(
  "a %s lease create is byte-identical to the podman-wired lifecycle",
  async (kind) => {
    const state = await harness();
    try {
      await state.backend.createUnit({ leaseId: "golden", kind, limits, image });
      const creates = (await fakeCalls(state.argvLog)).filter((argv) => argv[0] === "create");
      expect(creates.map((argv) => JSON.stringify(argv))).toEqual([
        JSON.stringify(
          goldenLeaseCreate({
            unit: "cell-golden",
            image,
            workspace: join(state.root, "workspaces", "golden"),
            dependencies: join(state.root, "dependencies"),
          }),
        ),
      ]);
    } finally {
      await cleanup(state.root);
    }
  },
);
