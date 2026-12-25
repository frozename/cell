import { SyncLeaseInvalid, SyncQuota, SyncReject, TarArchiveReader } from "@cell/executor";
import { expect, test } from "bun:test";

const blockBytes = 512;
const endBytes = 2 * blockBytes;
const maxPayloadBytes = 512 * 1024 * 1024;
const maxUnbackedBytes = 64 * 1024;
const encoder = new TextEncoder();

function header(name: string, size: number, type = "0"): Uint8Array {
  const block = new Uint8Array(blockBytes);
  const put = (offset: number, value: string): void => {
    block.set(encoder.encode(value), offset);
  };
  put(0, name);
  put(100, "0000644\0");
  put(124, size.toString(8).padStart(11, "0") + "\0");
  put(136, "00000000000\0");
  put(148, " ".repeat(8));
  put(156, type);
  put(257, "ustar\0");
  put(263, "00");
  const sum = block.reduce((total, byte) => total + byte, 0);
  put(148, sum.toString(8).padStart(7, "0") + "\0");
  return block;
}

function join(...parts: Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat(parts));
}

function zeros(length: number): Uint8Array {
  return new Uint8Array(length);
}

function padded(bytes: Uint8Array): Uint8Array {
  return join(bytes, zeros((blockBytes - (bytes.length % blockBytes)) % blockBytes));
}

function payload(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_value, index) => (index % 251) + 1);
}

function paxSize(size: number): Uint8Array {
  const body = ` size=${String(size)}\n`;
  const length = body.length + String(body.length + 2).length;
  return encoder.encode(`${String(length)}${body}`);
}

async function* chunked(bytes: Uint8Array, size: number): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < bytes.length; offset += size)
    yield await Promise.resolve(bytes.subarray(offset, offset + size));
}

/** Runs `work` while recording every nonzero length passed to the Uint8Array constructor. */
async function allocations<T>(
  work: () => Promise<T>,
): Promise<{ outcome: unknown; sizes: number[] }> {
  const original = Uint8Array;
  const sizes: number[] = [];
  const recording = new Proxy(original, {
    construct(target, args: unknown[], newTarget): object {
      const [length] = args;
      if (typeof length === "number" && length !== 0) sizes.push(length);
      return Reflect.construct(target, args, newTarget) as object;
    },
  });
  Reflect.set(globalThis, "Uint8Array", recording);
  try {
    const outcome = await work().catch((error: unknown) => error);
    return { outcome, sizes };
  } finally {
    Reflect.set(globalThis, "Uint8Array", original);
  }
}

function readOwned(body: Uint8Array): ReturnType<typeof allocations> {
  return allocations(async () => await TarArchiveReader.takingOwnershipOf(body).read());
}

function readStreamed(body: Uint8Array, size: number): ReturnType<typeof allocations> {
  return allocations(async () => await new TarArchiveReader(chunked(body, size)).read());
}

const declared = 8 * 1024 * 1024;
const paxRecord = paxSize(declared);
const missingMembers: [string, Uint8Array][] = [
  ["a file", header("file", declared)],
  [
    "a file whose size comes from a PAX record",
    join(header("pax", paxRecord.length, "x"), padded(paxRecord), header("file", 0)),
  ],
  ["a local PAX extension", header("pax", 1024 * 1024, "x")],
  ["a global PAX extension", header("pax", 1024 * 1024, "g")],
  ["a GNU long name", header("././@LongLink", declared, "L")],
  ["a GNU long link", header("././@LongLink", declared, "K")],
];

// Kills: sizing a member buffer from its header before checking the bytes left in an owned body.
test.each(missingMembers)(
  "allocates no buffer for %s missing from the body",
  async (_label, start) => {
    const { outcome, sizes } = await readOwned(join(start, zeros(endBytes)));
    expect(outcome).toBeInstanceOf(SyncReject);
    expect(sizes).toEqual([blockBytes]);
  },
);

// Kills: checking only the payload, or the padding only after the payload has been taken.
test.each([
  ["one byte short of the payload", 1024, 1023],
  ["one byte short of the padding", 1000, 1023],
  ["no padding", 1000, 1000],
  ["no byte at all", 1, 0],
])("refuses a member with %s before allocating for it", async (_label, size, present) => {
  const { outcome, sizes } = await readOwned(join(header("file", size), zeros(present)));
  expect(outcome).toBeInstanceOf(SyncReject);
  expect(sizes).toEqual([blockBytes]);
});

