import { type ExecRequest, type ExportReadRequest, formatTimeoutMarker } from "@cell/contract";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { structuredLine } from "../src/client-ssh-reply.js";
import {
  type ClientDependencyOptions,
  createClientDependencies,
  DeferError,
  type RunClientDependencies,
} from "../src/index.js";
import { execToken, exportTar, grant, hello, verbs } from "./client-fixtures.js";
import { failureOf, inTemp, options, withSilentTcp } from "./concrete-fixtures.js";

const keyType = "ssh-ed25519";
const keyBlob = Buffer.concat([
  Buffer.from([0, 0, 0, 11]),
  Buffer.from(keyType),
  Buffer.from([0, 0, 0, 32]),
  Buffer.alloc(32, 7),
]);
const fingerprint =
  "SHA256:" + createHash("sha256").update(keyBlob).digest("base64").replace(/=+$/, "");
const lease = {
  ...grant(),
  ssh: { host: "[::1]", port: 2222, user: "sandbox", hostKeyFingerprint: fingerprint },
};
const request: ExecRequest = {
  verb: "exec",
  execToken: lease.execToken,
  args: {
    argv: ["bun", "test"],
    cwd: ".",
    env: {},
    stdin: null,
    execId: "id",
    timeoutS: 3,
    outputMaxBytes: 512,
  },
};
const helloRequest = { verb: "hello", execToken: lease.execToken, args: {} } as const;
const signalRequest = {
  verb: "signal",
  execToken: lease.execToken,
  args: { execId: "id", sig: "SIGTERM" },
} as const;

type StandIn = {
  deps: RunClientDependencies;
  pinFiles: { path: string; mode: number; text: string }[];
  reply(status: number, stdout?: string, stderr?: string | Uint8Array): Promise<void>;
};

async function standIn(
  dir: string,
  overrides: Partial<ClientDependencyOptions> = {},
): Promise<StandIn> {
  const sshBinary = join(dir, "ssh");
  const sshKeyscanBinary = join(dir, "keyscan");
  const write = async (path: string, script: string): Promise<void> => {
    await writeFile(path, "#!/bin/sh\nset -eu\n" + script, { mode: 0o700 });
  };
  await write(
    sshKeyscanBinary,
    `
    printf '%s\\n' "$@" > "${join(dir, "scan-args")}"
    printf '%s\\n' 'ignored ssh-ed25519 ${Buffer.alloc(51, 1).toString("base64")}'
    printf '%s\\n' 'ignored ${keyType} ${keyBlob.toString("base64")}'
  `,
  );
  await write(
    sshBinary,
    `
    printf '%s\\n' "$@" > "${join(dir, "ssh-args")}"
    /bin/cat > "${join(dir, "stdin")}"
    /bin/cat "${join(dir, "stdout")}"
    /bin/cat "${join(dir, "stderr")}" >&2
    exit "$(/bin/cat "${join(dir, "status")}")"
  `,
  );
  const pinFiles: { path: string; mode: number; text: string }[] = [];
  const config = options(dir);
  const deps = createClientDependencies({
    ...config,
    sshBinary,
    sshKeyscanBinary,
    fs: {
      ...config.fs,
      withPrivateFile(root, contents, use) {
        return config.fs.withPrivateFile(root, contents, async (path) => {
          pinFiles.push({
            path,
            mode: (await lstat(path)).mode & 0o777,
            text: await readFile(path, "utf8"),
          });
          return await use(path);
        });
      },
    },
    ...overrides,
  });
  return {
    deps,
    pinFiles,
    async reply(status: number, stdout = "", stderr: string | Uint8Array = ""): Promise<void> {
      await Promise.all([
        writeFile(join(dir, "status"), String(status)),
        writeFile(join(dir, "stdout"), stdout),
        writeFile(join(dir, "stderr"), stderr),
      ]);
    },
  };
}

