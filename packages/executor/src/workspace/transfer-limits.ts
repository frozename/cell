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

/**
 * The memory a reader counts for each header block it decodes, an entry's or an extended header's,
 * beside the body itself. It covers the decoded entry and the short-lived values of its parse,
 * which are most of the peak: 1.2 to 1.4 KiB for an entry and about twice that for one with an
 * extended header, of which about 0.2 KiB stays until the apply ends.
 */
export const archiveHeaderMemoryBytes = 1536;
/** What a byte of PAX metadata counts for: a path outside Latin-1 holds two bytes a character. */
export const paxMemoryPerByte = 2;
/** The most that both count for one archive; each entry has at most one extended header. */
export const maxArchiveMemoryBytes =
  (2 * maxArchiveEntries + maxGlobalPaxHeaders) * archiveHeaderMemoryBytes +
  paxMemoryPerByte * maxTotalPaxMetadataBytes;
