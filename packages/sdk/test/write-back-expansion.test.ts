import { MAX_TRANSFER_BYTES } from "@cell/contract";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";

import type { WriteBackResult } from "../src/index.js";

import { WRITE_BACK_LIMITS } from "../src/write-back-budget.js";
import { inTemp } from "./concrete-fixtures.js";
import {
  apply,
  blob,
  bundle,
  bundleReply,
  commit,
  commitFile,
  type Fixture,
  git,
  gitBytes,
  objectFiles,
  rawTree,
  REF,
  repositories,
  writeBack,
} from "./write-back-fixtures.js";

const MIB = 1024 * 1024;
const BLOCK = 8 * MIB;
/** Large packs are inflated and hashed by Git on a busy runner. */
const SLOW_MS = 60_000;

type PackObject = {
  readonly data: Uint8Array;
  /** The object's base: an earlier extra object by index, or any object by name. */
  readonly base?: number | string;
  /** The size the header declares, when it lies. */
  readonly size?: number;
};

function sizeBytes(size: number): number[] {
  const bytes = [];
  for (let rest = size; ; rest = Math.floor(rest / 128)) {
    if (rest < 128) return [...bytes, rest];
    bytes.push((rest % 128) | 0x80);
  }
}

function objectHeader(type: number, size: number): Buffer {
  const first = (type << 4) | (size % 16);
  if (size < 16) return Buffer.from([first]);
  return Buffer.from([first | 0x80, ...sizeBytes(Math.floor(size / 16))]);
}

function offsetBytes(distance: number): Buffer {
  const bytes = [distance % 128];
  for (let rest = distance >> 7; rest > 0; rest >>= 7) {
    rest -= 1;
    bytes.unshift((rest % 128) | 0x80);
  }
  return Buffer.from(bytes);
}

/** Adds loose extra objects to the pack of an honest bundle, as a hostile node could. */
function withObjects(body: Uint8Array, extras: readonly PackObject[]): Buffer {
  const honest = Buffer.from(body);
  const start = honest.indexOf("\n\n") + 2;
  const pack = Buffer.from(honest.subarray(start, -20));
  pack.writeUInt32BE(pack.readUInt32BE(8) + extras.length, 8);
  const parts: Buffer[] = [pack];
  const offsets: number[] = [];
  let offset = pack.byteLength;
  for (const { data, base, size = data.byteLength } of extras) {
    offsets.push(offset);
    const type = base === undefined ? 3 : typeof base === "number" ? 6 : 7;
    const reference =
      typeof base === "number"
        ? offsetBytes(offset - (offsets[base] ?? 0))
        : Buffer.from(base ?? "", "hex");
    const entry = Buffer.concat([objectHeader(type, size), reference, deflateSync(data)]);
    parts.push(entry);
    offset += entry.byteLength;
  }
  const packed = Buffer.concat(parts);
  const checksum = createHash("sha1").update(packed).digest();
  return Buffer.concat([honest.subarray(0, start), packed, checksum]);
}

type Delta = { readonly from: number; readonly to: number; readonly copy: number };

/** A delta that copies the first `copy` bytes of its base and then inserts one byte. */
function delta({ from, to, copy }: Delta): Uint8Array {
  const copies = [];
  for (let at = 0; at < copy; at += BLOCK) {
    const size = Math.min(BLOCK, copy - at);
    const four = [0, 8, 16, 24].map((shift) => (at >>> shift) & 0xff);
    copies.push(0xff, ...four, size & 0xff, (size >> 8) & 0xff, size >> 16);
  }
  return Uint8Array.from([...sizeBytes(from), ...sizeBytes(to), ...copies, 1, 0x61]);
}

/** One zeroed block and `length` deltas, each built on the previous one and a byte longer. */
function chain(length: number, block = BLOCK): PackObject[] {
  const deltas = Array.from({ length }, (_, index) => {
    const from = block + index;
    return { base: index, data: delta({ from, to: from + 1, copy: from }) };
  });
  return [{ data: new Uint8Array(block) }, ...deltas];
}

function chainBytes(length: number): number {
  return (length + 1) * BLOCK + (length * (length + 1)) / 2;
}

type HonestBundle = { readonly head: string; readonly body: Uint8Array };

async function honestBundle(fixture: Fixture): Promise<HonestBundle> {
  const head = await commitFile(fixture, ["src", "ok"]);
  return { head, body: await bundle(fixture, head) };
}

/** The type, size and name of every object the client stores, loose or packed. */
async function storedObjects(client: string): Promise<string> {
  return await git(client, "cat-file", "--batch-all-objects", "--batch-check");
}

async function applyExtras(
  fixture: Fixture,
  extras: readonly PackObject[],
  honest?: HonestBundle,
): Promise<{ result: WriteBackResult; head: string; bytes: number }> {
  const { head, body } = honest ?? (await honestBundle(fixture));
  const large = withObjects(body, extras);
  const reply = bundleReply(fixture.base, head, large.byteLength);
  const result = await apply(fixture.client, reply, large);
  return { result, head, bytes: large.byteLength };
}

