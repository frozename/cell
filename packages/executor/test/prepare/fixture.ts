import type { DependencyInputs } from "@cell/executor";

import { createHash } from "node:crypto";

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
    "@demo/paint": ["@demo/paint@1.2.3-rc.1+test", "${origin}/@demo/paint/-/paint-1.2.3-rc.1+test.tgz", {}, "${integrity}"],
  },
}`;

export const lockfile = { name: "bun.lock", bytes: bytes(lockfileText) } as const;
export const inputs = {
  lockfile,
  rootManifest: bytes(
    '{"name":"demo-root","workspaces":{"packages":["packages/alpha","packages/beta","packages/tools/*"]}}',
  ),
  members: [
    { path: "packages/tools/gamma", manifest: bytes('{"name":"@demo/gamma"}') },
    { path: "packages/alpha", manifest: bytes('{"name":"@demo/alpha"}') },
    { path: "packages/beta", manifest: bytes('{"name":"@demo/beta"}') },
  ],
} satisfies DependencyInputs;

export const workspaceLockfileV2 = bytes(`{
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": {
      "name": "probe-root",
    },
    "packages/app": {
      "name": "app",
      "version": "1.0.0",
      "dependencies": {
        "@sample/lib": "workspace:*",
      },
    },
    "packages/lib": {
      "name": "@sample/lib",
      "version": "1.0.0",
    },
  },
  "packages": {
    "@sample/lib": ["@sample/lib@workspace:packages/lib"],

    "app": ["app@workspace:packages/app"],
  }
}`);
