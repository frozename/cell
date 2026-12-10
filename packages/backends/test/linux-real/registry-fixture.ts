import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const version = "1.0.0";
const fixturePackages = {
  alpha: { code: 'module.exports = "alpha";' },
  beta: { code: 'module.exports = "beta+" + require("alpha");', dependencies: { alpha: version } },
  evil: {
    code: 'module.exports = "evil";',
    scripts: { preinstall: "touch sentinel", postinstall: "touch sentinel-post" },
  },
  slow: { code: 'module.exports = "slow";' },
  gamma: { code: 'module.exports = "gamma";' },
};
type PackageName = keyof typeof fixturePackages;

interface Tarball {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly integrity: string;
}

interface RegistryControls {
  tamper: boolean;
}

export interface FixtureRegistry {
  readonly home: string;
  readonly foreign: string;
  readonly controls: RegistryControls;
  count(path: string): number;
  foreignCount(): number;
  resetForeign(): void;
  holdSlow(): () => void;
  readonly close: () => Promise<void>;
}

const tarPath = (name: string): string => "/" + name + "/-/" + name + "-" + version + ".tgz";
export const alphaTarPath = tarPath("alpha");
export const slowTarPath = tarPath("slow");

async function makeTarball(root: string, name: PackageName, code?: string): Promise<Tarball> {
  const dir = join(root, name + (code === undefined ? "" : "-modified"));
  const pack = join(dir, "package");
  await mkdir(pack, { recursive: true });
  const { code: original, ...fields } = fixturePackages[name];
  await writeFile(join(pack, "index.js"), (code ?? original) + "\n");
  await writeFile(
    join(pack, "package.json"),
    JSON.stringify({ ...fields, name, version, main: "index.js" }),
  );
  const output = join(dir, "bundle.tgz");
  const child = Bun.spawn(["/usr/bin/tar", "-czf", output, "-C", dir, "package"], {
    stdout: "ignore",
    stderr: "pipe",
    env: { PATH: "/usr/bin:/bin" },
  });
  const [codeResult, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (codeResult !== 0) throw new Error("Fixture archive creation failed: " + stderr);
  const bytes = Uint8Array.from(await readFile(output));
  return { bytes, integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64") };
}

interface RegistryState {
  readonly controls: RegistryControls;
  readonly packages: ReadonlyMap<string, Tarball>;
  readonly badAlpha: Tarball;
  readonly counts: Map<string, number>;
  readonly foreign: string;
  slow?: Promise<void>;
}

async function respond(request: Request, home: string, state: RegistryState): Promise<Response> {
  const path = new URL(request.url).pathname;
  state.counts.set(path, (state.counts.get(path) ?? 0) + 1);
  const name = path.split("/")[1] ?? "";
  const tarball = state.packages.get(name);
  if (tarball === undefined) return new Response(null, { status: 404 });
  if (path === tarPath(name)) {
    if (name === "gamma") return Response.redirect(state.foreign + path, 302);
    if (name === "slow") await state.slow;
    const bytes = name === "alpha" && state.controls.tamper ? state.badAlpha.bytes : tarball.bytes;
    return new Response(bytes, { headers: { "Content-Type": "application/octet-stream" } });
  }
  if (path !== "/" + name) return new Response(null, { status: 404 });
  const { code: _code, ...fields } = fixturePackages[name as PackageName];
  return Response.json({
    name,
    "dist-tags": { latest: version },
    versions: {
      [version]: {
        ...fields,
        name,
        version,
        dist: { tarball: home + tarPath(name), integrity: tarball.integrity },
      },
    },
  });
}

export async function openRegistry(): Promise<FixtureRegistry> {
  const root = await mkdtemp(join(tmpdir(), "cell-registry-fixture-"));
  let foreignHits = 0;
  const foreign = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(): Response {
      foreignHits += 1;
      return new Response("not an allowed registry", { status: 404 });
    },
  });
  const names = ["alpha", "beta", "evil", "slow", "gamma"] as const;
  const packages = new Map(
    await Promise.all(names.map(async (name) => [name, await makeTarball(root, name)] as const)),
  );
  const state: RegistryState = {
    packages,
    badAlpha: await makeTarball(root, "alpha", 'module.exports = "tampered";'),
    counts: new Map(),
    controls: { tamper: false },
    foreign: foreign.url.origin,
  };
  const registry = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    fetch: (request, server): Promise<Response> => respond(request, server.url.origin, state),
  });
  return {
    home: registry.url.origin,
    foreign: foreign.url.origin,
    controls: state.controls,
    count: (path): number => state.counts.get(path) ?? 0,
    foreignCount: (): number => foreignHits,
    resetForeign: (): void => {
      foreignHits = 0;
    },
    holdSlow: (): (() => void) => {
      const gate = Promise.withResolvers<undefined>();
      state.slow = gate.promise.then(() => undefined);
      return (): void => {
        gate.resolve(undefined);
        delete state.slow;
      };
    },
    close: async (): Promise<void> => {
      await Promise.all([registry.stop(true), foreign.stop(true)]);
      await rm(root, { recursive: true, force: true });
    },
  };
}

