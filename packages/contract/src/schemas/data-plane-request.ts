import { z } from "zod";

import {
  AttachRequestSchema,
  ExecRequestSchema,
  FsRequestSchema,
  GcRequestSchema,
  GitInRequestSchema,
  HelloRequestSchema,
  PrepareRequestSchema,
  ProbeRequestSchema,
  SignalRequestSchema,
  SyncApplyRequestSchema,
  SyncOutRequestSchema,
  SyncPlanRequestSchema,
} from "./data-plane.js";
import { ExportPlanRequestSchema, ExportReadRequestSchema } from "./export.js";

// The union sits apart from data-plane.ts because the section 10 requests build on its path rules.
export const DataPlaneRequestSchema = z.discriminatedUnion("verb", [
  HelloRequestSchema,
  ProbeRequestSchema,
  SyncPlanRequestSchema,
  SyncApplyRequestSchema,
  PrepareRequestSchema,
  ExecRequestSchema,
  AttachRequestSchema,
  SignalRequestSchema,
  GitInRequestSchema,
  SyncOutRequestSchema,
  FsRequestSchema,
  GcRequestSchema,
  ExportPlanRequestSchema,
  ExportReadRequestSchema,
]);

export type DataPlaneRequest = z.infer<typeof DataPlaneRequestSchema>;
