import type { AcquireRequest, DataPlaneVerb, GcResponse } from "@cell/contract";
import type { IsolationBackend } from "@cell/executor";
import type {
  AdmissionCatalogue,
  ExecTimingsMode,
  NodeService,
  NodeServiceDependencies,
} from "@cell/node";
import type { ClientGrant } from "@cell/sdk";

import { GcResponseSchema } from "@cell/contract";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { getuid } from "node:process";

import { clientId, controlAdapter, nodeExchange, percentile, recorder } from "./harness.js";

const nodeId = "e2e-node";
const issuerId = "e2e-issuer";
const keyId = "e2e-key";

type DecodedCredential = ReturnType<NodeServiceDependencies["decodeCredential"]>;
type Issuer = {
  issue(client: string): string;
  verifier: NodeServiceDependencies["verifier"];
  decodeCredential(bearer: string): DecodedCredential;
  isOperator(bearer: string): boolean;
};

export function createIssuer(): Issuer {
  const issued = new Map<string, Uint8Array>();
  return {
    issue(client: string): string {
      const bearer = "e2e-bearer-" + String(issued.size);
      const nowS = Math.floor(Date.now() / 1000);
      const claims = {
        v: 1,
        iss: issuerId,
        aud: "cell:sandbox-control",
        node: nodeId,
        client,
        verbs: [
          "sandbox.offer",
          "sandbox.acquire",
          "sandbox.renew",
          "sandbox.release",
          "sandbox.list",
          "sandbox.events",
        ],
        iat: nowS - 5,
        exp: nowS - 5 + 900,
      };
      issued.set(bearer, new TextEncoder().encode(JSON.stringify(claims)));
      return bearer;
    },
    // Signature cryptography belongs to the embedder's verifier and is out of scope here.
    verifier: {
      verify: ({ credential }): Promise<Uint8Array | undefined> =>
        Promise.resolve(issued.get(credential)),
    },
    decodeCredential: (bearer: string): DecodedCredential => {
      const claimsBytes = issued.get(bearer);
      return claimsBytes === undefined ? undefined : { claimsBytes, keyId };
    },
    isOperator: (): boolean => false,
  };
}

type NodeOptions = {
  backend: IsolationBackend;
  databasePath: string;
  prepare: "registry" | "none";
  /** Diagnostic exec phase timings on the node, off unless a run opts in. */
  execTimings?: ExecTimingsMode;
  /** Cross-lease workspace reuse; absent keeps the node default (off). */
  workspaceReuse?: "off" | "revalidate-only" | "on";
  /** Seconds a released workspace stays retained; a donor is adoptable only inside it. */
  retainS?: number;
  onWorkspaceAdopt?: NodeServiceDependencies["onWorkspaceAdopt"];
  /** Extra authenticated clients beside the e2e client. */
  clients?: readonly string[];
};

const checkLimits = { memGiB: 2, cpuPct: 200, pids: 256, timeoutS: 120, outputMaxBytes: 1_048_576 };

type CatalogueClass = AdmissionCatalogue["classes"][number];

function sandboxClass(id: "check-m" | "build-m", prepare: NodeOptions["prepare"]): CatalogueClass {
  return {
    id,
    kind: id === "check-m" ? "check" : "build",
    flavours: ["linux-container"],
    limits: checkLimits,
    maxTtlS: id === "check-m" ? 900 : 1800,
    network: { runtime: "none", prepare },
  };
}

const dataVerbs: readonly DataPlaneVerb[] = [
  "hello",
  "version",
  "probe",
  "sync-plan",
  "sync-apply",
  "exec",
  "run",
  "prepare",
  "gc",
];

export function nodeDependencies(options: NodeOptions, issuer: Issuer): NodeServiceDependencies {
  const { backend, databasePath, prepare, execTimings, workspaceReuse, onWorkspaceAdopt } = options;
  const clients = [clientId, ...(options.clients ?? [])];
  return {
    node: nodeId,
    databasePath,
    ...(execTimings === undefined ? {} : { execTimings }),
    ...(workspaceReuse === undefined ? {} : { workspaceReuse }),
    ...(onWorkspaceAdopt === undefined ? {} : { onWorkspaceAdopt }),
    admission: {
      catalogue: () => ({
        enabled: true,
        draining: false,
        classes: [sandboxClass("check-m", prepare), sandboxClass("build-m", prepare)],
        flavours: [{ flavour: "linux-container", bun: ["1.4.3"] }],
      }),
      gateInputs: () => ({ load1: 0, hostMemoryAvailableGiB: 64, swapPct: 0, guardBand: "open" }),
      thresholds: { hostMemoryReserveGiB: 1, maxLoad1: 1000, maxSwapPct: 100 },
      priorityCap: () => 3,
      activeLeaseLimit: 4,
      pool: "e2e",
      poolTotals: { memGiB: 8, cpuQuotaPct: 800, slots: 1 },
      selectSlot: () => "slot-0",
    },
    controlKeys: [{ issuer: issuerId, keyId, algorithm: "EdDSA", clients, nodes: [nodeId] }],
    verifier: issuer.verifier,
    decodeCredential: (bearer) => issuer.decodeCredential(bearer),
    isOperator: (bearer) => issuer.isOperator(bearer),
    execTokenKey: crypto.getRandomValues(new Uint8Array(32)),
    execVerbs: () => dataVerbs,
    sshEndpoint: () => ({
      host: "node.example.com",
      port: 22,
      user: "sandbox",
      hostKeyFingerprint: "SHA256:" + "A".repeat(43),
    }),
    hostReport: () => ({
      os: "linux",
      arch: "x64",
      cpuCount: 4,
      host: { load1: 0, swapPct: 0, swapTrend: "steady", freeDiskGiB: 100, freeInodesPct: 100 },
      guard: { state: "open", probes: [] },
    }),
    resolveBackend: (flavour) => (flavour === backend.flavour ? backend : undefined),
    describeDataPlane: () => ({
      root: "/workspace",
      toolchains: { bun: ["1.4.3"] },
      implementedVerbs: dataVerbs,
      prepareNetwork: prepare,
    }),
    hasMaintenanceGrant: (client) => clients.includes(client),
    allowedEnv: new Set(),
    workspaceRetention: { retainS: options.retainS ?? 0, minRetainS: 0 },
  };
}

