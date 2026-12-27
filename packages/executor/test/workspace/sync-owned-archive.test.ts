import {
  type ArchiveEntry,
  type LeaseState,
  TarArchiveReader,
  WorkspaceSync,
} from "@cell/executor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

const payloadByte = 97;

function put(block: Uint8Array, offset: number, value: string): void {
  block.set(new TextEncoder().encode(value), offset);
}

function tarHeader(size: number): Uint8Array {
  const block = new Uint8Array(512);
  put(block, 0, "payload");
  put(block, 100, "0000644\0");
  put(block, 108, "0000000\0");
  put(block, 116, "0000000\0");
  put(block, 124, size.toString(8).padStart(11, "0") + "\0");
  put(block, 136, "00000000000\0");
  block[156] = 48;
  put(block, 257, "ustar\0");
  put(block, 263, "00");
  block.fill(32, 148, 156);
  const checksum = block.reduce((total, byte) => total + byte, 0);
  put(block, 148, checksum.toString(8).padStart(6, "0") + "\0 ");
  return block;
}

function archiveBody(): Uint8Array {
  const body = new Uint8Array(2048);
  body.set(tarHeader(1));
  body[512] = payloadByte;
  return body;
}

async function* oneChunk(body: Uint8Array): AsyncGenerator<Uint8Array> {
  await Promise.resolve();
  yield body;
}

type Fixture = {
  readonly sync: WorkspaceSync;
  readonly leaseState: () => LeaseState;
  readonly planId: string;
  readonly installed: () => Uint8Array | undefined;
};

async function fixture(beforeInstall?: () => void): Promise<Fixture> {
  let installed: Uint8Array | undefined;
  const sync = new WorkspaceSync(
    () => 0,
    () => "plan",
    {
      removeEntries: (): Promise<void> => Promise.resolve(),
      installEntries: (entries): Promise<void> => {
        beforeInstall?.();
        installed = entries[0]?.data;
        return Promise.resolve();
      },
    },
    () => Promise.resolve({ commit: () => true }),
  );
  const leaseState = (): LeaseState => ({ state: "active", expiresAt: 100 });
  const data = Uint8Array.of(payloadByte);
  const plan = await sync.plan("lease", leaseState, [
    {
      path: "payload",
      type: "file",
      size: 1,
      mtime: 0,
      mode: 0o644,
      sha256: createHash("sha256").update(data).digest("hex"),
    },
  ]);
  return { sync, leaseState, planId: plan.planId, installed: () => installed };
}

async function apply(current: Fixture, body: Uint8Array, reader: TarArchiveReader): Promise<void> {
  await current.sync.apply(
    "lease",
    current.leaseState,
    new AbortController().signal,
    current.planId,
    body.length,
    reader,
  );
}

function shadowPrototypeMethods(reader: TarArchiveReader, body: Uint8Array): void {
  const forged = (): Promise<{ bytes: number; entries: ArchiveEntry[] }> =>
    Promise.resolve({
      bytes: body.length,
      entries: [
        {
          path: "payload",
          type: "file",
          size: 1,
          mtime: "0",
          mode: 0o644,
          data: body.subarray(512, 513),
          sparse: false,
        },
      ],
    });
  for (const key of Reflect.ownKeys(TarArchiveReader.prototype)) {
    if (key === "constructor") continue;
    const descriptor = Reflect.getOwnPropertyDescriptor(TarArchiveReader.prototype, key);
    if (typeof descriptor?.value !== "function") continue;
    Reflect.set(reader, key, forged);
  }
}

// Kills: deciding archive ownership through a prototype method or symbol a public reader can shadow.
test("prototype reflection cannot bypass the defensive archive copy", async () => {
  const body = archiveBody();
  const reader = new TarArchiveReader(oneChunk(body));
  shadowPrototypeMethods(reader, body);
  const current = await fixture(() => {
    body[512] = 98;
  });
  await apply(current, body, reader);
  expect(Array.from(current.installed() ?? [])).toEqual([payloadByte]);
});

// Kills: using a forgeable instance property as the ownership brand for skipping the defensive copy.
test("a public reader cannot forge archive ownership", async () => {
  const body = archiveBody();
  const reader = new TarArchiveReader(oneChunk(body));
  Reflect.set(reader, "owned", true);
  const current = await fixture();
  await apply(current, body, reader);
  expect(current.installed()?.buffer).not.toBe(body.buffer);
});

// Kills: copying payload bytes while parsing or handing over an archive whose sole reference is node-owned.
test("trusted archive ownership installs views over the received body", async () => {
  const body = archiveBody();
  const reader = TarArchiveReader.takingOwnershipOf(body);
  await reader.inspectOwned();
  const current = await fixture();
  await apply(current, body, reader);
  expect(current.installed()?.buffer).toBe(body.buffer);
});
