import type { DataPlaneVerb } from "@cell/contract";
import type { GitImportOutcome } from "@cell/executor";

import { decodeDataPlaneError, HelloResponseSchema } from "@cell/contract";
import { expect, test } from "bun:test";

import { createNodeService, type NodeService, type NodeServiceDependencies } from "../src/index.js";
import { acquireInput, data } from "./control-fixtures.js";
import { temporaryDatabase } from "./fixtures.js";
import {
  configure,
  exchange,
  lease,
  refused,
  run,
  type ServiceConfig,
} from "./node-service-fixture.js";

const terminalVerbs: DataPlaneVerb[] = ["hello", "version", "probe", "exec", "run", "git-in"];
const terminalInput = { ...acquireInput, kind: "terminal", preemptible: false } as const;
const head = "c".repeat(40);
const body = Uint8Array.from({ length: 64 }, (_, index) => index);
const imported = new TextEncoder().encode("hello\n");

type GitInTest = ServiceConfig & { service: NodeService; imports: Uint8Array[] };

async function withService(
  options: {
    gitIn?: NodeServiceDependencies["gitIn"];
    outcome?: GitImportOutcome | "none";
    transferMaxBytes?: number;
  },
  body_: (f: GitInTest) => Promise<void>,
): Promise<void> {
  using database = temporaryDatabase();
  const f = configure(database.path);
  f.controls.classKind = "terminal";
  f.controls.verbs = terminalVerbs;
  const imports: Uint8Array[] = [];
  const { outcome } = options;
  if (outcome !== "none")
    f.controls.gitImport = (requested, bytes): Promise<GitImportOutcome> => {
      imports.push(Uint8Array.from(bytes));
      return Promise.resolve(
        outcome ?? {
          ok: true,
          head: requested,
          entries: [{ path: "README", type: "file", mode: 0o644, data: imported }],
        },
      );
    };
  const describe = f.deps.describeDataPlane.bind(f.deps);
  const deps: NodeServiceDependencies = {
    ...f.deps,
    ...(options.gitIn === undefined ? {} : { gitIn: options.gitIn }),
    describeDataPlane: (flavour, classId) => ({
      ...describe(flavour, classId),
      ...(options.transferMaxBytes === undefined
        ? {}
        : { transferMaxBytes: options.transferMaxBytes }),
    }),
  };
  const service = await createNodeService(deps);
  try {
    await body_({ ...f, deps, service, imports });
  } finally {
    await service.close();
  }
}

// Kills: offering terminal classes, and so git-in, without the node opt-in.
test("git-in is off by default: a terminal class is not offered", async () => {
  await withService({}, async (f) => {
    const result = data(await f.service.control.acquire(f.base.auth(terminalInput)));
    expect(result.ok).toBe(false);
    expect(f.controls.leaseOptions).toEqual([]);
  });
});

// Kills: rejecting an unknown git-in mode instead of failing closed at startup.
test("an invalid git-in mode refuses to start the node", async () => {
  using database = temporaryDatabase();
  const f = configure(database.path);
  const started = await createNodeService({
    ...f.deps,
    gitIn: "yes" as unknown as "on",
  }).then(
    async (service) => {
      await service.close();
      return "started";
    },
    (error: unknown) => String(error),
  );
  expect(started).toContain("Invalid git-in mode");
});

// Kills: imported files that never reach the workspace, a reply other than the imported head,
// or a workspace left unready for exec after a successful import.
test("git-in imports the bundle into the lease workspace and readies it", async () => {
  await withService({ gitIn: "on" }, async (f) => {
    const grant = await lease(f.service, f, terminalInput);
    const hello = await exchange(f.service, grant, "hello");
    expect(HelloResponseSchema.parse(JSON.parse(hello.stdout.toString())).verbs).toContain(
      "git-in",
    );
    refused(await run(f.service, grant, "before"), "unavailable");
    const reply = await exchange(
      f.service,
      grant,
      "git-in",
      { head, bytes: body.byteLength },
      body,
    );
    expect(reply).toMatchObject({ sshExit: 0, stderr: "" });
    expect(reply.stdout.toString()).toBe(`{"head":"${head}"}\n`);
    expect(f.imports).toEqual([body]);
    expect(f.controls.installed.map(({ path, data: bytes }) => [path, [...bytes]])).toEqual([
      ["README", [...imported]],
    ]);
    expect((await run(f.service, grant, "after")).sshExit).toBe(7);
  });
});