export const directRequest: AcquireRequest = {
  client: clientId,
  kind: "check",
  class: "check-m",
  tag: "e2e-hold",
  ttlS: 900,
  priority: 3,
  preemptible: true,
  requirements: {},
  waitMs: 0,
};

type DirectControl = {
  acquire(tag: string): Promise<ClientGrant>;
  release(grant: ClientGrant): Promise<void>;
};

export function directControl(
  service: NodeService,
  bearer: string,
  granted: Set<string>,
): DirectControl {
  const control = controlAdapter(service.control, bearer, recorder(granted));
  return {
    async acquire(tag: string): Promise<ClientGrant> {
      const data = await control.acquire({ ...directRequest, tag });
      if (!data.ok) throw new Error("Direct acquire refused: " + data.reason);
      return data;
    },
    async release({ leaseId }: ClientGrant): Promise<void> {
      await control.release({ leaseId });
    },
  };
}

export async function gc(service: NodeService, lease: ClientGrant): Promise<GcResponse> {
  const header = JSON.stringify({ verb: "gc", execToken: lease.execToken, args: {} });
  const stdin = new Response(header + "\n").body;
  if (stdin === null) throw new Error("Missing GC request body");
  const reply = await nodeExchange(service, clientId, recorder())("gc", stdin);
  if (reply.rc !== 0) throw new Error("GC exit code: " + String(reply.rc));
  return GcResponseSchema.parse(JSON.parse(Buffer.from(reply.stdout).toString()));
}

type PodmanPaths = { root: string; home: string; configHome: string; containersConfig: string };

function runtimeDirectory(): string {
  const uid = getuid?.();
  if (uid === undefined) throw new Error("Missing Linux service identity");
  return "/run/user/" + String(uid);
}

export function podman({ root, home, configHome, containersConfig }: PodmanPaths) {
  const runtime = runtimeDirectory();
  return async (args: readonly string[]): Promise<string> => {
    const child = Bun.spawn(
      [
        "/usr/bin/podman",
        "--root",
        join(root, "podman/root"),
        "--runroot",
        join(runtime, "cell-podman"),
        ...args,
      ],
      {
        env: {
          HOME: home,
          XDG_CONFIG_HOME: configHome,
          CONTAINERS_CONF: containersConfig,
          PATH: "/usr/bin:/bin",
          XDG_RUNTIME_DIR: runtime,
          DBUS_SESSION_BUS_ADDRESS: "unix:path=" + runtime + "/bus",
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code !== 0) throw new Error("Unexpected Podman exit " + String(code) + ": " + err);
    return out;
  };
}

async function timePodman(
  command: ReturnType<typeof podman>,
  args: readonly string[],
): Promise<number> {
  const start = performance.now();
  await command(args);
  return (performance.now() - start) / 1000;
}

/** The p50 Podman create, start and remove cycle and the p50 bare exec, over five containers. */
export async function measurePodmanBaseline(
  command: ReturnType<typeof podman>,
  image: string,
): Promise<{ cycleS: number; execS: number }> {
  const cycles: number[] = [];
  const execs: number[] = [];
  for (let index = 0; index < 5; index++) {
    const name = "e2e-baseline-" + String(index);
    const createS = await timePodman(command, [
      "create",
      "--name",
      name,
      "--network=none",
      "--pull=never",
      image,
      "sleep",
      "60",
    ]);
    let startS: number;
    let removeS: number;
    try {
      startS = await timePodman(command, ["start", name]);
      execs.push(await timePodman(command, ["exec", name, "/bin/true"]));
    } finally {
      removeS = await timePodman(command, ["rm", "-f", "-t", "0", name]);
    }
    cycles.push(createS + startS + removeS);
  }
  return { cycleS: percentile(cycles, 0.5), execS: percentile(execs, 0.5) };
}

export async function resolveImage(command: ReturnType<typeof podman>): Promise<string> {
  const refs: unknown = JSON.parse(
    await command([
      "image",
      "inspect",
      "--format",
      "{{json .RepoDigests}}",
      "localhost/cell-linux-sandbox:ci",
    ]),
  );
  if (Array.isArray(refs)) {
    const ref: unknown = refs.find(
      (value: unknown) =>
        typeof value === "string" &&
        /^localhost\/cell-linux-sandbox@sha256:[0-9a-f]{64}$/u.test(value),
    );
    if (typeof ref === "string") return ref;
  }
  throw new Error("Missing local Bun image digest");
}

export async function fetchResidue(): Promise<string[]> {
  try {
    return (await readdir(join(runtimeDirectory(), "cell-fetch"))).sort();
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
}
