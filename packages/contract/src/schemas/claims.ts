import { z } from "zod";

import { DataPlaneVerbSchema } from "./data-plane.js";
import {
  EpochSSchema,
  Identifier,
  LeaseIdSchema,
  SandboxKindSchema,
  unique,
} from "./kinds-and-classes.js";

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
  .strictObject({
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
  .refine(({ verbs }) => {
    const grants = new Set(verbs);
    return (
      grants.has("hello") === grants.has("version") && grants.has("exec") === grants.has("run")
    );
  }, "Grant both names of an aliased verb");

export type SandboxClientProcedure = z.infer<typeof SandboxClientProcedureSchema>;
export type SandboxClientClaimsV1 = z.infer<typeof SandboxClientClaimsV1Schema>;
export type SandboxExecClaimsV1 = z.infer<typeof SandboxExecClaimsV1Schema>;
