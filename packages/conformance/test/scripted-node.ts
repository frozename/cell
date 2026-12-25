import type { NodeConformanceHandle } from "@cell/conformance";
import type {
  DataPlaneError,
  DataPlaneErrorCode,
  DataPlaneVerb,
  SandboxExecClaimsV1,
} from "@cell/contract";
import type { ClientGrant, DataExchange, DataExchangeReply } from "@cell/sdk";

import {
  encodeDataPlaneError,
  encodeRcTrailer,
  ExecRequestSchema,
  RequestHeaderSchema,
} from "@cell/contract";

const encoder = new TextEncoder();
const verbs = ["hello", "version", "sync-plan", "sync-apply", "exec", "run"] as const;

/** The first section 4.7 stage a request fails, or how it completes. */
export type Outcome = "header" | "token" | "released" | "grant" | "arguments" | "unready" | "ok";
export type Exchange = {
  readonly verb: DataPlaneVerb;
  readonly outcome: Outcome;
  /** Whether the header asked for a verb outside the grant. */
  readonly ungranted: boolean;
  readonly foreign: boolean;
};
type Reply = { readonly rc: number; readonly stdout: string; readonly stderr: string };
/** Replaces a conforming reply with the misbehaviour under test. */
export type Fault = (exchange: Exchange, reply: Reply) => Reply;

const codes: Record<Exclude<Outcome, "ok">, DataPlaneErrorCode> = {
  header: "reject",
  token: "lease_invalid",
  released: "lease_invalid",
  grant: "reject",
  arguments: "reject",
  unready: "unavailable",
};

function dataPlaneError(code: DataPlaneErrorCode): DataPlaneError {
  if (code === "lease_invalid") return { code, sshExit: 65, message: "Invalid lease" };
  if (code === "reject" || code === "quota") return { code, sshExit: 65, message: "Refused" };
  return { code, sshExit: 69, message: "Refused" };
}

export function errorReply(code: DataPlaneErrorCode): Reply {
  const { line, sshExit } = encodeDataPlaneError(dataPlaneError(code));
  return { rc: sshExit, stdout: "", stderr: line };
}

function mintGrant(index: number): ClientGrant {
  const iat = Math.floor(Date.now() / 1000);
  const leaseId = "scripted-lease-" + String(index).padStart(22, "0");
  const claims: SandboxExecClaimsV1 = {
    v: 1,
    aud: "cell:sandbox-exec",
    node: "scripted-node",
    leaseId,
    client: "scripted-client",
    kind: "check",
    class: "check-m",
    workspaceKey: "scripted-workspace",
    verbs: [...verbs],
    iat,
    exp: iat + 900,
  };
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return {
    ok: true,
    leaseId,
    node: claims.node,
    expiresAt: claims.exp,
    kind: "check",
    class: claims.class,
    flavour: "linux-container",
    workspaceKey: claims.workspaceKey,
    limits: { memGiB: 1, cpuPct: 100, pids: 64, timeoutS: 60, outputMaxBytes: 65_536 },
    execToken: payload + "." + "A".repeat(43),
    ssh: {
      host: "node.example.com",
      port: 22,
      user: "sandbox",
      hostKeyFingerprint: "SHA256:" + "A".repeat(43),
    },
  };
}

type Lease = { readonly grant: ClientGrant; released: boolean; ready: boolean };
type Header = ReturnType<typeof RequestHeaderSchema.parse>;

function parseHeader(verb: DataPlaneVerb, stdin: string): Header | undefined {
  try {
    const parsed = RequestHeaderSchema.safeParse(JSON.parse(stdin.split("\n")[0] ?? ""));
    return parsed.success && parsed.data.verb === verb ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function isGranted(verb: unknown): boolean {
  return verbs.some((granted) => granted === verb);
}

function classify(header: Header | undefined, foreign: boolean, lease: Lease | undefined): Outcome {
  if (header === undefined) return "header";
  if (lease === undefined || foreign || header.execToken !== lease.grant.execToken) return "token";
  if (lease.released) return "released";
  if (!isGranted(header.verb)) return "grant";
  if (header.verb !== "exec") return "ok";
  if (!ExecRequestSchema.safeParse(header).success) return "arguments";
  return lease.ready ? "ok" : "unready";
}

function completed(header: Header, lease: Lease): Reply {
  const structured = (value: unknown): Reply => ({
    rc: 0,
    stdout: JSON.stringify(value) + "\n",
    stderr: "",
  });
  if (header.verb === "sync-plan") return structured({ planId: "plan", need: [], remove: [] });
  if (header.verb === "sync-apply") {
    lease.ready = true;
    return structured({ applied: 0, bytes: 1024 });
  }
  if (header.verb === "exec") {
    lease.ready = false;
    const rc = Number(/exit ([0-9]+)/.exec(JSON.stringify(header.args))?.[1] ?? 127);
    const trailer = encodeRcTrailer({ rc, secs: 0.25, cpuS: 0.1, peakRssKiB: 1024 });
    return { rc, stdout: "", stderr: trailer };
  }
  return structured({ protocol: 3, contract: "v1" });
}

export type ScriptedNode = {
  readonly handle: NodeConformanceHandle;
  readonly exchanges: Exchange[];
  readonly state: { acquired: number; released: number; closed: number };
};

/** A conforming node in memory: plain objects behind the SDK types, with one optional fault. */
export function scriptedNode(fault: Fault = (_exchange, reply) => reply): ScriptedNode {
  const exchanges: Exchange[] = [];
  const state = { acquired: 0, released: 0, closed: 0 };
  let lease: Lease | undefined;
  const exchangeAs =
    (foreign: boolean): DataExchange =>
    async (verb, stdin): Promise<DataExchangeReply> => {
      const header = parseHeader(verb, await new Response(stdin).text());
      const outcome = classify(header, foreign, lease);
      const exchange = { verb, outcome, ungranted: !isGranted(verb), foreign };
      exchanges.push(exchange);
      const conforming =
        outcome !== "ok"
          ? errorReply(codes[outcome])
          : header === undefined || lease === undefined
            ? errorReply("reject")
            : completed(header, lease);
      const reply = fault(exchange, conforming);
      return {
        rc: reply.rc,
        stdout: encoder.encode(reply.stdout),
        stderr: encoder.encode(reply.stderr),
      };
    };
  return {
    exchanges,
    state,
    handle: {
      acquire: {
        client: "scripted-client",
        kind: "check",
        class: "check-m",
        tag: "conformance",
        ttlS: 900,
        priority: 3,
        preemptible: true,
        requirements: {},
        waitMs: 0,
      },
      control: {
        acquire: (): Promise<ClientGrant> => {
          state.acquired += 1;
          lease = { grant: mintGrant(state.acquired), released: false, ready: false };
          return Promise.resolve(lease.grant);
        },
        release: ({ leaseId }): Promise<void> => {
          if (lease?.grant.leaseId === leaseId && !lease.released) {
            lease.released = true;
            state.released += 1;
          }
          return Promise.resolve();
        },
      },
      exchange: exchangeAs(false),
      foreignExchange: exchangeAs(true),
      close: (): Promise<void> => {
        state.closed += 1;
        return Promise.resolve();
      },
    },
  };
}