export const members = ["packages/a", "packages/b", "packages/integrations/c"] as const;
const memberNames = ["@fixture/a", "@fixture/b", "@fixture/c"] as const;
const patchPath = "patches/alpha@" + version + ".patch";
type Case = "normal" | "missing-patch" | "redirect" | "slow";

function alphaPatch(target: string): string {
  return [
    "diff --git a/" + target + " b/" + target,
    "--- a/" + target,
    "+++ b/" + target,
    "@@ -1 +1 @@",
    '-module.exports = "alpha";',
    '+module.exports = "alpha patched";',
    "",
  ].join("\n");
}

async function createMembers(folder: string): Promise<void> {
  const dependencyMaps = [
    { alpha: version, beta: version },
    { "@fixture/a": "workspace:*", evil: version },
    { "@fixture/b": "workspace:*" },
  ];
  const imports = ["alpha", "@fixture/a", "@fixture/b"];
  for (const [i, path] of members.entries()) {
    const leaf = join(folder, path);
    await mkdir(leaf, { recursive: true });
    await writeFile(
      join(leaf, "package.json"),
      JSON.stringify({
        name: memberNames[i],
        version,
        main: "index.js",
        dependencies: dependencyMaps[i],
      }),
    );
    await writeFile(
      join(leaf, "index.js"),
      "module.exports = require(" + JSON.stringify(imports[i]) + ");\n",
    );
    await writeFile(
      join(leaf, "member.test.ts"),
      [
        'import { expect, test } from "bun:test";',
        'import value from "./index.js";',
        'test("sees the patched workspace graph", () => expect(value).toBe("alpha patched"));',
        "",
      ].join("\n"),
    );
  }
}

export async function writeWorkspace(
  workspace: string,
  fixture: FixtureRegistry,
  scenario: Case,
): Promise<Uint8Array> {
  const scratch = await mkdtemp(join(tmpdir(), "cell-registry-lock-"));
  const source = join(scratch, "source");
  try {
    await mkdir(join(source, dirname(patchPath)), { recursive: true });
    await writeFile(join(source, patchPath), alphaPatch("index.js"));
    await writeFile(
      join(source, "package.json"),
      JSON.stringify({
        name: "fixture-root",
        private: true,
        workspaces: ["packages/*", "packages/integrations/*"],
        trustedDependencies: ["evil"],
        patchedDependencies: { "alpha@1.0.0": patchPath },
        dependencies:
          scenario === "redirect"
            ? { gamma: version }
            : scenario === "slow"
              ? { slow: version }
              : {},
      }),
    );
    await createMembers(source);
    const child = Bun.spawn(
      [
        Bun.argv[0] ?? "bun",
        "install",
        "--lockfile-only",
        "--ignore-scripts",
        "--registry",
        fixture.home + "/",
      ],
      {
        cwd: source,
        env: {
          HOME: scratch,
          PATH: "/usr/bin:/bin",
          BUN_INSTALL_CACHE_DIR: join(scratch, "cache"),
        },
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    if (code !== 0) throw new Error("Fixture lockfile generation failed: " + stderr);
    if (scenario === "missing-patch")
      await writeFile(join(source, patchPath), alphaPatch("missing.js"));
    for (const leaf of ["bun.lock", "package.json", "packages", "patches"]) {
      await cp(join(source, leaf), join(workspace, leaf), { recursive: true });
    }
    fixture.resetForeign();
    return await readFile(join(workspace, "bun.lock"));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