// Kills: refusing a member that ends exactly where the body does, padding included.
test.each([
  ["payload", 1024],
  ["payload and padding", 1000],
])("admits a member whose %s exactly fits the remaining bytes", async (_label, size) => {
  const body = join(header("file", size), padded(payload(size)));
  let left = body.length;
  const reader = TarArchiveReader.takingOwnershipOf(body);
  const recorded = (start?: number, end?: number): Uint8Array => {
    left = body.length - (end ?? body.length);
    return Uint8Array.prototype.subarray.call(body, start, end);
  };
  Reflect.set(body, "subarray", recorded);
  // The body then lacks its end blocks, so the read is refused only after the member was taken.
  expect(await reader.read().catch((error: unknown) => error)).toBeInstanceOf(SyncReject);
  expect(left).toBe(0);
});

// Kills: counting consumed bytes wrongly across members, zero sizes, padding, or PAX extensions.
test("reads consecutive members of an owned body without copying them", async () => {
  const record = paxSize(700);
  const contents = [payload(0), payload(1), payload(511), payload(512), payload(513), payload(700)];
  const members = contents.map((data, index) =>
    index === 5
      ? join(header("pax", record.length, "x"), padded(record), header("5", 0), padded(data))
      : join(header(String(index), data.length), padded(data)),
  );
  const body = join(...members, zeros(endBytes));
  const archive = await TarArchiveReader.takingOwnershipOf(body).read();
  expect(archive.bytes).toBe(body.length);
  expect(archive.entries.map(({ data }) => Buffer.from(data))).toEqual(
    contents.map((data) => Buffer.from(data)),
  );
  expect(archive.entries.every(({ data }) => data.buffer === body.buffer)).toBe(true);
});

// Kills: checking the remaining bytes before the size quotas, which would change their refusal.
test("keeps the quota refusal for a missing member over a size limit", async () => {
  for (const start of [header("file", maxPayloadBytes + 1), header("pax", 1024 * 1024 + 1, "x")]) {
    const { outcome, sizes } = await readOwned(join(start, zeros(endBytes)));
    expect(outcome).toBeInstanceOf(SyncQuota);
    expect(sizes).toEqual([blockBytes]);
  }
});

// Kills: reporting a missing member as malformed after the lease has already ended.
test("keeps the lease refusal for an aborted read of a missing member", async () => {
  const reader = TarArchiveReader.takingOwnershipOf(header("file", declared));
  const outcome = await reader.read(AbortSignal.abort()).catch((error: unknown) => error);
  expect(outcome).toBeInstanceOf(SyncLeaseInvalid);
});

// Kills: trusting the declared size of a streamed member instead of the bytes received so far.
test("bounds the buffer of a streamed member by the bytes received", async () => {
  const received = 256 * 1024;
  const body = join(header("file", maxPayloadBytes), payload(received));
  const { outcome, sizes } = await readStreamed(body, 4096);
  expect(outcome).toBeInstanceOf(SyncReject);
  expect(Math.max(...sizes)).toBeLessThanOrEqual(2 * received);
  const empty = await readStreamed(header("file", maxPayloadBytes), blockBytes);
  expect(empty.outcome).toBeInstanceOf(SyncReject);
  expect(Math.max(...empty.sizes)).toBeLessThanOrEqual(maxUnbackedBytes);
});

// Kills: losing bytes when a streamed buffer grows, or returning one larger than the member.
test.each([65_535, 65_536, 65_537, 300_001])(
  "reads a streamed member of %d bytes into a buffer of its own size",
  async (size) => {
    const data = payload(size);
    const body = join(header("file", size), padded(data), header("next", 0), zeros(endBytes));
    for (const chunk of [777, 100_000]) {
      const { entries, bytes } = await new TarArchiveReader(chunked(body, chunk)).read();
      expect(bytes).toBe(body.length);
      expect(entries.map(({ path }) => path)).toEqual(["file", "next"]);
      expect(Buffer.from(data).equals(entries[0]?.data ?? zeros(0))).toBe(true);
      expect(entries[0]?.data.buffer.byteLength).toBe(size);
    }
  },
);

// Kills: growing a small buffer one received chunk at a time.
test("grows the buffer of a streamed member in a logarithmic number of steps", async () => {
  const size = 1024 * 1024;
  const body = join(header("file", size), payload(size), zeros(endBytes));
  const { sizes } = await readStreamed(body, 1024);
  expect(sizes.filter((length) => length > blockBytes).length).toBeLessThanOrEqual(6);
});
