import type { ManifestEntry } from "@cell/contract";
import type { InspectedEntry } from "@cell/executor";

import { SyncLeaseInvalid, SyncReject, WorkPacer } from "@cell/executor";
import { expect, test } from "bun:test";

import { encodeWantedFiles } from "#linux-workspace-inspect-input";
import {
  entry,
  parseInspectionRows,
  runWorkspaceInspection,
} from "#linux-workspace-inspect-process";
import { maxBatchEntries } from "#linux-workspace-protocol";
import { revalidationVerdict } from "#linux-workspace-revalidate";

import { failure } from "./harness.js";

const sha256 = "a".repeat(64);
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const pacer = (check: () => void = () => undefined): WorkPacer => new WorkPacer(check);

/** The rows of files with names outside ASCII, as an inspection prints them. */
function output(count: number): Uint8Array {
  const rows = Array.from({ length: count }, (_, index) =>
    JSON.stringify({
      path: `é${String(index)}`,
      type: "file",
      size: 1,
      mode: 0o644,
      mtimeNs: "1000000",
      sha256,
    }),
  );
  return encode(rows.map((row) => `${row}\n`).join(""));
}

function expected(count: number): InspectedEntry[] {
  return Array.from({ length: count }, (_, index) => {
    const path = `é${String(index)}`;
    return { path, type: "file", size: 1, mode: 0o644, mtimeNs: 1_000_000n, sha256 };
  });
}

/** Counts the event loop turns other work gets during `work`; `turn` sees each count. */
async function turnsDuring<T>(
  work: Promise<T>,
  turn: (count: number) => void = () => undefined,
): Promise<{ result: T; turns: number }> {
  let turns = 0;
  let running = true;
  const next = (): void => {
    if (!running) return;
    turns += 1;
    turn(turns);
    setImmediate(next);
  };
  setImmediate(next);
  const result = await work;
  running = false;
  return { result, turns };
}

// Kills: parsing an inspection without yields, or losing, reordering or changing a row.
test("the largest inspection is parsed in turns", async () => {
  const bytes = output(maxBatchEntries);
  const { result, turns } = await turnsDuring(parseInspectionRows(bytes, entry, pacer()));
  expect(result).toEqual(expected(maxBatchEntries));
  expect(turns).toBeGreaterThan(100);
  const extra = encode('{"path":"z","type":"other"}\n');
  const more = Buffer.concat([bytes, extra]);
  expect(await failure(parseInspectionRows(more, entry, pacer()))).toBeInstanceOf(SyncReject);
});

const other = '{"path":"z","type":"other"}';
const [head = "", tail = ""] = other.split("z");
// Kills: decoding or splitting the rows in a way that accepts output which is not a list of whole
// UTF-8 lines with distinct paths.
test.each([
  ["without a last line end", encode(other)],
  ["with an empty line", encode(`${other}\n\n`)],
  ["with a byte order mark", encode(`\uFEFF${other}\n`)],
  ["with two rows in a line", encode('{"path":"y","type":"other"},{"path":"z","type":"other"}\n')],
  ["with a row that ends its list", encode(`${other}],[${other}\n`)],
  ["with a member no row has", encode('{"path":"z","type":"other","sample":1}\n')],
  ["with a repeated path", encode(`${other}\n${other}\n`)],
  [
    "with a byte outside UTF-8",
    Buffer.concat([encode(head), Buffer.of(0xff), encode(`${tail}\n`)]),
  ],
  [
    "with a character cut by a line end",
    Buffer.concat([encode(head), Buffer.of(0xc3, 10, 0xa9), encode(`${tail}\n`)]),
  ],
])("an inspection %s is refused", async (_label, bytes) => {
  expect(await failure(parseInspectionRows(bytes, entry, pacer()))).toBeInstanceOf(SyncReject);
});

// Kills: reading a row in another way than JSON.parse: refusing spaces, escapes or a member that is
// written twice, or keeping the first value of one.
test("an inspection row is read as JSON.parse reads it", async () => {
  const row = ' {"path":"a","type" : "other", "p\\u0061th":"\\u00e9\\ud83d\\ude00\\n"}\r\n';
  const { path, type } = JSON.parse(row) as { path: string; type: "other" };
  expect(path).toBe("é\u{1F600}\n");
  const kept = (value: unknown): { path: string; value: unknown } => ({ path: "", value });
  const [read] = await parseInspectionRows(encode(row), kept, pacer());
  expect(read?.value).toEqual({ path, type });
});

// Kills: reading a row of any length in one step, or going on with it after the lease ended.
test("a long inspection row is read in turns", async () => {
  const link = "a".repeat(8 * 1024 * 1024);
  const bytes = encode(`${JSON.stringify({ path: "a", type: "symlink", mtimeNs: "1", link })}\n`);
  const { result, turns } = await turnsDuring(parseInspectionRows(bytes, entry, pacer()));
  expect(result).toEqual([{ path: "a", type: "symlink", mtimeNs: 1n, link }]);
  expect(turns).toBeGreaterThanOrEqual(32);
  const ended = new Error("ended");
  const check = (): never => {
    throw ended;
  };
  expect(await failure(parseInspectionRows(bytes, entry, pacer(check)))).toBe(ended);
});

// Kills: going on with an inspection's rows after its lease ended, or refusing them as malformed.
test("a lease that ends while an inspection is parsed ends the inspection", async () => {
  const lease = new AbortController();
  const inspection = runWorkspaceInspection(
    { program: "inspector", argv: [] } as unknown as Parameters<typeof runWorkspaceInspection>[0],
    () =>
      Promise.resolve({
        code: 0,
        stdout: output(20_000),
        stderr: new Uint8Array(),
        timedOut: false,
        outputLimitReached: false,
        streamsClosedByBound: false,
        cpuS: 0,
        peakRssKiB: 0,
      }),
    1000,
    lease.signal,
  );
  const { result, turns } = await turnsDuring(failure(inspection), (turn) => {
    if (turn === 3) lease.abort();
  });
  expect(result).toBeInstanceOf(SyncLeaseInvalid);
  expect(turns).toBeLessThan(6);
});

// Kills: judging a retained tree's rows without yields, or another verdict for the largest tree.
test("the largest retained tree is judged in turns", async () => {
  const bytes = output(maxBatchEntries);
  const manifest = expected(maxBatchEntries).map(({ path }): ManifestEntry => {
    return { path, type: "file", size: 1, mode: 0o644, mtime: 1, sha256 };
  });
  const same = await turnsDuring(revalidationVerdict(bytes, manifest, []));
  expect(same.result).toMatchObject({ verdict: "clean" });
  expect(same.turns).toBeGreaterThan(300);
  const missing = await revalidationVerdict(bytes, manifest.slice(1), []);
  expect(missing).not.toMatchObject({ verdict: "clean" });
});

// Kills: encoding the wanted files without yields or past the end of the lease, or other bytes
// than the JSON text of the whole list.
test("the wanted files are encoded in turns", async () => {
  const wanted = Array.from({ length: maxBatchEntries }, (_, index) => {
    return { path: `é"${String(index)}`, size: index };
  });
  const { result, turns } = await turnsDuring(encodeWantedFiles(wanted, pacer()));
  expect(new TextDecoder().decode(result)).toBe(JSON.stringify(wanted));
  expect(turns).toBeGreaterThan(100);
  const ended = new Error("ended");
  const stopped = await turnsDuring(
    failure(
      encodeWantedFiles(
        wanted,
        pacer(() => {
          throw ended;
        }),
      ),
    ),
  );
  expect(stopped.result).toBe(ended);
  expect(stopped.turns).toBeLessThan(4);
});