// Kills: using a shell command, ambient SSH identities/trust, bracketed destination, a non-pinned key, or transmitting a token outside the stdin header.
test("pins a single matching host key and starts SSH with exact argv", async () => {
  await inTemp(async (dir) => {
    const fake = await standIn(dir);
    await fake.reply(0, hello());
    const data = await fake.deps.connect(lease);
    const header = { verb: "hello", execToken: lease.execToken, args: {} } as const;
    expect(await data.hello(header)).toBe(hello());
    expect((await readFile(join(dir, "scan-args"), "utf8")).trimEnd().split("\n")).toEqual([
      "-T",
      "5",
      "-p",
      "2222",
      "--",
      "::1",
    ]);
    const known = fake.pinFiles[0]?.path;
    if (known === undefined) throw new Error("Missing host pin file");
    expect(fake.pinFiles).toEqual([
      {
        path: known,
        mode: 0o600,
        text: `[::1]:2222 ${keyType} ${keyBlob.toString("base64")}\n`,
      },
    ]);
    expect((await readFile(join(dir, "ssh-args"), "utf8")).trimEnd().split("\n")).toEqual([
      "-F",
      "/dev/null",
      "-T",
      "-q",
      "-i",
      join(dir, "identity"),
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "IdentityAgent=none",
      "-o",
      "PreferredAuthentications=publickey",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=4",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      `UserKnownHostsFile=${known}`,
      "-o",
      "GlobalKnownHostsFile=/dev/null",
      "-o",
      "UpdateHostKeys=no",
      "-p",
      "2222",
      "-l",
      "sandbox",
      "--",
      "::1",
      "hello",
    ]);
    expect(await readFile(join(dir, "stdin"), "utf8")).toBe(JSON.stringify(header) + "\n");
    expect(await readdir(dir)).not.toContain(basename(dirname(known)));
  });
});

// Kills: hard-coding the handshake or keepalive options instead of passing the configured values to SSH.
test("honors configured SSH handshake and keepalive timing", async () => {
  await inTemp(async (dir) => {
    const fake = await standIn(dir, {
      sshConnectTimeoutS: 2,
      sshServerAliveIntervalS: 3,
      sshServerAliveCountMax: 5,
    });
    await fake.reply(0, hello());
    const data = await fake.deps.connect(lease);
    expect(await data.hello(helloRequest)).toBe(hello());
    const argv = (await readFile(join(dir, "ssh-args"), "utf8")).split("\n");
    expect(argv).toContain("ConnectTimeout=2");
    expect(argv).toContain("ServerAliveInterval=3");
    expect(argv).toContain("ServerAliveCountMax=5");
  });
});

// Kills: formatting the port-22 known_hosts key as a nondefault host and port.
test.each([
  ["node.example.invalid", "node.example.invalid"],
  ["[::1]", "::1"],
])("uses the bare host for a port-22 pin (%s)", async (host, knownHost) => {
  await inTemp(async (dir) => {
    const fake = await standIn(dir);
    await fake.reply(0, hello());
    const data = await fake.deps.connect({ ...lease, ssh: { ...lease.ssh, host, port: 22 } });
    expect(await data.hello(helloRequest)).toBe(hello());
    expect(fake.pinFiles.map(({ text }) => text)).toEqual([
      `${knownHost} ${keyType} ${keyBlob.toString("base64")}\n`,
    ]);
  });
});

// Kills: accepting a matching keyscan line with an extra field.
test("refuses a pin from a keyscan line with trailing fields", async () => {
  await inTemp(async (dir) => {
    const fake = await standIn(dir);
    await writeFile(
      join(dir, "keyscan"),
      `#!/bin/sh\nprintf '%s\\n' 'ignored ${keyType} ${keyBlob.toString("base64")} extra'\n`,
    );
    expect(await failureOf(fake.deps.connect(lease))).toMatchObject({ reason: "ssh" });
    expect(fake.pinFiles).toEqual([]);
    expect(await readdir(dir)).not.toContain("ssh-args");
  });
});

