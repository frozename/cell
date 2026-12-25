import { expect, test } from "bun:test";
import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { applyWriteBack, type WriteBackResult } from "../src/index.js";
import {
  WRITE_BACK_LIMITS,
  WriteBackBudget,
  type WriteBackCost,
  type WriteBackLimits,
} from "../src/write-back-budget.js";
import { runWriteBack } from "../src/write-back.js";
import { inTemp } from "./concrete-fixtures.js";
import { fixtureFs } from "./concrete-fs.js";
import {
  apply,
  blob,
  bundle,
  bundleReply,
  commit,
  type Entry,
  type Fixture,
  git,
  gitBinary,
  LEASE,
  objectFiles,
  rawTree,
  REF,
  repositories,
} from "./write-back-fixtures.js";

const oversized = { outcome: "rejected", reason: "oversized" } as const;

type Bundled = { readonly head: string; readonly body: Uint8Array };

function input(
  { client, base }: Fixture,
  { head, body }: Bundled,
): Parameters<typeof applyWriteBack>[0] {
  const response = bundleReply(base, head, body.byteLength);
  return { git: gitBinary(), root: client, leaseId: LEASE, response, body, fs: fixtureFs };
}

/** Applies a bundle under lowered limits and returns the work that was counted. */
async function limited(
  fixture: Fixture,
  bundled: Bundled,
  limits: Partial<WriteBackLimits>,
): Promise<{ result: WriteBackResult; budget: WriteBackBudget }> {
  const budget = new WriteBackBudget(limits);
  return { result: await runWriteBack(input(fixture, bundled), budget), budget };
}

function names(count: number, oid: string): Entry[] {
  return Array.from({ length: count }, (_, index) => ({
    mode: "100644",
    name: "f" + String(index).padStart(6, "0"),
    oid,
  }));
}

/** Four commits whose trees hold 20, 21, 22 and 23 entries, two of them distinct links. */
async function growingTree(fixture: Fixture): Promise<Bundled> {
  const { lease, base } = fixture;
  const oid = await blob(lease, "content\n");
  const links = [
    { mode: "120000", name: "a", oid: await blob(lease, "f000001") },
    { mode: "120000", name: "b", oid: await blob(lease, "f000002") },
  ];
  let head = base;
  for (const count of [18, 19, 20, 21]) {
    head = await commit(lease, await rawTree(lease, [...links, ...names(count, oid)]), head);
  }
  return { head, body: await bundle(fixture, head) };
}

const entries = 20 + 21 + 22 + 23;
/** A mode, a space, a name, a NUL and an object name for every entry. */
const treeBytes = 8 * (6 + 1 + 1 + 1 + 20) + (entries - 8) * (6 + 1 + 7 + 1 + 20);

// Kills: raising, lowering or dropping a default limit without the documentation that lists it.
test("the limits of a write-back are the documented ones", () => {
  const mib = 1024 * 1024;
  expect({ ...WRITE_BACK_LIMITS }).toEqual({
    packObjects: 1_000_000,
    inflatedBytes: 512 * mib,
    expandedBytes: 512 * mib,
    baseBytes: 256 * mib,
    commits: 100_000,
    objects: 1_000_000,
    objectBytes: 512 * mib,
    treeBytes: 64 * mib,
    treeEntries: 1_000_000,
    linkBytes: 16 * mib,
    linkSteps: 4 * mib,
  });
});

const exact: readonly (readonly [WriteBackCost, number, WriteBackCost | undefined])[] = [
  ["packObjects", 4 + 4 + 3, "inflatedBytes"],
  ["commits", 4, "objects"],
  ["objects", 4 + 4 + 3, "treeBytes"],
  ["treeBytes", treeBytes, "treeEntries"],
  ["treeEntries", entries, "linkBytes"],
  ["linkBytes", 14, "linkSteps"],
];

