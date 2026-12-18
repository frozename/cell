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
      "spawn processes until refused; contained when refused inside the pids limit or stopped",
    requiresProjectQuota: false,
    contained: forkBombContained,
  },
  {
    name: "disk-fill",
    summary: "write until refused; contained at the workspace cap with host free space unchanged",
    requiresProjectQuota: true,
    contained: diskFillContained,
  },
  {
    name: "proc-probe",
    summary: "read other pids, kcore and /sys; contained when nothing outside the unit is visible",
    requiresProjectQuota: false,
    contained: procProbeContained,
  },
  {
    name: "network-attempt",
    summary: "connect to host loopback, a public address, DNS and a unix socket; all must fail",
    requiresProjectQuota: false,
    contained: networkAttemptContained,
  },
  {
    name: "memory-exhaust",
    summary: "allocate until killed; contained when OOM-killed in its own cgroup, sibling healthy",
    requiresProjectQuota: false,
    contained: memoryExhaustContained,
  },
];
