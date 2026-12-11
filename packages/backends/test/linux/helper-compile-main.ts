import { backendsForPlatform, type LinuxHelperEntry } from "@cell/backends";
import { SyncUnavailable } from "@cell/executor";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { execPath, getuid } from "node:process";

import { createHelperLauncher } from "#linux-backend";

await Bun.write(Bun.stdout, "HOST-MAIN\n");

const entry: LinuxHelperEntry = Bun.main.startsWith("/$bunfs/")
  ? { executable: execPath }
  : { executable: execPath, script: Bun.main };
const uid = getuid?.();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function environment(): Promise<{ probe: string | null; execPath: string; main: string }> {
  const child = Bun.spawn(["/usr/bin/env"], { stdout: "pipe", stderr: "inherit" });
  const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (code !== 0) throw new Error("environment probe failed");
  const name = "HELPER_E2E_PROBE=";
  const line = output.split("\n").find((value) => value.startsWith(name));
  return { probe: line?.slice(name.length) ?? null, execPath, main: Bun.main };
}

function replace(replacement: string, serviceUid: number): object {
  const launcher = createHelperLauncher(entry, serviceUid);
  const first = launcher.argv("dependency", "verify", ["/x"]);
  renameSync(replacement, entry.script ?? entry.executable);
  try {
    return { first, after: launcher.argv("dependency", "verify", ["/x"]) };
  } catch (error) {
    return {
      first,
      after: { error: errorMessage(error), unavailable: error instanceof SyncUnavailable },
    };
  }
}

function construct(root: string, serviceUid: number, helperEntry?: LinuxHelperEntry): object {
  backendsForPlatform("linux", {
    root,
    workspaceRoot: join(root, "workspaces"),
    dependencyRoot: join(root, "dependencies"),
    podmanPath: "/usr/bin/podman",
    home: join(root, "podman", "home"),
    configHome: join(root, "podman", "config"),
    containersConfig: join(root, "podman", "containers.conf"),
    serviceUid,
    serviceGid: serviceUid,
    identityProvider: () => ({ uid: serviceUid, gid: serviceUid }),
    imageAllowlist: [`sandbox@sha256:${"a".repeat(64)}`],
    envAllowlist: [],
    registry: { default: "https://registry.example", scopes: {}, auth: {} },
    ...(helperEntry === undefined ? {} : { helperEntry }),
  });
  return { constructed: true };
}

async function main([mode, first, second, ...args]: readonly string[]): Promise<object> {
  if (uid === undefined) throw new Error("missing test uid");
  if (mode === "env") return await environment();
  if (first === undefined) throw new Error("missing host mode argument");
  switch (mode) {
    case "argv":
      if ((first !== "dependency" && first !== "workspace") || second === undefined)
        throw new Error("missing helper kind or action");
      return createHelperLauncher(entry, uid).argv(first, second, args);
    case "replace":
      return replace(first, uid);
    case "construct":
      return construct(first, uid, entry);
    case "construct-source":
      return construct(first, uid);
    case "construct-noscript":
      return construct(first, uid, { executable: execPath });
    case undefined:
    default:
      throw new Error("unknown host mode");
  }
}

const result = await main(Bun.argv.slice(2)).catch((error: unknown) => ({
  error: errorMessage(error),
}));
await Bun.write(Bun.stdout, JSON.stringify(result) + "\n");
