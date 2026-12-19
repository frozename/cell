import type { AdversarialCase } from "./types.js";

import {
  diskFillContained,
  forkBombContained,
  memoryExhaustContained,
  networkAttemptContained,
  procProbeContained,
} from "./criteria.js";

/** The adversarial workload table: one named case per hostile workload, each with its criterion. */
export const ADVERSARIAL_CASES: readonly AdversarialCase[] = [
  {
    name: "fork-bomb",
    summary:
      "spawn processes until refused; contained when the unit pids controller records a refusal",
    requiresProjectQuota: false,
    contained: forkBombContained,
  },
  {
    name: "disk-fill",
    summary: "write bytes and empty files until refused; contained at both project-quota caps",
    requiresProjectQuota: true,
    contained: diskFillContained,
  },
  {
    name: "proc-probe",
    summary: "read other pids, kcore and /sys; contained when a complete probe sees only the unit",
    requiresProjectQuota: false,
    contained: procProbeContained,
  },
  {
    name: "network-attempt",
    summary:
      "witness a loopback-only network, then fail every host, public, DNS and socket attempt",
    requiresProjectQuota: false,
    contained: networkAttemptContained,
  },
  {
    name: "memory-exhaust",
    summary: "allocate a bounded buffer; contained when memory cgroup evidence proves the OOM kill",
    requiresProjectQuota: false,
    contained: memoryExhaustContained,
  },
];