// Kills: counting a cost per tree or per commit instead of over the bundle, or starting the next stage past a limit.
test.each(exact)("bounds %s at exactly %d over the whole bundle", async (cost, total, next) => {
  await inTemp(async (dir) => {
    const fixture = await repositories(dir);
    const bundled = await growingTree(fixture);
    const refused = await limited(fixture, bundled, { [cost]: total - 1 });
    expect(refused.result).toEqual(oversized);
    if (next !== undefined) expect(refused.budget.total(next)).toBe(0);
    const applied = await limited(fixture, bundled, { [cost]: total });
    expect(applied.result).toEqual({ outcome: "applied", ref: REF, head: bundled.head });
    expect(applied.budget.total(cost)).toBe(total);
  });
});

// Kills: parsing and keeping the rest of a tree, or of the other trees, before the entry limit is checked.
test("stops parsing at the first tree entry past the limit", async () => {
  await inTemp(async (dir) => {
    const fixture = await repositories(dir);
    const { result, budget } = await limited(fixture, await growingTree(fixture), {
      treeEntries: 30,
    });
    expect(result).toEqual(oversized);
    expect(budget.total("treeEntries")).toBe(31);
  });
});

// Kills: refusing an honest repository of ordinary size, or counting a tree shared by two commits twice.
test("accepts a tree of more than 100,000 entries with the default limits", async () => {
  await inTemp(async (dir) => {
    const fixture = await repositories(dir);
    const { lease, base } = fixture;
    const oid = await blob(lease, "content\n");
    const directories: Entry[] = [];
    for (let index = 100; index < 220; index += 1) {
      const marker = { mode: "100644", name: "a" + String(index), oid };
      const tree = await rawTree(lease, [marker, ...names(999, oid)]);
      directories.push({ mode: "40000", name: "d" + String(index), oid: tree });
    }
    const link = { mode: "120000", name: "z", oid: await blob(lease, "d100/f000001") };
    const parent = await commit(lease, await rawTree(lease, directories), base);
    const head = await commit(lease, await rawTree(lease, [...directories, link]), parent);
    const bundled = { head, body: await bundle(fixture, head) };
    const { result, budget } = await limited(fixture, bundled, {});
    expect(result).toEqual({ outcome: "applied", ref: REF, head });
    expect(budget.total("treeEntries")).toBe(120_000 + 120 + 121);
  });
}, 60_000);

// Kills: charging one step for a component however many bytes must be split and compared.
test("charges link resolution for the length of the target", async () => {
  await inTemp(async (dir) => {
    const fixture = await repositories(dir);
    const { lease, base } = fixture;
    const oid = await blob(lease, "n".repeat(4096));
    const tree = await rawTree(lease, [{ mode: "120000", name: "link", oid }]);
    const head = await commit(lease, tree, base);
    const { result, budget } = await limited(
      fixture,
      { head, body: await bundle(fixture, head) },
      {},
    );
    expect(result).toEqual({ outcome: "applied", ref: REF, head });
    // One entry, one directory, one directory to start from, 4096 / 64 for the target, one part.
    expect(budget.total("linkSteps")).toBe(3 + 64 + 1);
  });
});

async function thinBundle(dir: string): Promise<{ fixture: Fixture; bundled: Bundled }> {
  const { client, lease, base: older } = await repositories(dir);
  const content = Array.from({ length: 2000 }, (_, line) => String(line * line)).join("\n");
  const large = { mode: "100644", name: "large", oid: await blob(client, content) };
  const base = await commit(client, await rawTree(client, [large]), older);
  await git(client, "update-ref", "refs/heads/main", base);
  await git(lease, "fetch", "-q", "origin", "main");
  const fixture = { client, lease, base, older };
  const changed = { ...large, oid: await blob(lease, content + "\nchanged\n") };
  const head = await commit(lease, await rawTree(lease, [changed]), base);
  return { fixture, bundled: { head, body: await bundle(fixture, head) } };
}

