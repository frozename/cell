import { type ExecRequest, formatTimeoutMarker } from "@cell/contract";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { createClientDependencies, type RunClientDependencies } from "../src/index.js";
import { grant, hello } from "./client-fixtures.js";
import { inTemp, options } from "./concrete-fixtures.js";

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

type StandIn = {
  deps: RunClientDependencies;
  pinFiles: { path: string; mode: number; text: string }[];
  reply(status: number, stdout?: string, stderr?: string | Uint8Array): Promise<void>;
};

async function standIn(dir: string): Promise<StandIn> {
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
    await data.prepare(prepare);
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

// Kills: treating establishment exit 255 as a remote child rc or authenticating after a host-key mismatch.
test("classifies early 255 and fingerprint mismatch as SSH establishment failures", async () => {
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
    expect(
      await (await fake.deps.connect(lease)).exec(request).catch((error: unknown) => error),
    ).toMatchObject({
      reason: "ssh",
    });
  });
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
