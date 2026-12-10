import type { DependencyInputs } from "@cell/executor";

import { bytes, inputs, lockfileText } from "./fixture.js";

export const patchKey = "tiny-gear@1.2.3";
export const scopedKey = "@demo/paint@1.2.3-rc.1";
export const patchPath = "patches/tiny-gear.patch";
export const scopedPath = "patches/café.patch";

// Bun 1.4.3 emitted this diff for a synthetic package installed from a local tarball.
export const gitPatch = `diff --git a/index.js b/index.js
index f21e722711156f00f50bcc5f4770c3ba5256e985..ad07dc52f2d0ba47adf7ccda3cc77b75fefaeede 100644
--- a/index.js
+++ b/index.js
@@ -1 +1 @@
-export const gear = 1;
+export const gear = 2;
`;

export const patchInputs = [{ path: patchPath, bytes: bytes(gitPatch) }];
export const patchMap = { [patchKey]: patchPath };
export const omitted = Symbol("omitted");

export function withPatches(
  rootMap: unknown = patchMap,
  lockMap: unknown = patchMap,
  patches: DependencyInputs["patches"] = patchInputs,
): DependencyInputs & { lockfile: NonNullable<DependencyInputs["lockfile"]> } {
  const rootManifest = bytes(
    new TextDecoder()
      .decode(inputs.rootManifest)
      .replace(
        "{",
        rootMap === omitted ? "{" : `{"patchedDependencies":${JSON.stringify(rootMap)},`,
      ),
  );
  const lockfile = {
    name: "bun.lock" as const,
    bytes: bytes(
      lockfileText.replace(
        "{",
        lockMap === omitted ? "{" : `{"patchedDependencies":${JSON.stringify(lockMap)},`,
      ),
    ),
  };
  return { ...inputs, rootManifest, lockfile, patches };
}