// Kills: omitting the non-exec wall deadline or mapping its expiry to ssh.
test("bounds a non-exec SSH exchange when the TCP peer never replies", async () => {
  await withSilentTcp(async (port, accepted, watchdogFired) => {
    await inTemp(async (dir) => {
      const fake = await standIn(dir, { sshBinary: "/usr/bin/ssh", sshExchangeTimeoutMs: 300 });
      const data = await fake.deps.connect({
        ...lease,
        ssh: { ...lease.ssh, host: "127.0.0.1", port },
      });
      const error: unknown = await data.hello(helloRequest).catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(DeferError);
      expect(error).toMatchObject({ reason: "transport" });
      expect(accepted()).toBe(1);
      expect(watchdogFired()).toBe(false);
    });
  });
});

// Kills: using the structured deadline for exec, ignoring the requested timeout or omitting exec slack.
test("lets the node return a result beyond the structured deadline and requested timeout", async () => {
  await inTemp(async (dir) => {
    const fake = await standIn(dir, { sshExchangeTimeoutMs: 50, sshExecSlackMs: 1500 });
    await writeFile(
      join(dir, "ssh"),
      "#!/bin/sh\n/bin/cat >/dev/null\n/bin/sleep 1.1\nprintf '%s\\n' '@@SANDBOX-RC 0 1.1 0 0@@' >&2\n",
    );
    const data = await fake.deps.connect(lease);
    expect(await data.exec({ ...request, args: { ...request.args, timeoutS: 1 } })).toMatchObject({
      rc: 0,
      timedOut: false,
    });
  });
});

// Kills: disabling the exec backstop or treating a client deadline as an authoritative node timeout.
test("uses the exec deadline only as a transport backstop", async () => {
  await withSilentTcp(async (port, accepted, watchdogFired) => {
    await inTemp(async (dir) => {
      const fake = await standIn(dir, { sshBinary: "/usr/bin/ssh", sshExecSlackMs: 100 });
      const data = await fake.deps.connect({
        ...lease,
        ssh: { ...lease.ssh, host: "127.0.0.1", port },
      });
      expect(
        await failureOf(data.exec({ ...request, args: { ...request.args, timeoutS: 1 } })),
      ).toMatchObject({ reason: "transport" });
      expect(accepted()).toBe(1);
      expect(watchdogFired()).toBe(false);
    });
  });
});

async function* archive(): AsyncGenerator<Uint8Array> {
  yield await Promise.resolve(new Uint8Array([0, 255]));
  yield new Uint8Array([10]);
}

// Kills: mangling binary body bytes, not half-closing after the body, or accepting a contradictory byte count.
test("sends header, finite binary body and EOF before consuming the apply result", async () => {
  await inTemp(async (dir) => {
    const fake = await standIn(dir);
    await fake.reply(0, '{"applied":1,"bytes":3}\n');
    const data = await fake.deps.connect(lease);
    const apply = {
      verb: "sync-apply",
      execToken: lease.execToken,
      args: { planId: "plan", bytes: 3 },
    } as const;
    await data.syncApply(apply, archive());
    expect(await readFile(join(dir, "stdin"))).toEqual(
      Buffer.concat([Buffer.from(JSON.stringify(apply) + "\n"), Buffer.from([0, 255, 10])]),
    );
    await fake.reply(0, '{"applied":1,"bytes":2}\n');
    expect(await data.syncApply(apply, archive()).catch((error: unknown) => error)).toMatchObject({
      reason: "transport",
    });
    expect(
      await data
        .syncApply({ ...apply, args: { ...apply.args, bytes: 4 } }, archive())
        .catch((error: unknown) => error),
    ).toMatchObject({ reason: "client_error" });
  });
});

