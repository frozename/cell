import { expect, test } from "bun:test";
import { join } from "node:path";

import { ROOT } from "./repo.js";

const contract = Bun.file(join(ROOT, "docs/contracts/sandbox-v1.md"));
const adr = Bun.file(join(ROOT, "docs/adr/0006-close-node-service-contract.md"));
const profileName = "llamactl-placement-v1.md";

// Kills: assigning mandatory node-service checks to a service with no package or embedder owner.
test("ADR 0006 assigns the node service to the embedder", async () => {
  const source = await adr.text();
  expect(source.includes("The embedder owns the node service.")).toBe(true);
  expect(source.includes("public entry points of `@cell/executor`")).toBe(true);
});

// Kills: moving the profile without its contract link, or making its placement knobs normative in sandbox v1 again.
test("llamactl placement is versioned separately from sandbox v1", async () => {
  const source = await contract.text();
  expect(source.includes(`(${profileName})`)).toBe(true);
  for (const rule of [
    "in the offer order",
    "counts as one",
    "60 s from observation",
    "re-placement flag",
    "flag-gated replacement",
  ]) {
    expect({ rule, inContract: source.includes(rule) }).toEqual({ rule, inContract: false });
  }
  const profile = await Bun.file(join(ROOT, "docs/contracts", profileName)).text();
  expect(profile).toContain("versioned independently of the sandbox contract");
});

// Kills: evaluating a symlink's name rather than its resolved file, or leaving stale denied files for GC.
test("sync screens resolved files and removes stale denied files before readiness", async () => {
  const source = await contract.text();
  expect(
    source.includes("basename of the resolved regular-file entry, including through links"),
  ).toBe(true);
  expect(source.includes("`remove` must include stale denied regular files")).toBe(true);
  expect(source.includes("must not become ready until those files have been removed")).toBe(true);
});
