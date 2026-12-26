import { expect } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GitBundleImporter, type GitImportResult } from "#linux-git-import";

import { bytes, FixtureRepo } from "../linux/git-fixture.js";
import { realPodmanGate, realPodmanTest } from "./preflight.js";
import {
  leftovers,
  podman,
  preparePodman,
  type RealPodman,
  sandboxImage,
} from "./real-importer.js";

const ready = await realPodmanGate();
const test = realPodmanTest(ready);

/** More than every pipe and socket between an import's container and its reader can hold. */
const HELD_BYTES = 8 * 1024 * 1024;
/** What the reader of a held import has taken; it holds the marker many times over. */
const TAKEN_BYTES = 64 * 1024;
const POLL_MS = 50;

interface Fixture {
  readonly root: string;
  readonly real: RealPodman;
  readonly image: string;
}

async function withPodman(containers: string, run: (at: Fixture) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cell-git-import-output-"));
  try {
    const real = await preparePodman(root, containers);
    await run({ root, real, image: await sandboxImage(real) });
    expect(await leftovers(real)).toBe("");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Resolves to the first defined answer, and rejects when there is none within the time. */
async function poll<T>(what: string, ask: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const answer = await ask();
    if (answer !== undefined) return answer;
    await Bun.sleep(POLL_MS);
  }
  throw new Error("Timed out waiting for " + what);
}

async function output(cmd: readonly string[], env: RealPodman["env"], none = 0): Promise<string> {
  const child = Bun.spawn({ cmd: [...cmd], env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0 && code !== none)
    throw new Error(`Unexpected exit ${String(code)} of ${cmd[0] ?? ""}: ${err}`);
  return out;
}

/** A bundle of one file that repeats `marker`, one per line, to at least `size` bytes. */
async function markedBundle(
  root: string,
  marker: string,
  size: number,
): Promise<{ readonly head: string; readonly body: Uint8Array; readonly data: Uint8Array }> {
  const repo = await FixtureRepo.create(join(root, "repos"), "sha1");
  const data = bytes((marker + "\n").repeat(Math.ceil(size / (marker.length + 1))));
  const tree = await repo.tree([{ mode: "100644", name: "marked", oid: await repo.blob(data) }]);
  const head = await repo.commit(tree);
  return { head, body: await repo.gitBundle(head, "refs/cell/git-in"), data };
}

/** The import returned the one marked file, byte for byte. */
function expectWhole(
  result: GitImportResult,
  sent: { readonly head: string; readonly data: Uint8Array },
): void {
  if (!result.ok) throw new Error("Import refused: " + result.reason);
  expect(result.head).toBe(sent.head);
  expect(result.entries.map(({ path, type }) => ({ path, type }))).toEqual([
    { path: "marked", type: "file" },
  ]);
  const data = result.entries[0]?.type === "file" ? result.entries[0].data : new Uint8Array();
  expect(data.byteLength).toBe(sent.data.byteLength);
  expect(Buffer.compare(data, sent.data)).toBe(0);
}

function freshMarker(): string {
  return "cell-import-output-" + crypto.randomUUID();
}

/** A container's argv after its options: it prints `marker`, which no argument holds whole. */
function printMarker(image: string, marker: string): string[] {
  const script = 'printf "%s%s\\n" "$1" "$2"';
  return [image, "-c", script, "print", marker.slice(0, 20), marker.slice(20)];
}

const PLAIN = ["--network=none", "--pull=never", "--entrypoint", "/bin/sh"];

// Kills: an import container under the host's default driver when that is the journal, which then
// keeps the imported content after the container is gone; or an option that keeps the output out
// of the journal and out of the node as well.
test("an import's output reaches the node in full and not the user journal", async () => {
  await withPodman('[containers]\nlog_driver = "journald"\n', async ({ root, real, image }) => {
    const since = "@" + String(Math.floor(Date.now() / 1000) - 1);
    const journal = (): Promise<string> =>
      output(
        ["/usr/bin/journalctl", "--quiet", "--no-pager", "--all", "--output=cat", "--since", since],
        real.env,
      );
    const imported = freshMarker();
    const printed = freshMarker();
    const sent = await markedBundle(root, imported, 4096);
    const importer = new GitBundleImporter({ podman: real.argv, podmanEnv: real.env, image });
    expectWhole(await importer.import(sent.head, sent.body), sent);
    // A container that names no driver writes to the journal after the import did. Once its line
    // can be read, so could any line of the import.
    expect(await podman(real, ["run", "--rm", ...PLAIN, ...printMarker(image, printed)])).toBe(
      printed + "\n",
    );
    const text = await poll("the journal to show a container's output", async () => {
      const read = await journal();
      return read.includes(printed) ? read : undefined;
    });
    expect(text.includes(imported)).toBe(false);
  });
}, 180_000);

interface HeldImport {
  readonly id: string;
  readonly pid: string;
  /** Where Podman keeps the container's own files, a log file among them. */
  readonly directory: string;
  readonly driver: string;
}

/**
 * Runs an import whose container cannot end: its reader takes the first part of the output and
 * no more until `inspect` returns. Podman is otherwise the real one with the argv it was given.
 */
async function withHeldImport(
  { root, real, image }: Fixture,
  cgroupParent: string | undefined,
  inspect: (held: HeldImport, marker: string) => Promise<void>,
): Promise<void> {
  const taken = join(root, "taken");
  const release = join(root, "release");
  const holding = join(root, "podman");
  await writeFile(
    holding,
    [
      "#!/bin/bash",
      'case " $* " in *" run --rm --interactive --name cell-git-import-"*)',
      "  set -o pipefail",
      `  /usr/bin/podman "$@" | {`,
      // Reads of one byte, so that no byte past the count is taken from the pipe and lost.
      `    dd bs=1 count=${String(TAKEN_BYTES)} of='${taken}.part' 2>/dev/null`,
      `    mv '${taken}.part' '${taken}'`,
      `    until [ -e '${release}' ]; do sleep 0.05; done`,
      `    cat '${taken}' -; }`,
      "  exit ;;",
      "esac",
      'exec /usr/bin/podman "$@"',
      "",
    ].join("\n"),
  );
  await chmod(holding, 0o755);
  const marker = freshMarker();
  const sent = await markedBundle(root, marker, HELD_BYTES);
  const importer = new GitBundleImporter({
    podman: [holding, ...real.argv.slice(1)],
    podmanEnv: real.env,
    image,
    cgroupParent,
  });
  const importing = importer.import(sent.head, sent.body);
  try {
    const first = await poll("the import's first output", () =>
      readFile(taken, "utf8").catch(() => undefined),
    );
    expect(first).toContain(marker);
    const name = await leftovers(real);
    expect(name).toMatch(/^cell-git-import-[1-9][0-9]*-[0-9a-f]{24}$/u);
    const format = "{{.Id}} {{.State.Pid}} {{.StaticDir}} {{.HostConfig.LogConfig.Type}}";
    const fields = (await podman(real, ["container", "inspect", "--format", format, name]))
      .trim()
      .split(" ");
    const [id = "", pid = "", directory = "", driver = ""] = fields;
    await inspect({ id, pid, directory, driver }, marker);
  } finally {
    await writeFile(release, "");
    await importing.catch(() => undefined);
  }
  expectWhole(await importing, sent);
}

/** The files of a container's own directory that hold `marker`, read as its user namespace does. */
async function filesHolding(
  real: RealPodman,
  directory: string,
  marker: string,
): Promise<string[]> {
  const grep = ["/usr/bin/grep", "-rlF", "--devices=skip", "--", marker, directory];
  const found = await output([...real.argv, "unshare", ...grep], real.env, 1);
  return found.split("\n").filter((path) => path !== "");
}

// Kills: an import container under the host's default driver when that is a file, which then
// holds a second copy of the imported content; or a driver that loses part of a large output.
test("an import's output reaches the node in full and no container log file", async () => {
  await withPodman('[containers]\nlog_driver = "k8s-file"\n', async (at) => {
    const { image, real } = at;
    await withHeldImport(at, undefined, async ({ directory, driver }, marker) => {
      expect(driver).toBe("none");
      expect(await filesHolding(real, directory, marker)).toEqual([]);
    });
    // The same search finds the log of a container that names no driver.
    const printed = freshMarker();
    const name = "cell-import-output-control";
    await podman(real, ["run", "--name", name, ...PLAIN, ...printMarker(image, printed)]);
    try {
      const inspected = ["container", "inspect", "--format", "{{.StaticDir}}", name];
      const directory = (await podman(real, inspected)).trim();
      expect(await filesHolding(real, directory, printed)).toHaveLength(1);
    } finally {
      await podman(real, ["rm", "--force", name]);
    }
  });
}, 180_000);

// Kills: an import container that Podman places outside the configured slice, whatever the argv
// tests say of the option.
test("an import container runs below the configured slice", async () => {
  await withPodman("", async (at) => {
    const slice = "cellimportoutput.slice";
    await withHeldImport(at, slice, async ({ id, pid }) => {
      const cgroup = await readFile(`/proc/${pid}/cgroup`, "utf8");
      expect(cgroup).toContain(`/${slice}/libpod-${id}.scope`);
    });
  });
}, 180_000);
