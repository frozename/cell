import { SyncPlanResponseSchema } from "@cell/contract";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { createNodeService } from "../src/index.js";
import { encode, exchange, lease, line } from "./data-plane-fixtures.js";
import { temporaryDatabase } from "./fixtures.js";
import {
  configure,
  lease as grantLease,
  refused,
  exchange as serve,
} from "./node-service-fixture.js";

const MIB = 1024 * 1024;

// An archive without entries whose padding takes one yield per MiB to check.
const padding = new Uint8Array(64 * MIB);
const upload = {
  command: "sync-apply",
  chunks: [encode(line("sync-apply", { planId: "plan", bytes: padding.length })), padding],
};

// Kills: parsing an uploaded archive without letting the node answer other requests meanwhile.
test("another request is answered while an archive is parsed", async () => {
  const order: string[] = [];
  let hello: Promise<unknown> | undefined;
  const applied = await exchange({
    ...upload,
    onPull(count) {
      // The pull that finds the end of the body is the last step before the parse.
      if (count !== 3) return;
      setImmediate(() => {
        hello = exchange({ command: "hello", chunks: [encode(line("hello"))] }).then(() => {
          order.push("hello");
        });
      });
    },
    handlers: {
      structured() {
        order.push("sync-apply");
        return Promise.resolve({ ok: true, reply: { applied: 0, bytes: padding.length } });
      },
    },
  });
  await hello;
  expect(applied.sshExit).toBe(0);
  expect(order).toEqual(["hello", "sync-apply"]);
});

// Kills: parsing on for a lease that has ended, answering with anything but how it ended, or applying
// the rest.
test.each([
  ["released", "lease_invalid"],
  ["preempted", "preempted"],
] as const)("the parse stops once its lease is %s", async (ended, code) => {
  let state: "active" | typeof ended = "active";
  const result = await exchange({
    ...upload,
    record: {
      ...lease,
      get state() {
        return state;
      },
    },
    onPull(count) {
      if (count !== 3) return;
      setImmediate(() => {
        state = ended;
      });
    },
  });
  expect(result.stderr).toStartWith(`@@SANDBOX-ERR ${code} `);
  expect(result.calls.some((call) => call.startsWith("handle "))).toBe(false);
  // The first authorization, then one for each yield up to the end of the lease.
  const lookups = result.calls.filter((call) => call.startsWith("lookup "));
  expect(lookups.length).toBeGreaterThan(1);
  expect(lookups.length).toBeLessThan(8);
});

/** A ustar member with a valid checksum, padded to whole blocks. */
function member(name: string, type: string, data: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(512 + Math.ceil(data.length / 512) * 512);
  const fields: [number, string][] = [
    [0, name],
    [100, "0000644\0"],
    [124, `${data.length.toString(8).padStart(11, "0")}\0`],
    [136, "00000000000\0"],
    [148, " ".repeat(8)],
    [156, type],
    [257, "ustar\0" + "00"],
  ];
  for (const [offset, value] of fields) bytes.set(encode(value), offset);
  const sum = bytes.reduce((total, byte) => total + byte, 0);
  bytes.set(encode(`${sum.toString(8).padStart(7, "0")}\0`), 148);
  bytes.set(data, 512);
  return bytes;
}

// Kills: accepting an overlong global timestamp, or leaving the workspace, the plan or the body
// budget unusable after a refused archive.
test("a refused archive installs nothing and leaves its plan usable", async () => {
  using database = temporaryDatabase();
  const config = configure(database.path);
  const service = await createNodeService(config.deps);
  try {
    const grant = await grantLease(service, config);
    const manifest = [
      {
        path: "source",
        type: "file",
        size: 1,
        mtime: 0,
        mode: 0o644,
        sha256: createHash("sha256").update("A").digest("hex"),
      },
    ];
    const planned = await serve(service, grant, "sync-plan", { manifest });
    const { planId } = SyncPlanResponseSchema.parse(JSON.parse(planned.stdout.toString()));
    const apply = (...members: Uint8Array[]): ReturnType<typeof serve> => {
      const body = new Uint8Array(Buffer.concat([...members, new Uint8Array(1024)]));
      return serve(service, grant, "sync-apply", { planId, bytes: body.length }, body);
    };
    const source = member("source", "0", encode("A"));
    const value = `0.${"0".repeat(1000)}`;
    const record = encode(`1014 mtime=${value}\n`);
    expect(record).toHaveLength(1014);
    for (let attempt = 0; attempt < 3; attempt += 1)
      refused(await apply(member("pax", "g", record), source), "reject");
    expect(config.controls.installed).toEqual([]);
    expect(await apply(source)).toMatchObject({ sshExit: 0, stderr: "" });
    expect(config.controls.installed).toMatchObject([{ path: "source", data: encode("A") }]);
  } finally {
    await service.close();
  }
});
