import { z } from "zod";

import {
  EpochSSchema,
  hasKindVerbs,
  Identifier,
  LeaseIdSchema,
  SandboxKindSchema,
  unique,
} from "./kinds-and-classes.js";
import { DataPlaneVerbSchema } from "./verbs.js";

export const SandboxClientProcedureSchema = z.enum([
  "sandbox.offer",
  "sandbox.acquire",
  "sandbox.renew",
  "sandbox.release",
  "sandbox.list",
  "sandbox.events",
]);

export const SandboxClientClaimsV1Schema = z
  .strictObject({
    v: z.literal(1),
    iss: Identifier,
    aud: z.literal("cell:sandbox-control"),
    node: Identifier,
    client: Identifier,
    verbs: z
      .tuple([SandboxClientProcedureSchema], SandboxClientProcedureSchema)
      .refine(unique, "Duplicate procedure grant"),
    iat: EpochSSchema,
    exp: EpochSSchema,
  })
  .refine(
    ({ iat, exp }) => exp > iat && exp - iat <= 900,
    "Expected a positive lifetime of at most 900 seconds",
  );

export const SandboxExecClaimsV1Schema = z
  .object({
    v: z.literal(1),
    aud: z.literal("cell:sandbox-exec"),
    node: Identifier,
    leaseId: LeaseIdSchema,
    client: Identifier,
    kind: SandboxKindSchema,
    class: Identifier,
    workspaceKey: Identifier,
    verbs: z
      .tuple([DataPlaneVerbSchema], DataPlaneVerbSchema)
      .refine(unique, "Duplicate verb grant"),
    exp: EpochSSchema,
  })
  .refine(hasKindVerbs, "Expected an offered kind with eligible verb grants")
  .refine(({ verbs }) => {
    const grants = new Set(verbs);
    return (
      grants.has("hello") === grants.has("version") && grants.has("exec") === grants.has("run")
    );
  }, "Grant both names of an aliased verb");

const base64url = z.base64url();
const macSegment = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const utf8 = new TextDecoder("utf-8", { fatal: true });

function decodeExecClaims(payload: string): SandboxExecClaimsV1 | undefined {
  if (!base64url.safeParse(payload).success) {
    return undefined;
  }
  try {
    const binary = atob(payload.replaceAll("-", "+").replaceAll("_", "/"));
    const canonical = btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    if (canonical !== payload) {
      return undefined;
    }
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const claims: unknown = JSON.parse(utf8.decode(bytes));
    const parsed = SandboxExecClaimsV1Schema.safeParse(claims);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

// Wire validation does not authenticate the MAC.
export function decodeExecToken(value: string): SandboxExecClaimsV1 | undefined {
  const [payload, mac, ...extra] = value.split(".");
  if (extra.length > 0 || mac === undefined || !macSegment.test(mac) || payload === undefined) {
    return undefined;
  }
  return decodeExecClaims(payload);
}

export const ExecTokenSchema = z
  .string()
  .refine(
    (value) => decodeExecToken(value) !== undefined,
    "Expected unpadded base64url v1 exec claims and a 32-byte MAC",
  );

export type SandboxClientProcedure = z.infer<typeof SandboxClientProcedureSchema>;
export type SandboxClientClaimsV1 = z.infer<typeof SandboxClientClaimsV1Schema>;
export type SandboxExecClaimsV1 = z.infer<typeof SandboxExecClaimsV1Schema>;