// Kills: using the wrong plan/prepare verbs or trusting an apply count at odds with the validated plan.
test("validates plan and prepare replies and checks the plan's apply count", async () => {
  await inTemp(async (dir) => {
    const fake = await standIn(dir);
    const data = await fake.deps.connect(lease);
    await fake.reply(0, '{"planId":"plan","need":[],"remove":[]}\n');
    const plan = { verb: "sync-plan" as const, execToken: lease.execToken, args: { manifest: [] } };
    expect(await data.syncPlan(plan)).toEqual({
      planId: "plan",
      need: [],
      remove: [],
    });
    expect(await readFile(join(dir, "stdin"), "utf8")).toBe(JSON.stringify(plan) + "\n");
    await fake.reply(0, '{"applied":1,"bytes":3}\n');
    const apply = {
      verb: "sync-apply",
      execToken: lease.execToken,
      args: { planId: "plan", bytes: 3 },
    } as const;
    expect(await data.syncApply(apply, archive()).catch((error: unknown) => error)).toMatchObject({
      reason: "transport",
    });
    await fake.reply(0, JSON.stringify({ cacheKey: "a".repeat(64), hit: true, secs: 0 }) + "\n");
    const prepare = {
      verb: "prepare",
      execToken: lease.execToken,
      args: { lockfileDigest: "b".repeat(64), bun: "1.4.3", gitContext: null },
    } as const;
    expect(await data.prepare(prepare)).toEqual({ cacheKey: "a".repeat(64), hit: true, secs: 0 });
    expect(await readFile(join(dir, "stdin"), "utf8")).toBe(JSON.stringify(prepare) + "\n");
    expect((await readFile(join(dir, "ssh-args"), "utf8")).trimEnd().split("\n").at(-1)).toBe(
      "prepare",
    );
  });
});

// Kills: interpreting stdout as control, leaking stderr protocol metadata, failing to undo child escaping, or deriving timeout from rc alone.
test("decodes exec framing before child escapes and verifies the computed timeout", async () => {
  await inTemp(async (dir) => {
    const fake = await standIn(dir);
    const data = await fake.deps.connect(lease);
    const marker = formatTimeoutMarker(request.args.argv, 3) + "\n";
    const stdout = "@@SANDBOX-ERR reject no@@\n";
    const child = "\\@@SANDBOX-RC 0 0 0 0@@\n\\sandbox-exec: child\n\\\\child\n";
    const trailer = "@@SANDBOX-RC 124 3 0.25 10@@\n";
    await fake.reply(124, stdout, child + "@@SANDBOX-OUTPUT-LIMIT@@\n" + marker + trailer);
    expect(await data.exec(request)).toEqual({
      stdout,
      stderr: "@@SANDBOX-RC 0 0 0 0@@\nsandbox-exec: child\n\\child\n",
      rc: 124,
      timedOut: true,
    });
    await fake.reply(124, "", trailer);
    expect(await data.exec(request)).toMatchObject({ rc: 124, timedOut: false });
  });
});

// Kills: comparing timeout lines after lossy UTF-8 decoding instead of comparing their bytes.
test("rejects a timeout whose invalid bytes decode to the expected marker", async () => {
  await inTemp(async (dir) => {
    const fake = await standIn(dir);
    const args: ExecRequest["args"] = { ...request.args, argv: ["check�"] };
    const marker = formatTimeoutMarker(args.argv, args.timeoutS);
    const [prefix = "", suffix = ""] = marker.split("�");
    await fake.reply(
      124,
      "",
      Buffer.concat([
        Buffer.from(prefix),
        Buffer.from([255]),
        Buffer.from(suffix + "\n@@SANDBOX-RC 124 3 0 0@@\n"),
      ]),
    );
    const data = await fake.deps.connect(lease);
    expect(await data.exec({ ...request, args }).catch((error: unknown) => error)).toMatchObject({
      reason: "transport",
    });
  });
});

