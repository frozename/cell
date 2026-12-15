import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildBundle,
  buildCompiled,
  buildCompiledBytecode,
  installBun,
  privateInstallDir,
  run,
  writeHostEntry,
  writeReplacement,
} from "./compiled-host.js";

const main = fileURLToPath(new URL("./helper-compile-main.ts", import.meta.url));
const timeout = 60_000;
const modes = ["compiled", "bundled", "bytecode"] as const;
type Mode = (typeof modes)[number];

let dir = "";
let plant: string;
let preloadMarker: string;

function compiled(dir: string): string[] {
  return [join(dir, "host")];
}

function bundled(dir: string): string[] {
  return [join(dir, "bun"), "--no-env-file", "--config=/dev/null", join(dir, "host.js")];
}

function bytecode(dir: string): string[] {
  return [join(dir, "host-bytecode")];
}

const prefix = { compiled, bundled, bytecode };

beforeAll(async () => {
  dir = privateInstallDir("cell-helper-compile-");
  const entry = writeHostEntry(dir, main, { wired: true });
  await buildCompiled(entry, join(dir, "host"));
  await buildBundle(entry, join(dir, "host.js"));
  await buildCompiledBytecode(entry, join(dir, "host-bytecode"));
  installBun(dir);
  plant = join(dir, "plant");
  preloadMarker = join(dir, "preload-ran");
  await mkdir(plant);
  await Promise.all([
    writeFile(join(plant, ".env"), "HELPER_E2E_PROBE=leaked\n"),
    writeFile(join(plant, "bunfig.toml"), 'preload = ["./preload.ts"]\n'),
    writeFile(
      join(plant, "preload.ts"),
      `await Bun.write(${JSON.stringify(preloadMarker)}, "ran");\n`,
    ),
  ]);
}, 180_000);

afterAll(async () => {
  if (dir !== "") await rm(dir, { recursive: true, force: true });
});

async function invoke(argv: readonly string[]): ReturnType<typeof run> {
  return await run(argv, { cwd: plant, env: { PATH: "/usr/bin:/bin" } });
}

