import { expect, test } from "bun:test";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getuid } from "node:process";

import {
  type OpenProcFile,
  ownsProcess,
  PROC_TEXT_MAX_BYTES,
  readProcText,
} from "#linux-proc-text";

interface Observed {
  readonly requested: number[];
  read: number;
  closed: number;
}

/**
 * A kernel file of `size` bytes that gives at most `perRead` of them to one read. A read past
 * `giveUpAt` fails, so a reader without a limit ends too.
 */
function kernelFile(
  size: number,
  perRead: number,
  giveUpAt = 1_048_576,
): { observed: Observed; openFile: OpenProcFile } {
  const observed: Observed = { requested: [], read: 0, closed: 0 };
  const read = (buffer: Uint8Array, offset = 0, length = 0): Promise<unknown> => {
    observed.requested.push(length);
    if (observed.read >= giveUpAt) return Promise.reject(new Error("read past the limit"));
    const bytesRead = Math.min(length, perRead, size - observed.read);
    buffer.fill(97, offset, offset + bytesRead);
    observed.read += bytesRead;
    return Promise.resolve({ bytesRead, buffer });
  };
  const close = (): Promise<void> => {
    observed.closed += 1;
    return Promise.resolve();
  };
  const file = { read, close } as unknown as Awaited<ReturnType<OpenProcFile>>;
  return { observed, openFile: () => Promise.resolve(file) };
}

const path = "/proc/41/cmdline";

// Kills: reading a kernel file to its end, or asking for more bytes than are left of the limit.
test.each([
  ["whole reads", Number.MAX_SAFE_INTEGER],
  ["short reads", 1_000],
])("a longer file is read up to the limit and no further with %s", async (_name, perRead) => {
  const { observed, openFile } = kernelFile(Number.MAX_SAFE_INTEGER, perRead);
  const text = await readProcText(path, 4_096, openFile).catch(String);
  expect(text).toBe("a".repeat(4_096));
  expect(observed.read).toBe(4_096);
  expect(Math.max(...observed.requested)).toBeLessThanOrEqual(4_096);
  expect(observed.closed).toBe(1);
});

// Kills: taking one short read for the whole file, as the kernel returns some records in pieces.
test("a record that arrives in pieces is read to its end", async () => {
  const { observed, openFile } = kernelFile(2_500, 1_000);
  expect(await readProcText(path, 4_096, openFile)).toHaveLength(2_500);
  expect(observed.closed).toBe(1);
});

// Kills: keeping the descriptor of a file whose read failed.
test("a failed read closes the file", async () => {
  const { observed, openFile } = kernelFile(10, 10, 0);
  expect(await readProcText(path, 4_096, openFile).catch(String)).toMatch(/read past the limit/);
  expect(observed.closed).toBe(1);
});

// Kills: a caller raising the limit of a read above the module's maximum.
test("no read exceeds the module's maximum", async () => {
  const { observed, openFile } = kernelFile(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  await readProcText(path, Number.MAX_SAFE_INTEGER, openFile).catch(String);
  expect(PROC_TEXT_MAX_BYTES).toBeLessThanOrEqual(65_536);
  expect(observed.read).toBe(PROC_TEXT_MAX_BYTES);
});

// Kills: reading at a fixed offset, which returns the first bytes of a real file again and again.
test("a real descriptor is read in order up to the limit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cell-proc-text-"));
  try {
    const file = join(dir, "cmdline");
    await writeFile(file, "0123456789");
    expect(await readProcText(path, 4, () => open(file, "r"))).toBe("0123");
    expect(await readProcText(path, 100, () => open(file, "r"))).toBe("0123456789");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Kills: opening a path outside the process and cgroup trees, or one that climbs out of them.
test.each(["/etc/hostname", "/proc/../etc/hostname", "proc/41/cmdline", "/procs/41/cmdline"])(
  "%s is not a kernel record",
  async (outside) => {
    const { observed, openFile } = kernelFile(10, 10);
    expect(await readProcText(outside, 100, openFile).catch(String)).toMatch(
      /invalid kernel record path/,
    );
    expect(observed.requested).toEqual([]);
  },
);

// Kills: counting any user's process as the service's own, or looking at another process.
test("only a process of the service's own user is its own", async () => {
  const uid = getuid?.() ?? -1;
  const looked: string[] = [];
  const owner =
    (value: number) =>
    (process: string): Promise<{ uid: number }> => {
      looked.push(process);
      return Promise.resolve({ uid: value });
    };
  expect(await ownsProcess(41, owner(uid))).toBe(true);
  expect(await ownsProcess(42, owner(uid + 1))).toBe(false);
  expect(looked).toEqual(["/proc/41", "/proc/42"]);
});