// Kills: treating trailing bytes, contradictory SSH status, a malformed timeout or duplicate/misplaced output metadata as authoritative.
test.each([
  [0, "@@SANDBOX-RC 0 0 0 0@@\ntrailing"],
  [1, "@@SANDBOX-RC 0 0 0 0@@\n"],
  [124, "sandbox-exec: wrong\n@@SANDBOX-RC 124 0 0 0@@\n"],
  [0, "@@SANDBOX-OUTPUT-LIMIT@@\n@@SANDBOX-OUTPUT-LIMIT@@\n@@SANDBOX-RC 0 0 0 0@@\n"],
  [0, "@@SANDBOX-OUTPUT-LIMIT@@\nchild\n@@SANDBOX-RC 0 0 0 0@@\n"],
  [69, "@@SANDBOX-ERR lease_invalid Invalid lease@@\n"],
  [255, "partial child output"],
])("rejects contradictory exec framing (%s, %s)", async (rc, stderr) => {
  await inTemp(async (dir) => {
    const fake = await standIn(dir);
    await fake.reply(rc, "", stderr);
    expect(
      await (await fake.deps.connect(lease)).exec(request).catch((error: unknown) => error),
    ).toMatchObject({
      reason: "transport",
    });
  });
});

// Kills: exposing a raw ERR marker or treating a node refusal as a child result.
test.each([
  [65, "reject", "bad args", "client_error"],
  [65, "quota", "too large", "client_error"],
  [65, "lease_invalid", "Invalid lease", "client_error"],
  [69, "unavailable", "busy", "client_error"],
  [69, "tool_missing", "missing", "ToolchainMissing"],
  [69, "preempted", "preempted", "preempted"],
])("maps authoritative ERR %s %s", async (rc, code, message, reason) => {
  await inTemp(async (dir) => {
    const fake = await standIn(dir);
    await fake.reply(rc, "stdout", `child\n@@SANDBOX-ERR ${code} ${message}@@\n`);
    expect(
      await (await fake.deps.connect(lease)).exec(request).catch((error: unknown) => error),
    ).toMatchObject({
      reason,
      output: { stdout: "stdout", stderr: "child\n" },
    });
  });
});

// Kills: treating establishment exit 255 as a reply, classifying ambiguous exec 255 as ssh, or authenticating after a host-key mismatch.
test("distinguishes empty non-exec and exec exit 255 without authenticating on a pin mismatch", async () => {
  await inTemp(async (dir) => {
    const fake = await standIn(dir);
    expect(
      await fake.deps
        .connect({
          ...lease,
          ssh: { ...lease.ssh, hostKeyFingerprint: "SHA256:" + "A".repeat(43) },
        })
        .catch((error: unknown) => error),
    ).toMatchObject({ reason: "ssh" });
    expect(await readdir(dir)).not.toContain("ssh-args");
    await fake.reply(255);
    const data = await fake.deps.connect(lease);
    expect(await failureOf(data.hello(helloRequest))).toMatchObject({ reason: "ssh" });
    expect(await failureOf(data.exec(request))).toMatchObject({ reason: "transport" });
  });
});

// Kills: rejecting all structured ERR replies as transport or accepting exec-only output metadata on one.
test("maps standalone structured ERR replies but rejects an output-limit prefix", async () => {
  await inTemp(async (dir) => {
    const fake = await standIn(dir);
    const data = await fake.deps.connect(lease);
    const prepare = {
      verb: "prepare",
      execToken: lease.execToken,
      args: { lockfileDigest: "b".repeat(64), bun: "1.4.3", gitContext: null },
    } as const;
    await fake.reply(69, "", "@@SANDBOX-ERR tool_missing Missing toolchain@@\n");
    expect(await failureOf(data.prepare(prepare))).toMatchObject({ reason: "ToolchainMissing" });
    await fake.reply(65, "", "@@SANDBOX-ERR reject Invalid manifest@@\n");
    expect(
      await failureOf(
        data.syncPlan({ verb: "sync-plan", execToken: lease.execToken, args: { manifest: [] } }),
      ),
    ).toMatchObject({ reason: "client_error" });
    const preempted = "@@SANDBOX-ERR preempted Lease preempted@@\n";
    await fake.reply(69, "", preempted);
    expect(await failureOf(data.signal(signalRequest))).toMatchObject({ reason: "preempted" });
    expect(
      await failureOf(
        data.syncApply(
          {
            verb: "sync-apply",
            execToken: lease.execToken,
            args: { planId: "plan", bytes: 3 },
          },
          archive(),
        ),
      ),
    ).toMatchObject({ reason: "preempted" });
    await fake.reply(69, "", "@@SANDBOX-OUTPUT-LIMIT@@\n" + preempted);
    expect(await failureOf(data.signal(signalRequest))).toMatchObject({ reason: "transport" });
  });
});

