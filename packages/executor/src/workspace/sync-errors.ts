export class SyncReject extends Error {
  readonly code = "reject";

  constructor() {
    super("Invalid workspace synchronization");
  }
}

export class SyncQuota extends Error {
  readonly code = "quota";
}

export class SyncUnavailable extends Error {
  readonly code = "unavailable";
}

/**
 * The memory for an archive's entries, or for the bytes the content store supplies, is in use; the
 * plan can be applied again.
 */
export class SyncCapacity extends SyncUnavailable {}

export class SyncPreempted extends Error {
  readonly code = "preempted";
}

export class SyncLeaseInvalid extends Error {
  readonly code = "lease_invalid";
}
