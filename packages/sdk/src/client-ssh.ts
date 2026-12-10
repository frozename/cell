import {
  AcquireResponseSchema,
  type DataPlaneVerb,
  ExecRequestSchema,
  HelloRequestSchema,
  PrepareRequestSchema,
  PrepareResponseSchema,
  SignalRequestSchema,
  SignalResponseSchema,
  SyncApplyRequestSchema,
  SyncApplyResponseSchema,
  SyncPlanRequestSchema,
  SyncPlanResponseSchema,
} from "@cell/contract";
import { createHash } from "node:crypto";
import { posix } from "node:path";

import type { ClientDependencyOptions, TransportTiming } from "./client-dependencies.js";

import { type ClientGrant, DeferError, type RunClientDependencies } from "./client-api.js";
import { execReply, type SshReply, structured, structuredLine } from "./client-ssh-reply.js";
import { absolutePath } from "./client-state.js";
import { maxLineBytes, readCapped } from "./client-stream.js";

type Settings = Pick<
  ClientDependencyOptions,
  "fs" | "stateDir" | "sshBinary" | "sshKeyscanBinary" | "identityFile"
> &
  Omit<TransportTiming, "controlTimeoutMs" | "acquireSlackMs">;
type Target = { host: string; port: string; user: string };
type Header = { verb: DataPlaneVerb; execToken: string; args: unknown };
type Body = { archive: AsyncIterable<Uint8Array>; bytes: number };
const encoder = new TextEncoder();

function matchesKey(line: string, fingerprint: string): string | undefined {
  const [, type, base64, ...rest] = line.split(/[ \t]+/);
  if (
    type === undefined ||
    base64 === undefined ||
    rest.length !== 0 ||
    !/^[A-Za-z0-9][A-Za-z0-9@._+-]*$/.test(type)
  )
    return undefined;
  const key = Buffer.from(base64, "base64");
  const typeLength = Buffer.byteLength(type);
  if (
    key.length <= 4 + typeLength ||
    key.readUInt32BE(0) !== typeLength ||
    key.toString("ascii", 4, 4 + typeLength) !== type ||
    key.toString("base64") !== base64
  )
    return undefined;
  const hash = createHash("sha256").update(key).digest("base64").replace(/=+$/, "");
  return fingerprint === "SHA256:" + hash ? `${type} ${base64}` : undefined;
}

async function pinnedHost(
  settings: Settings,
  target: Target,
  fingerprint: string,
): Promise<Uint8Array> {
  const { host, port } = target;
  try {
    const keyscan = absolutePath(settings.sshKeyscanBinary ?? "/usr/bin/ssh-keyscan");
    const child = Bun.spawn({
      cmd: [keyscan, "-T", "5", "-p", port, "--", host],
      env: {},
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 10000,
      killSignal: "SIGKILL",
    });
    const [exit, keys] = await Promise.all([child.exited, readCapped(child.stdout, 65536)]);
    if (exit !== 0) throw new DeferError("ssh");
    for (const line of keys.toString("utf8").split("\n")) {
      const key = matchesKey(line, fingerprint);
      if (key !== undefined)
        return encoder.encode(`${port === "22" ? host : `[${host}]:${port}`} ${key}\n`);
    }
  } catch {
    throw new DeferError("ssh");
  }
  throw new DeferError("ssh");
}

function sshCommand(
  settings: Settings,
  knownHosts: string,
  target: Target,
  verb: DataPlaneVerb,
): string[] {
  // OpenSSH expands tokens and splits UserKnownHostsFile operands. The embedder
  // supplies a private path here, not ssh_config syntax or user-supplied fields.
  if (
    !/^[A-Za-z0-9_./-]+$/.test(knownHosts) ||
    !absolutePath(knownHosts).startsWith(posix.join(settings.stateDir, "/"))
  ) {
    throw new DeferError("ssh");
  }
  return [
    settings.sshBinary,
    "-F",
    "/dev/null",
    "-T",
    "-q",
    "-i",
    settings.identityFile,
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "IdentityAgent=none",
    "-o",
    "PreferredAuthentications=publickey",
    "-o",
    "BatchMode=yes",
    "-o",
    `ConnectTimeout=${String(settings.sshConnectTimeoutS)}`,
    "-o",
    `ServerAliveInterval=${String(settings.sshServerAliveIntervalS)}`,
    "-o",
    `ServerAliveCountMax=${String(settings.sshServerAliveCountMax)}`,
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "UserKnownHostsFile=" + knownHosts,
    "-o",
    "GlobalKnownHostsFile=/dev/null",
    "-o",
    "UpdateHostKeys=no",
    "-p",
    target.port,
    "-l",
    target.user,
    "--",
    target.host,
    verb,
  ];
}

async function writeChunk(sink: Bun.FileSink, chunk: Uint8Array): Promise<boolean> {
  try {
    if ((await sink.write(chunk)) < 0) return false;
    await sink.flush();
    return true;
  } catch {
    return false;
  }
}

async function writeBody(sink: Bun.FileSink, body: Body): Promise<boolean> {
  try {
    let length = 0;
    for await (const chunk of body.archive) {
      length += chunk.length;
      if (length > body.bytes) throw new DeferError("client_error");
      if (!(await writeChunk(sink, chunk))) return false;
    }
    if (length !== body.bytes) throw new DeferError("client_error");
    return true;
  } catch {
    throw new DeferError("client_error");
  }
}

async function writeStdin(
  sink: Bun.FileSink,
  first: Uint8Array,
  body: Body | undefined,
): Promise<boolean> {
  const began = await writeChunk(sink, first);
  const complete = began && (body === undefined || (await writeBody(sink, body)));
  try {
    await sink.end();
    return complete;
  } catch {
    return false;
  }
}