// Kills: ignoring stderr on structured success or trimming a structured line before validation.
test.each([
  ['{"signalled":false}\n', "junk\n"],
  [' {"signalled":false}\n', ""],
  ['{"signalled":false} \n', ""],
])("rejects noncanonical structured success (%j, %j)", async (stdout, stderr) => {
  await inTemp(async (dir) => {
    const fake = await standIn(dir);
    await fake.reply(0, stdout, stderr);
    const data = await fake.deps.connect(lease);
    expect(await failureOf(data.signal(signalRequest))).toMatchObject({ reason: "transport" });
  });
});

// Kills: removing the structured parser's size check independently of the pipe read cap.
test("rejects an otherwise valid structured line one byte over the cap", () => {
  const reply = { rc: 0, stderr: new Uint8Array(), sent: true };
  const legal = new TextEncoder().encode('"' + "a".repeat(16 * 1024 * 1024 - 2) + '"\n');
  expect(structuredLine({ ...reply, stdout: legal })).toHaveLength(legal.length);
  const oversized = new TextEncoder().encode('"' + "a".repeat(16 * 1024 * 1024 - 1) + '"\n');
  expect(() => structuredLine({ ...reply, stdout: oversized })).toThrow(DeferError);
});

// Kills: accepting a structured reply with extra lines, duplicate fields or a success alongside ERR.
test("requires one strict structured reply line", async () => {
  await inTemp(async (dir) => {
    const fake = await standIn(dir);
    const data = await fake.deps.connect(lease);
    const signal = {
      verb: "signal",
      execToken: lease.execToken,
      args: { execId: "id", sig: "SIGTERM" },
    } as const;
    await fake.reply(0, '{"signalled":false}\n');
    await data.signal(signal);
    expect(await readFile(join(dir, "stdin"), "utf8")).toBe(JSON.stringify(signal) + "\n");
    for (const stdout of ['{"signalled":false}\n\n', '{"signalled":false,"signalled":true}\n']) {
      await fake.reply(0, stdout);
      expect(await data.signal(signal).catch((error: unknown) => error)).toMatchObject({
        reason: "transport",
      });
    }
    await fake.reply(69, '{"signalled":false}\n', "@@SANDBOX-ERR unavailable busy@@\n");
    expect(await data.signal(signal).catch((error: unknown) => error)).toMatchObject({
      reason: "transport",
    });
  });
});

const exportVerbs = [...verbs, "export-plan", "export-read"] as const;
const exportLease = { ...lease, execToken: execToken(0, 900, "check", exportVerbs) };
const exportPath = ".cell-export/result.txt";
const exportRead: ExportReadRequest = {
  verb: "export-read",
  execToken: exportLease.execToken,
  args: { paths: [exportPath] },
};

