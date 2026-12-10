import type { DependencyInputs } from "@cell/executor";

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const encoder = new TextEncoder();
export const bytes = (value: string): Uint8Array => encoder.encode(value);
export const digest = (value: Uint8Array): string =>
  createHash("sha256").update(value).digest("hex");
export const integrity =
  "sha512-" + createHash("sha512").update("synthetic package").digest("base64");
export const origin = "https://registry.example.org";
export const memberPaths = ["packages/alpha", "packages/beta", "packages/tools/gamma"];

export const lockfileText = `{
  "lockfileVersion": 1,
  "configVersion": 1,
  "workspaces": {
    "": { "name": "demo-root", "dependencies": { "tiny-gear": "1.2.3" }, },
    "packages/alpha": { "name": "@demo/alpha", "dependencies": { "@demo/beta": "workspace:*" } },
    "packages/beta": { "name": "@demo/beta", "dependencies": { "tiny-gear": "1.2.3" } },
    "packages/tools/gamma": { "name": "@demo/gamma", "dependencies": { "@demo/alpha": "workspace:*" } },
  },
  "packages": {
    "@demo/alpha": ["@demo/alpha@workspace:packages/alpha"],
    "@demo/beta": ["@demo/beta@workspace:packages/beta"],
    "@demo/gamma": ["@demo/gamma@workspace:packages/tools/gamma"],
    "tiny-gear": ["tiny-gear@1.2.3", "", {}, "${integrity}",],
    "@demo/paint": ["@demo/paint@1.2.3-rc.1", "${origin}/@demo/paint/-/paint-1.2.3-rc.1.tgz", {}, "${integrity}"],
  },
}`;

export const lockfile = { name: "bun.lock", bytes: bytes(lockfileText) } as const;
export const inputs = {
  lockfile,
  rootManifest: bytes(
    '{"name":"demo-root","dependencies":{"tiny-gear":"1.2.3"},"workspaces":{"packages":["packages/alpha","packages/beta","packages/tools/*"]}}',
  ),
  members: [
    {
      path: "packages/tools/gamma",
      manifest: bytes('{"name":"@demo/gamma","dependencies":{"@demo/alpha":"workspace:*"}}'),
    },
    {
      path: "packages/alpha",
      manifest: bytes('{"name":"@demo/alpha","dependencies":{"@demo/beta":"workspace:*"}}'),
    },
    {
      path: "packages/beta",
      manifest: bytes('{"name":"@demo/beta","dependencies":{"tiny-gear":"1.2.3"}}'),
    },
  ],
  patches: [],
} satisfies DependencyInputs;

// Generated with Bun 1.4.3 using install --ignore-scripts --lockfile-only --linker isolated.
const workspaceFixture = new URL("../../fixtures/prepare/bun-1.4.3-workspaces/", import.meta.url);
export const workspaceLockfileV2 = readFileSync(new URL("bun.lock", workspaceFixture));
export const workspaceInputsV2 = {
  lockfile: { name: "bun.lock", bytes: workspaceLockfileV2 },
  rootManifest: readFileSync(new URL("manifest.json", workspaceFixture)),
  members: ["packages/app", "packages/lib"].map((path) => ({
    path,
    manifest: readFileSync(new URL(`${path}/manifest.json`, workspaceFixture)),
  })),
  patches: [],
} satisfies DependencyInputs;