function exchangeDeadline(
  milliseconds: number,
  controller: AbortController,
): { expired: Promise<never>; clear(): void } {
  const expires = performance.now() + milliseconds;
  const expired = Promise.withResolvers<never>();
  // A single timer cannot represent all contract-valid exec durations.
  const arm = (): ReturnType<typeof setTimeout> =>
    setTimeout(
      () => {
        if (performance.now() >= expires) {
          const error = new DeferError("transport");
          expired.reject(error);
          controller.abort(error);
        } else {
          timer = arm();
        }
      },
      Math.min(Math.ceil(expires - performance.now()), 2147483647),
    );
  let timer = arm();
  return {
    expired: expired.promise,
    clear(): void {
      clearTimeout(timer);
    },
  };
}

async function exchange(
  cmd: string[],
  first: Uint8Array,
  body: Body | undefined,
  cap: number,
  timeoutMs: number,
): Promise<SshReply> {
  const controller = new AbortController();
  let child;
  try {
    child = Bun.spawn({
      cmd,
      env: {},
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      signal: controller.signal,
      killSignal: "SIGKILL",
    });
  } catch {
    throw new DeferError("ssh");
  }
  const sent = writeStdin(child.stdin, first, body);
  const stdout = readCapped(child.stdout, cap);
  const stderr = readCapped(child.stderr, cap);
  const deadline = exchangeDeadline(timeoutMs, controller);
  try {
    const [rc, out, err, wrote] = await Promise.race([
      Promise.all([child.exited, stdout, stderr, sent]),
      deadline.expired,
    ]);
    return { rc, stdout: out, stderr: err, sent: wrote };
  } catch (error: unknown) {
    controller.abort();
    await child.exited;
    if (error instanceof DeferError) throw error;
    throw new DeferError("transport");
  } finally {
    deadline.clear();
  }
}

function checked<T>(schema: { parse(value: unknown): T }, request: unknown): T {
  try {
    return schema.parse(request);
  } catch {
    throw new DeferError("client_error");
  }
}

function makeSession(settings: Settings, target: Target, pin: Uint8Array) {
  return async (
    request: Header,
    body?: Body,
    exec?: { outputMaxBytes: number; timeoutS: number },
  ): Promise<SshReply> => {
    const header = encoder.encode(JSON.stringify(request) + "\n");
    if (header.length > maxLineBytes + 1) throw new DeferError("client_error");
    const cap = exec === undefined ? maxLineBytes + 1 : 2 * exec.outputMaxBytes + 65536;
    const timeoutMs =
      exec === undefined
        ? settings.sshExchangeTimeoutMs
        : exec.timeoutS * 1000 + settings.sshExecSlackMs;
    let result: Promise<SshReply> | undefined;
    try {
      return await settings.fs.withPrivateFile(settings.stateDir, pin.slice(), (path) => {
        result = exchange(
          sshCommand(settings, path, target, request.verb),
          header,
          body,
          cap,
          timeoutMs,
        );
        return result;
      });
    } catch (error: unknown) {
      // File cleanup cannot replace an already completed protocol exchange.
      if (result !== undefined) return await result;
      if (error instanceof DeferError) throw error;
      throw new DeferError("ssh");
    }
  };
}

type DataTransport = Awaited<ReturnType<RunClientDependencies["connect"]>>;

function dataTransport(send: ReturnType<typeof makeSession>): DataTransport {
  let plan: { id: string; count: number } | undefined;
  return {
    async hello(input): ReturnType<DataTransport["hello"]> {
      return structuredLine(await send(checked(HelloRequestSchema, input)));
    },
    async syncPlan(input): ReturnType<DataTransport["syncPlan"]> {
      const result = structured(
        await send(checked(SyncPlanRequestSchema, input)),
        SyncPlanResponseSchema,
      );
      plan = { id: result.planId, count: result.need.length };
      return result;
    },
    async syncApply(input, archive): ReturnType<DataTransport["syncApply"]> {
      const request = checked(SyncApplyRequestSchema, input);
      const { bytes, planId } = request.args;
      const result = structured(await send(request, { archive, bytes }), SyncApplyResponseSchema);
      if (result.bytes !== bytes || (plan?.id === planId && result.applied !== plan.count)) {
        throw new DeferError("transport");
      }
    },
    async prepare(input): ReturnType<DataTransport["prepare"]> {
      return structured(await send(checked(PrepareRequestSchema, input)), PrepareResponseSchema);
    },
    async signal(input): ReturnType<DataTransport["signal"]> {
      structured(await send(checked(SignalRequestSchema, input)), SignalResponseSchema);
    },
    async exec(input): ReturnType<DataTransport["exec"]> {
      const request = checked(ExecRequestSchema, input);
      return execReply(await send(request, undefined, request.args), request);
    },
  };
}

function sshTarget(grant: ClientGrant): Target {
  const parsed = AcquireResponseSchema.safeParse(grant);
  if (!parsed.success || !parsed.data.ok) throw new DeferError("transport");
  const { host, port, user } = parsed.data.ssh;
  return { host: host.replace(/^\[(.*)\]$/, "$1"), port: String(port), user };
}

export function createConnect(settings: Settings): RunClientDependencies["connect"] {
  return async (grant) => {
    const target = sshTarget(grant);
    const pinned = await pinnedHost(settings, target, grant.ssh.hostKeyFingerprint);
    return dataTransport(makeSession(settings, target, pinned));
  };
}
