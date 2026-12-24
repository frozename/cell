import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULT_GIT_IMPORT_LIMITS, parseGitBundle } from "#linux-git-bundle";
import { GIT_IMPORT_ENVIRONMENT, GIT_IMPORT_SCRIPT } from "#linux-git-import";

import { buildStrictCases, type CorpusCase } from "./git-corpus.js";
import { FixtureRepo, type Format, GIT } from "./git-fixture.js";

const formats: readonly Format[] = ["sha1", "sha256"];

/** Git wrappers that each drop one strict layer, so a case can be shown to need only the other. */
const variants = {
  "as written": "",
  "without fsck": 'for a; do [ "$a" = fsck ] && exit 0; done',
  "without index-pack --strict": [
    'ip=0; for a; do [ "$a" = index-pack ] && ip=1; done',
    'if [ "$ip" = 1 ]; then for a; do shift; [ "$a" = --strict ] || set -- "$@" "$a"; done; fi',
  ].join("\n"),
  "without either": [
    'for a; do [ "$a" = fsck ] && exit 0; done',
    'for a; do shift; [ "$a" = --strict ] || set -- "$@" "$a"; done',
  ].join("\n"),
} as const;
type Variant = keyof typeof variants;

let root = "";
const cases = new Map<Format, CorpusCase[]>();
const plain = new Map<
  Format,
  { head: string; pack: Uint8Array; tree: string; treePack: Uint8Array }
>();

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "cell-git-strict-"));
  for (const [name, body] of Object.entries(variants)) {
    const bin = join(root, "bin", name.replaceAll(/[^a-z]/g, "-"));
    await mkdir(bin, { recursive: true });
    await Bun.write(join(bin, "git"), `#!/bin/sh\n${body}\nexec ${GIT} "$@"\n`);
    await chmod(join(bin, "git"), 0o755);
  }
  for (const format of formats) {
    const repo = await FixtureRepo.create(root, format);
    cases.set(format, await buildStrictCases(repo));
    const blob = await repo.blob("a\n");
    const tree = await repo.tree([{ mode: "100644", name: "a", oid: blob }]);
    const head = await repo.commit(tree);
    plain.set(format, {
      head,
      pack: await repo.pack(head),
      tree,
      treePack: await repo.objects([tree, blob]),
    });
  }
}, 60_000);

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

function environment(variant: Variant): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of GIT_IMPORT_ENVIRONMENT) {
    const at = entry.indexOf("=");
    env[entry.slice(0, at)] = entry.slice(at + 1);
  }
  env["PATH"] = `${join(root, "bin", variant.replaceAll(/[^a-z]/g, "-"))}:/usr/bin:/bin`;
  return env;
}

/** Runs the import script against host Git in a scratch directory of its own and returns its exit. */
async function run(
  args: { head: string; format: Format; pack: Uint8Array; size?: number },
  variant: Variant = "as written",
): Promise<number> {
  const work = await mkdtemp(join(root, "work-"));
  try {
    const size = String(args.size ?? args.pack.byteLength);
    const child = Bun.spawn(
      ["/bin/sh", "-c", GIT_IMPORT_SCRIPT, "cell-git-import", args.head, args.format, size],
      {
        cwd: work,
        env: environment(variant),
        stdin: new Blob([args.pack]),
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    return await child.exited;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

function packOf(item: CorpusCase): Uint8Array {
  return parseGitBundle(item.body, item.head, DEFAULT_GIT_IMPORT_LIMITS).pack;
}

// Kills: dropping `--strict` from index-pack, or deleting the strict fsck, while the other layer
// still refuses; and a strict-only case that something other than Git's strict checks refuses.
test.each(formats)(
  "each %s strict-only bundle is refused by index-pack and by fsck alone",
  async (format) => {
    const strict = cases.get(format) ?? [];
    expect(strict.length).toBe(3);
    const outcomes: string[] = [];
    for (const item of strict)
      for (const variant of Object.keys(variants) as Variant[]) {
        const code = await run({ head: item.head, format, pack: packOf(item) }, variant);
        outcomes.push(`${item.name} ${variant}: ${code === 0 ? "accepted" : "refused"}`);
      }
    const expected = strict.flatMap((item) => [
      `${item.name} as written: refused`,
      `${item.name} without fsck: refused`,
      `${item.name} without index-pack --strict: refused`,
      `${item.name} without either: accepted`,
    ]);
    expect(outcomes).toEqual(expected);
  },
  60_000,
);

// Kills: dropping `--max-input-size`, so a pack larger than the host measured is indexed.
test.each(formats)("a %s pack longer than its declared size is refused", async (format) => {
  const fixture = plain.get(format);
  if (fixture === undefined) throw new Error("missing fixture");
  expect(await run({ ...fixture, format })).toBe(0);
  expect(await run({ ...fixture, format, size: fixture.pack.byteLength - 1 })).not.toBe(0);
});

// Kills: dropping the object type check, so a tree named as the head is listed like a commit.
test.each(formats)("a %s head that is not a commit is refused in the container", async (format) => {
  const fixture = plain.get(format);
  if (fixture === undefined) throw new Error("missing fixture");
  expect(await run({ head: fixture.tree, format, pack: fixture.treePack })).not.toBe(0);
});

// Kills: dropping the self-contained and connected check or the full strict fsck flags.
test("the import script pins every strict Git flag", () => {
  const lines = GIT_IMPORT_SCRIPT.split("\n");
  const indexPack = lines.find((line) => line.includes(" index-pack ")) ?? "";
  const fsck = lines.find((line) => line.includes(" fsck ")) ?? "";
  for (const flag of ["--strict", "--check-self-contained-and-connected", "--max-input-size="])
    expect(indexPack).toContain(flag);
  for (const flag of ["--strict", "--full"]) expect(fsck).toContain(flag);
});