const expansions: readonly (readonly [string, () => PackObject[]])[] = [
  [
    "whole objects",
    (): PackObject[] =>
      Array.from({ length: 33 }, (_, index): PackObject => ({
        data: Buffer.alloc(16 * MIB, index),
      })),
  ],
  ["a chain of deltas", (): PackObject[] => chain(64)],
  [
    "deltas of one base",
    (): PackObject[] => [
      { data: new Uint8Array(BLOCK) },
      ...Array.from({ length: 80 }, (_, index) => ({
        base: 0,
        data: delta({ from: BLOCK, to: BLOCK - index, copy: BLOCK - index - 1 }),
      })),
    ],
  ],
];

// Kills: bounding the expanded size only after index-pack has stored every object, or counting a delta as its instructions.
test.each(expansions)(
  "refuses a small pack that expands past the limit through %s",
  async (_, extras) => {
    await inTemp(async (dir) => {
      const fixture = await repositories(dir);
      const before = await objectFiles(fixture.client);
      const { result, bytes } = await applyExtras(fixture, extras());
      expect(bytes).toBeLessThan(MIB);
      expect(result).toEqual({ outcome: "rejected", reason: "oversized" });
      expect(await objectFiles(fixture.client)).toEqual(before);
    });
  },
  SLOW_MS,
);

// Kills: refusing a pack at the limit, counting delta instructions towards it, or allowing one byte more.
test.each([0, 1])(
  "bounds a pack %d bytes past the limit exactly",
  async (excess) => {
    await inTemp(async (dir) => {
      const fixture = await repositories(dir);
      const { client, lease, base } = fixture;
      // Bundled once: a second commit made in another second would have another name.
      const honest = await honestBundle(fixture);
      const { head } = honest;
      const listed = await git(
        lease,
        "rev-list",
        "--objects",
        "--no-object-names",
        head,
        "^" + base,
      );
      const sizes = await gitBytes(
        lease,
        ["cat-file", "--batch-check=%(objectsize)"],
        new TextEncoder().encode(listed + "\n"),
      );
      const known = sizes.toString().trim().split("\n").map(Number);
      const used = known.reduce((total, size) => total + size, chainBytes(62));
      const padding = { data: new Uint8Array(MAX_TRANSFER_BYTES - used + excess) };
      const { result } = await applyExtras(fixture, [...chain(62), padding], honest);
      expect(result).toEqual(
        excess === 0
          ? { outcome: "applied", ref: REF, head }
          : { outcome: "rejected", reason: "oversized" },
      );
      expect((await storedObjects(client)).includes(head)).toBe(excess === 0);
    });
  },
  SLOW_MS,
);

// Kills: leaving it to Git to notice that a stream holds more, or less, than its header declares.
test.each([10, 16 * MIB + 1])("refuses a 16 MiB object declared as %d bytes", async (size) => {
  await inTemp(async (dir) => {
    const fixture = await repositories(dir);
    const before = await objectFiles(fixture.client);
    const { result } = await applyExtras(fixture, [{ data: new Uint8Array(16 * MIB), size }]);
    expect(result).toEqual({ outcome: "rejected", reason: "integrity" });
    expect(await objectFiles(fixture.client)).toEqual(before);
  });
});

// Kills: importing with a command that builds a delta past the sizes the delta itself declares.
test.each([
  ["result", { from: BLOCK, to: 5, copy: BLOCK }],
  ["base", { from: 5, to: 6, copy: 5 }],
])("stores no object when a delta understates its %s", async (_, lie) => {
  await inTemp(async (dir) => {
    const fixture = await repositories(dir);
    const { client } = fixture;
    const objects = await storedObjects(client);
    const files = await objectFiles(client);
    const extras = [{ data: new Uint8Array(BLOCK) }, { base: 0, data: delta(lie) }];
    const { result } = await applyExtras(fixture, extras);
    expect(result).toEqual({ outcome: "rejected", reason: "integrity" });
    expect(await storedObjects(client)).toEqual(objects);
    // The aborted import may leave Git's own temporary pack, and nothing that a prune would keep.
    const left = (await objectFiles(client)).filter((name) => !files.includes(name));
    expect(left.filter((name) => !/^pack\/tmp_pack_\w+$/.test(name))).toEqual([]);
    await git(client, "prune", "--expire=now");
    expect(await objectFiles(client)).toEqual(files);
  });
});

// Kills: importing a chain whose every read makes Git walk thousands of deltas, or refusing the deepest allowed one.
test.each([250, 251])(
  "bounds a chain of %d deltas",
  async (depth) => {
    await inTemp(async (dir) => {
      const fixture = await repositories(dir);
      const { client } = fixture;
      const before = await objectFiles(client);
      const { result, head } = await applyExtras(fixture, chain(depth, 1000));
      if (depth === 250) {
        expect(result).toEqual({ outcome: "applied", ref: REF, head });
      } else {
        expect(result).toEqual({ outcome: "rejected", reason: "oversized" });
        expect(await objectFiles(client)).toEqual(before);
      }
    });
  },
  SLOW_MS,
);