// Kills: reporting a refused bundle as imported, dropping the importer's reason, or leaving the
// refusal out of the node's rejection counter.
test("a refused bundle reaches the client with its reason and is counted", async () => {
  await withService(
    { gitIn: "on", outcome: { ok: false, reason: "secret-content" } },
    async (f) => {
      const grant = await lease(f.service, f, terminalInput);
      const reply = await exchange(
        f.service,
        grant,
        "git-in",
        { head, bytes: body.byteLength },
        body,
      );
      expect(reply.sshExit).toBe(65);
      expect(reply.stdout.byteLength).toBe(0);
      expect(decodeDataPlaneError(reply.stderr, reply.sshExit)).toEqual({
        code: "reject",
        sshExit: 65,
        message: "Git bundle refused: secret-content",
      });
      expect(f.controls.installed).toEqual([]);
      expect(f.service.snapshot().counters).toMatchObject({ gitInRejects: 1, syncRejects: 0 });
      refused(await run(f.service, grant), "unavailable");
    },
  );
});

// Kills: buffering or importing a body past the lease's transfer limit.
test("a git-in body over the lease transfer limit is refused as quota before it is read", async () => {
  await withService({ gitIn: "on", transferMaxBytes: 16 }, async (f) => {
    const grant = await lease(f.service, f, terminalInput);
    const reply = await exchange(
      f.service,
      grant,
      "git-in",
      { head, bytes: body.byteLength },
      body,
    );
    refused(reply, "quota");
    expect(f.imports).toEqual([]);
    expect(f.service.snapshot().counters).toMatchObject({ gitInRejects: 1 });
  });
});

// Kills: importing a body whose length does not match its declared bytes, or a malformed head.
test.each([
  ["a short body", { head, bytes: body.byteLength }, body.subarray(1)],
  ["a long body", { head, bytes: body.byteLength - 1 }, body],
  ["a malformed head", { head: "not-a-head", bytes: body.byteLength }, body],
  ["an extra argument", { head, bytes: body.byteLength, ref: "main" }, body],
] as const)("git-in refuses %s without importing", async (_name, args, payload) => {
  await withService({ gitIn: "on" }, async (f) => {
    const grant = await lease(f.service, f, terminalInput);
    refused(await exchange(f.service, grant, "git-in", args, payload), "reject");
    expect(f.imports).toEqual([]);
  });
});

// Kills: advertising or serving git-in for a unit that has no hardened importer.
test("git-in is not implemented for a unit without an importer", async () => {
  await withService({ gitIn: "on", outcome: "none" }, async (f) => {
    const grant = await lease(f.service, f, terminalInput);
    const hello = await exchange(f.service, grant, "hello");
    expect(HelloResponseSchema.parse(JSON.parse(hello.stdout.toString())).verbs).not.toContain(
      "git-in",
    );
    const reply = await exchange(
      f.service,
      grant,
      "git-in",
      { head, bytes: body.byteLength },
      body,
    );
    expect(decodeDataPlaneError(reply.stderr, reply.sshExit)).toEqual({
      code: "unavailable",
      sshExit: 69,
      message: "Verb not implemented",
    });
  });
});

// Kills: a readiness probe that still drops terminal classes once git-in provisions them.
test("a node offering only a terminal class is ready once git-in is on", async () => {
  await withService({}, async (f) => {
    expect(await f.service.health()).toMatchObject({ ready: false });
  });
  await withService({ gitIn: "on" }, async (f) => {
    expect(await f.service.health()).toEqual({ live: true, ready: true });
  });
});