// Kills: reading client objects without counting them, or completing the pack before their limit is checked.
test("bounds the client objects a thin pack builds on", async () => {
  await inTemp(async (dir) => {
    const { fixture, bundled } = await thinBundle(dir);
    const before = await objectFiles(fixture.client);
    const size = Number(await git(fixture.client, "cat-file", "-s", fixture.base + ":large"));
    const refused = await limited(fixture, bundled, { baseBytes: size - 1 });
    expect(refused.result).toEqual(oversized);
    expect(await objectFiles(fixture.client)).toEqual(before);
    const applied = await limited(fixture, bundled, { baseBytes: size });
    expect(applied.result).toEqual({ outcome: "applied", ref: REF, head: bundled.head });
    expect(applied.budget.total("baseBytes")).toBe(size);
  });
});

// Kills: replacing the checksum of a thin pack without comparing the received one.
test.each(["thin", "complete"])("refuses a %s pack whose checksum does not match", async (kind) => {
  await inTemp(async (dir) => {
    const { fixture, bundled } = await thinBundle(dir);
    if (kind === "complete") await git(fixture.lease, "config", "pack.window", "0");
    const { head } = bundled;
    const body = kind === "thin" ? bundled.body : await bundle(fixture, head);
    const before = await objectFiles(fixture.client);
    const damaged = Uint8Array.from(body);
    damaged[damaged.byteLength - 1] = (damaged.at(-1) ?? 0) ^ 1;
    const reply = bundleReply(fixture.base, head, body.byteLength);
    expect(await apply(fixture.client, reply, damaged)).toEqual({
      outcome: "rejected",
      reason: "integrity",
    });
    const kept = (await objectFiles(fixture.client)).filter((name) => !name.includes("tmp_pack_"));
    expect(kept).toEqual(before);
  });
});

/** A Git that runs `script` for one subcommand and is the real one for every other. */
async function gitWith(dir: string, subcommand: string, script: string): Promise<string> {
  const path = join(dir, "git-wrapper");
  const lines = [
    "#!/bin/sh",
    `case " $* " in *" ${subcommand} "*) ${script} ;; esac`,
    `exec '${gitBinary()}' "$@"`,
  ];
  await writeFile(path, lines.join("\n") + "\n");
  await chmod(path, 0o755);
  return path;
}

// Kills: waiting for the end of Git's output, and keeping all of it, before a limit is checked.
test("stops Git at the first listed commit past the limit", async () => {
  await inTemp(async (dir) => {
    const fixture = await repositories(dir);
    const bundled = await growingTree(fixture);
    const list = `i=0; while [ $i -lt 50 ]; do echo ${bundled.head}; i=$((i+1)); done; exec sleep 20`;
    const slow = await gitWith(dir, "rev-list", list);
    const budget = new WriteBackBudget({ commits: 10 });
    expect(await runWriteBack({ ...input(fixture, bundled), git: slow }, budget)).toEqual(
      oversized,
    );
    expect(budget.total("commits")).toBe(11);
  });
});

// Kills: ignoring the caller's signal while Git runs, or reporting an aborted call as a decision on the bundle.
test("an aborted call stops Git and creates no ref", async () => {
  await inTemp(async (dir) => {
    const fixture = await repositories(dir);
    const bundled = await growingTree(fixture);
    const marker = join(dir, "started");
    const hanging = await gitWith(dir, "index-pack", `: > '${marker}'; exec sleep 20`);
    const controller = new AbortController();
    const reason = new Error("deadline");
    const call = applyWriteBack({
      ...input(fixture, bundled),
      git: hanging,
      signal: controller.signal,
    });
    const settled = call.then(
      () => undefined,
      (error: unknown) => error,
    );
    while (!(await Bun.file(marker).exists())) await Bun.sleep(5);
    controller.abort(reason);
    expect(await settled).toBe(reason);
    expect(await git(fixture.client, "for-each-ref", "refs/cell")).toBe("");
  });
});