/** A session that has said hello and planned one export file of `size` bytes. */
async function exportSession(
  fake: StandIn,
  size: number,
): Promise<{
  data: Awaited<ReturnType<StandIn["deps"]["connect"]>>;
  tar: Awaited<ReturnType<typeof exportTar>>;
}> {
  const data = await fake.deps.connect(exportLease);
  await fake.reply(0, hello(exportVerbs));
  await data.hello({ verb: "hello", execToken: exportLease.execToken, args: {} });
  const tar = await exportTar([{ path: exportPath, data: new Uint8Array(size).fill(0x78) }]);
  await fake.reply(0, JSON.stringify(tar.plan) + "\n");
  const plan = { verb: "export-plan", execToken: exportLease.execToken, args: {} } as const;
  expect(await data.exportPlan(plan)).toEqual(tar.plan);
  return { data, tar };
}

async function replyLater(
  dir: string,
  seconds: string,
  tar: { line: object; body: Uint8Array },
): Promise<void> {
  await writeFile(
    join(dir, "reply"),
    Buffer.concat([Buffer.from(JSON.stringify(tar.line) + "\n"), tar.body]),
  );
  await writeFile(
    join(dir, "ssh"),
    `#!/bin/sh\n/bin/cat > /dev/null\n/bin/sleep ${seconds}\n/bin/cat "${join(dir, "reply")}"\n`,
    { mode: 0o700 },
  );
}

// Kills: starting the export verbs under another forced command, or bounding the export-read body by the line cap.
test("runs export-plan and export-read as their own forced commands", async () => {
  await inTemp(async (dir) => {
    const fake = await standIn(dir);
    const command = async (): Promise<string | undefined> =>
      (await readFile(join(dir, "ssh-args"), "utf8")).trimEnd().split("\n").at(-1);
    const { data, tar } = await exportSession(fake, 16 * 1024 * 1024 + 2);
    expect(await command()).toBe("export-plan");
    await writeFile(
      join(dir, "stdout"),
      Buffer.concat([Buffer.from(JSON.stringify(tar.line) + "\n"), tar.body]),
    );
    const result = await data.exportRead(exportRead);
    expect({ bytes: result.bytes, sha256: result.sha256, members: result.members }).toEqual({
      ...tar.line,
      members: tar.plan.files,
    });
    expect(await command()).toBe("export-read");
    expect(await readFile(join(dir, "stdin"), "utf8")).toBe(JSON.stringify(exportRead) + "\n");
  });
});

// Kills: holding export-read to the deadline of the other verbs that are not exec.
test("gives export-read its own deadline, longer than the exchange deadline", async () => {
  await inTemp(async (dir) => {
    const fake = await standIn(dir, { sshExchangeTimeoutMs: 1000, exportReadTimeoutMs: 10000 });
    const { data, tar } = await exportSession(fake, 3);
    await replyLater(dir, "1.5", tar);
    expect((await data.exportRead(exportRead)).members).toEqual(tar.plan.files);
  });
});

// Kills: leaving export-read on the exchange deadline when its own deadline is shorter.
test("ends an export-read at its own deadline", async () => {
  await inTemp(async (dir) => {
    const fake = await standIn(dir, { sshExchangeTimeoutMs: 600000, exportReadTimeoutMs: 100 });
    const { data, tar } = await exportSession(fake, 3);
    await replyLater(dir, "600", tar);
    const started = performance.now();
    expect(await failureOf(data.exportRead(exportRead))).toMatchObject({ reason: "transport" });
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

// Kills: reading export-read stderr up to the export cap, which waits on a node that keeps the channel open.
test("stops reading export-read stderr at the line cap", async () => {
  await inTemp(async (dir) => {
    const fake = await standIn(dir, { sshExchangeTimeoutMs: 600000, exportReadTimeoutMs: 600000 });
    const { data } = await exportSession(fake, 3);
    await writeFile(join(dir, "big"), "x".repeat(16 * 1024 * 1024 + 2));
    await writeFile(
      join(dir, "ssh"),
      `#!/bin/sh\n/bin/cat > /dev/null\n/bin/cat "${join(dir, "big")}" >&2\nexec /bin/sleep 600\n`,
      { mode: 0o700 },
    );
    expect(await failureOf(data.exportRead(exportRead))).toMatchObject({ reason: "transport" });
  });
});
