import { type SandboxEvent, SyncPlanResponseSchema } from "@cell/contract";
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";

import { structured } from "../src/client-ssh-reply.js";
import {
  createClassSelector,
  createControlClient,
  decodeWireJson,
  parseHello,
  parseOffer,
} from "../src/index.js";
import { WriteBackBudget } from "../src/write-back-budget.js";
import { checkPackExpansion } from "../src/write-back-pack.js";
import { sandboxClass } from "./class-selection-fixtures.js";
import { hello } from "./client-fixtures.js";
import { failureOf, inTemp } from "./concrete-fixtures.js";
import { connected, ended, frame, sse, trpcData, withControlServer } from "./control-https.js";
import { useMark, watchMarks } from "./untrusted-marks.js";
import { blob, commit, git, rawTree, repositories, writeBack } from "./write-back-fixtures.js";

const word = (): string => `mark${randomUUID().replaceAll("-", "")}`;

/**
 * Runs the work and gives the places in this package, or in the contract whose schemas it calls,
 * that handed a marked text to the engine.
 */
async function placesOf(marks: readonly string[], work: () => Promise<void>): Promise<string[]> {
  const places: string[] = [];
  const stop = watchMarks(marks, (place) => places.push(place));
  try {
    for (const mark of marks) useMark(mark);
    const controls = places.splice(0).map((place) => place.split(" ", 1)[0]);
    expect(controls).toEqual(marks.flatMap(() => ["Map", "Set", "fromEntries", "parse"]));
    await work();
  } finally {
    stop();
  }
  return places.filter((place) => /packages\/(?:sdk|contract)\/src\//.test(place));
}

// Kills: an engine table or JSON.parse that is given a text of a node's reply.
test("the replies of a node reach no engine table", async () => {
  const mark = word();
  const bun = [`1.0.0-${mark}`, `1.0.0+${mark}`];
  const encoder = new TextEncoder();
  const plan = { planId: mark, need: [`${mark}/a`], remove: [`${mark}/b`] };
  const lease = {
    ...{ leaseId: mark, node: mark, client: mark, kind: "check", class: mark, tag: mark },
    ...{ flavour: "linux-container", workspaceKey: mark, createdAt: 100, expiresAt: 1000 },
    limits: { memGiB: 6, cpuPct: 200, pids: 64, timeoutS: 60, outputMaxBytes: 1024 },
    ...{ preemptible: true, state: "active" },
  };
  const at = { at: 100, node: mark, client: mark };
  const event: SandboxEvent = { ...at, id: mark, type: "release", leaseId: mark };
  const offer = {
    ...{ node: mark, enabled: true, draining: false, os: "linux", arch: mark, cpuCount: 8 },
    ...{ flavours: ["linux-container"], kinds: ["check"], classes: [], contract: "v1" },
    pool: { memGiB: 0, usedGiB: 0, cpuQuotaPct: 0, slots: { total: 0, used: 0 } },
    host: { load1: 0, swapPct: 0, swapTrend: "steady", freeDiskGiB: 20, freeInodesPct: 98 },
    guard: { state: "open", probes: [{ workload: mark, value: 1, ok: true }] },
    toolchains: { bun },
  };
  const classes = [
    sandboxClass(mark, { memGiB: 6, cpuPct: 200, timeoutS: 600 }),
    sandboxClass(`${mark}-s`, { memGiB: 4, cpuPct: 100, timeoutS: 300 }),
  ];
  const places = await placesOf([mark], async () => {
    const greeting = hello()
      .replace("/workspace", `/${mark}`)
      .replace('["1.4.3"]', JSON.stringify(bun));
    expect(parseHello(greeting)).toMatchObject({ root: `/${mark}`, toolchains: { bun } });
    expect(parseOffer(JSON.stringify({ ...offer, classes })).toolchains).toEqual({ bun });
    const reply = {
      ...{ rc: 0, sent: true, stderr: new Uint8Array() },
      stdout: encoder.encode(`${JSON.stringify(plan)}\n`),
    };
    expect(structured(reply, SyncPlanResponseSchema)).toEqual(plan);
    await withControlServer(
      (request) => {
        const { pathname } = new URL(request.url);
        if (pathname.endsWith("offer")) return trpcData({ ...offer, classes });
        if (pathname.endsWith("list")) return trpcData([lease]);
        return sse([connected, frame({ id: mark, data: JSON.stringify(event) }), ended]);
      },
      async (node) => {
        const client = createControlClient(node);
        const offered = await client.offer();
        expect(offered).toMatchObject({ node: mark, toolchains: { bun } });
        expect((await client.list())[0]?.leaseId).toBe(mark);
        for await (const seen of client.events()) expect(seen).toEqual(event);
        const request = { kind: "check", class: mark, requirements: {} } as const;
        expect(
          createClassSelector().select({ workload: "repo", request, classes: offered.classes }),
        ).toEqual({ classId: mark, reason: "insufficient-data" });
      },
    );
    const unknown = { ...reply, stdout: encoder.encode(`{"planId":"a","${mark}":1}\n`) };
    expect(
      await failureOf(Promise.try(() => structured(unknown, SyncPlanResponseSchema))),
    ).toMatchObject({ reason: "transport" });
  });
  expect(places).toEqual([]);
  const own = await placesOf([mark], () => {
    expect(decodeWireJson(JSON.stringify({ [mark]: mark }))).toEqual({ [mark]: mark });
    return Promise.resolve();
  });
  // It keeps a bounded number of a text's own names, which it gives the reader as names to keep.
  expect(own.filter((place) => !place.includes("contract/src/untrusted/json-reader.ts"))).toEqual(
    [],
  );
});

/** A pack that holds one delta, whose base is only named. */
function namedDelta(base: string): Uint8Array {
  const delta = Uint8Array.of(1, 1, 1, 97);
  const count = Buffer.from([0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, 0, 0, 0, 1]);
  const entry = [Buffer.from([0x74]), Buffer.from(base, "hex"), deflateSync(delta)];
  return Buffer.concat([count, ...entry, Buffer.alloc(20)]);
}

// Kills: an engine table that is given a name, a link target or an object id of a write-back.
test("a write-back reaches no engine table", async () => {
  await inTemp(async (dir) => {
    const mark = word();
    const fixture = await repositories(dir);
    const { lease } = fixture;
    const file = { mode: "100644", name: `${mark}.ts`, oid: await blob(lease, `${mark}\n`) };
    const up = {
      mode: "120000",
      name: `${mark}-up`,
      oid: await blob(lease, `../${mark}/${mark}.ts`),
    };
    const sub = { mode: "40000", name: mark, oid: await rawTree(lease, [up, file]) };
    const link = {
      mode: "120000",
      name: `${mark}-link`,
      oid: await blob(lease, `${mark}/${mark}-up`),
    };
    const tree = await rawTree(lease, [link, sub]);
    const head = await commit(lease, tree, fixture.base);
    const oids = [file, up, sub, link].map(({ oid }) => oid);
    const base = "ab".repeat(20);
    const places = await placesOf([mark, tree, head, base, ...oids], async () => {
      expect(await writeBack(fixture, head)).toMatchObject({ outcome: "applied", head });
      expect([...checkPackExpansion(namedDelta(base), 20, new WriteBackBudget())]).toEqual([
        [base, 1],
      ]);
    });
    expect(places).toEqual([]);
    expect(await git(fixture.client, "cat-file", "-t", head)).toBe("commit");
  });
});
