import { MAX_TRANSFER_BYTES } from "@cell/contract";

export const maxArchiveWireBytes = MAX_TRANSFER_BYTES;
/** Cumulative expanded payload, excluding tar framing and PAX metadata. */
export const maxEntryPayloadBytes = MAX_TRANSFER_BYTES;
export const maxPaxMetadataBytes = 1024 * 1024;
/**
 * All PAX metadata of one archive. The paths, link targets and times of the largest manifest a
 * request line holds need less than half of it.
 */
export const maxTotalPaxMetadataBytes = 64 * 1024 * 1024;
/** Writers emit one per archive. Local headers need no limit: each precedes a counted entry. */
export const maxGlobalPaxHeaders = 1000;

// Node quota for the buffered reader. Even empty members retain an entry and a path.
export const maxArchiveEntries = 100_000;
