import { z } from "zod";

export const DataPlaneVerbSchema = z.enum([
  "hello",
  "version",
  "probe",
  "sync-plan",
  "sync-apply",
  "prepare",
  "exec",
  "run",
  "signal",
  "git-in",
  "sync-out",
  "fs",
  "attach",
  "gc",
  // Sandbox contract v1 §10, off by default: only check is eligible and only a class that sets
  // export: true grants them (ADR 0013).
  "export-plan",
  "export-read",
]);

export type DataPlaneVerb = z.infer<typeof DataPlaneVerbSchema>;