// Kills: resolving a base named by object inside the pack, which joins chains past the depth limit.
test.each([true, false])(
  "refuses a delta naming a base that the pack holds, when the client holding it is %p",
  async (held) => {
    await inTemp(async (dir) => {
      const fixture = await repositories(dir);
      const { client, lease } = fixture;
      const content = "both in the pack and named as a base\n";
      const oid = await blob(held ? client : lease, content);
      const objects = await storedObjects(client);
      const size = content.length;
      const { result } = await applyExtras(fixture, [
        { data: Buffer.from(content) },
        { base: oid, data: delta({ from: size, to: size + 1, copy: size }) },
      ]);
      expect(result).toEqual({ outcome: "rejected", reason: "integrity" });
      expect(await storedObjects(client)).toEqual(objects);
    });
  },
);

// Kills: trusting the size a delta declares for a client object, which Git would copy before it notices.
test("refuses a delta that understates a client object, before Git copies it", async () => {
  await inTemp(async (dir) => {
    const fixture = await repositories(dir);
    const { client } = fixture;
    const oid = await blob(client, "\0".repeat(BLOCK));
    const before = await objectFiles(client);
    const extras = [{ base: oid, data: delta({ from: 5, to: 6, copy: 5 }) }];
    const { result } = await applyExtras(fixture, extras);
    expect(result).toEqual({ outcome: "rejected", reason: "integrity" });
    expect(await objectFiles(client)).toEqual(before);
  });
});

// Kills: ignoring the client's own objects that are read and copied to complete a thin pack.
test(
  "refuses deltas whose bases together exceed the limit",
  async () => {
    await inTemp(async (dir) => {
      const fixture = await repositories(dir);
      const { client } = fixture;
      const from = WRITE_BACK_LIMITS.baseBytes / 2 + 1;
      const oids = [await blob(client, "a".repeat(from)), await blob(client, "b".repeat(from))];
      const before = await objectFiles(client);
      const extras = oids.map((base) => ({ base, data: delta({ from, to: 11, copy: 10 }) }));
      const { result } = await applyExtras(fixture, extras);
      expect(result).toEqual({ outcome: "rejected", reason: "oversized" });
      expect(await objectFiles(client)).toEqual(before);
    });
  },
  SLOW_MS,
);

// Kills: counting a base once per delta, although the pack is completed with one copy of it.
test(
  "accepts several deltas of one large base",
  async () => {
    await inTemp(async (dir) => {
      const fixture = await repositories(dir);
      const from = 200 * MIB;
      const oid = await blob(fixture.client, "\0".repeat(from));
      const extras = [1, 2, 3].map((copy) => ({
        base: oid,
        data: delta({ from, to: copy + 1, copy }),
      }));
      const { result, head } = await applyExtras(fixture, extras);
      expect(result).toEqual({ outcome: "applied", ref: REF, head });
    });
  },
  SLOW_MS,
);

// Kills: completing a thin pack with a wrong entry header, object count or checksum for either object format.
test.each(["sha1", "sha256"])("applies a thin %s bundle that Git wrote", async (format) => {
  await inTemp(async (dir) => {
    const { client, lease, base: older } = await repositories(dir, format);
    const content = Array.from({ length: 200 }, (_, line) =>
      createHash("sha256").update(String(line)).digest("hex"),
    ).join("\n");
    const oid = await blob(client, content);
    const tree = await rawTree(client, [{ mode: "100644", name: "large", oid }]);
    const base = await commit(client, tree, older);
    await git(client, "update-ref", "refs/heads/main", base);
    await git(lease, "fetch", "-q", "origin", "main");
    const fixture = { client, lease, base, older };
    const head = await commitFile(fixture, ["large"], content + "\nchanged\n");
    // Smaller than the file it changes: Git sent a delta of the client's copy.
    expect((await bundle(fixture, head)).byteLength).toBeLessThan(2000);
    expect(await writeBack(fixture, head)).toEqual({ outcome: "applied", ref: REF, head });
    await git(client, "fsck", "--strict");
  });
});

// Kills: reading object names at a length other than the client repository's own.
test("refuses a SHA-1 bundle for a SHA-256 repository", async () => {
  await inTemp(async (dir) => {
    const { client, base } = await repositories(dir, "sha256");
    const short = base.slice(0, 40);
    const body = Buffer.from(`# v2 git bundle\n-${short} \n${short} ${REF}\n\n` + "\0".repeat(32));
    expect(await apply(client, bundleReply(short, short, body.byteLength), body)).toEqual({
      outcome: "rejected",
      reason: "base-missing",
    });
  });
});