async function hostMain(command: string[], ...args: string[]): Promise<unknown> {
  const { code, stdout, stderr } = await invoke([...command, ...args]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  expect(stdout).toStartWith("HOST-MAIN\n");
  expect(stdout.split("\n")).toHaveLength(3);
  return JSON.parse(stdout.slice("HOST-MAIN\n".length)) as unknown;
}

function expectedArgv(command: string[], version: string, args: readonly string[]): string[] {
  return ["unshare", "--", ...command, "__cell-helper", version, ...args];
}

async function launcherArgv(mode: Mode, args: readonly string[]): Promise<string[]> {
  const command = prefix[mode](dir);
  const argv = await hostMain(command, "argv", ...args);
  expect(argv).toEqual(expectedArgv(command, "1", args));
  if (!Array.isArray(argv) || !argv.every((arg: unknown) => typeof arg === "string"))
    throw new Error("host did not return helper argv");
  return argv;
}

const key = "b".repeat(64);
const protocolMismatch = "cell helper protocol mismatch\n";

function helperCases(): readonly (readonly [string[], number])[] {
  const absent = join(dir, "absent");
  return [
    [["dependency", "verify", absent], 6],
    [["workspace", "pending", absent, key], 23],
  ];
}

// Kills: using cwd plants that a normal Bun process would never load.
test(
  "stock Bun loads both cwd plants",
  async () => {
    const probe = join(dir, "probe.ts");
    await writeFile(probe, 'console.log(process.env["HELPER_E2E_PROBE"]);\n');
    try {
      expect(await invoke([join(dir, "bun"), probe])).toEqual({
        code: 0,
        stdout: "leaked\n",
        stderr: "",
      });
      expect(existsSync(preloadMarker)).toBe(true);
    } finally {
      await rm(preloadMarker, { force: true });
    }
  },
  timeout,
);

// Kills: loading dotenv or bunfig in an ordinary compiled or bundled invocation.
test.each(modes)(
  "%s starts host main with cwd autoload off",
  async (mode) => {
    expect(await hostMain(prefix[mode](dir), "env")).toMatchObject({ probe: null });
    expect(existsSync(preloadMarker)).toBe(false);
  },
  timeout,
);

// Kills: changing the self-dispatch prefix or action arguments for either helper kind.
test.each(modes)(
  "%s launcher produces exact argv for both helpers",
  async (mode) => {
    for (const [args] of helperCases()) await launcherArgv(mode, args);
  },
  timeout,
);

// Kills: dispatching to host main, returning the wrong helper exit, or loading a preload.
test.each(modes)(
  "%s executes both real helpers using launcher argv",
  async (mode) => {
    const absent = join(dir, "absent");
    const dependency = await invoke(
      (await launcherArgv(mode, ["dependency", "verify", absent])).slice(2),
    );
    expect([5, 6]).toContain(dependency.code);
    expect(dependency.stdout).toBe("");
    expect(dependency.stderr).not.toContain(protocolMismatch);
    expect(existsSync(preloadMarker)).toBe(false);

    const workspace = await invoke(
      (await launcherArgv(mode, ["workspace", "pending", absent, key])).slice(2),
    );
    expect([3, 20, 21, 22, 23, 25]).toContain(workspace.code);
    expect(workspace.stdout).toBe("");
    expect(workspace.stderr).not.toContain(protocolMismatch);
    expect(existsSync(preloadMarker)).toBe(false);

    // ENOENT is a silent rejection on Linux. An oversized path component exercises the helper's filesystem diagnostic there.
    const tooLong = join(dir, "x".repeat(1024));
    const diagnostic = await invoke(
      (await launcherArgv(mode, ["workspace", "pending", tooLong, key])).slice(2),
    );
    expect(diagnostic.code).toBe(23);
    expect(diagnostic.stdout).toBe("");
    expect(diagnostic.stderr).toContain("workspace filesystem:");
    expect(diagnostic.stderr).not.toContain(protocolMismatch);
    expect(existsSync(preloadMarker)).toBe(false);
  },
  timeout,
);

// Kills: accepting an unsupported protocol or mapping both kinds to the same unavailable exit.
test.each(modes)(
  "%s refuses protocol 2 for both kinds",
  async (mode) => {
    for (const [args, code] of helperCases()) {
      const argv = await launcherArgv(mode, args);
      argv[prefix[mode](dir).length + 3] = "2";
      expect(await invoke(argv.slice(2))).toEqual({ code, stdout: "", stderr: protocolMismatch });
      expect(existsSync(preloadMarker)).toBe(false);
    }
  },
  timeout,
);

// Kills: trusting only the pre-launch path, so replacing the executable or bundle escapes the identity check.
test.each(modes)(
  "%s refuses a rename-replaced entry",
  async (mode) => {
    const fresh = privateInstallDir("cell-helper-replace-");
    try {
      const entry = writeHostEntry(fresh, main, { wired: true });
      if (mode === "compiled") {
        await buildCompiled(entry, join(fresh, "host"));
      } else if (mode === "bytecode") {
        await buildCompiledBytecode(entry, join(fresh, "host-bytecode"));
      } else {
        await buildBundle(entry, join(fresh, "host.js"));
        installBun(fresh);
      }
      const command = prefix[mode](fresh);
      expect(await hostMain(command, "replace", writeReplacement(fresh))).toEqual({
        first: expectedArgv(command, "1", ["dependency", "verify", "/x"]),
        after: { error: "Linux helper entry identity changed", unavailable: true },
      });
      expect(existsSync(join(fresh, "replacement-ran"))).toBe(false);
    } finally {
      await rm(fresh, { recursive: true, force: true });
    }
  },
  timeout,
);

// Kills: rejecting the running image even when its entry is configured and wired.
test.each(modes)(
  "%s constructs a Linux backend through the public API",
  async (mode) => {
    expect(await hostMain(prefix[mode](dir), "construct", join(dir, "state"))).toEqual({
      constructed: true,
    });
  },
  timeout,
);

// Kills: falling back to source helper paths in a compiled or bundled image.
test.each(modes)(
  "%s refuses source mode",
  async (mode) => {
    expect(await hostMain(prefix[mode](dir), "construct-source", join(dir, "state"))).toEqual({
      error: "compiled or bundled host: configure helperEntry",
    });
  },
  timeout,
);

// Kills: accepting a bundled invocation that would call Bun without the running script.
test(
  "bundled construction requires the running script",
  async () => {
    expect(await hostMain(bundled(dir), "construct-noscript", join(dir, "state"))).toEqual({
      error: "helperEntry does not match the running image",
    });
  },
  timeout,
);

// Kills: accepting a host executable that never installed the helper dispatcher.
test(
  "compiled construction requires a wired entry",
  async () => {
    const fresh = privateInstallDir("cell-helper-unwired-");
    try {
      const entry = writeHostEntry(fresh, main, { wired: false });
      await buildCompiled(entry, join(fresh, "host"));
      expect(await hostMain(compiled(fresh), "construct", join(dir, "state"))).toEqual({
        error: "helperEntry requires runCellHelperIfRequested in the host entry",
      });
    } finally {
      await rm(fresh, { recursive: true, force: true });
    }
  },
  timeout,
);
