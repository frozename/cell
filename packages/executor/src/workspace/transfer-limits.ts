const maxTransferBytes = 512 * 1024 * 1024;

export const maxArchiveWireBytes = maxTransferBytes;
/** Cumulative expanded payload, excluding tar framing and PAX metadata. */
export const maxEntryPayloadBytes = maxTransferBytes;
export const maxPaxMetadataBytes = 1024 * 1024;

// Node quota for the buffered reader. Even empty members retain an entry and a path.
export const maxArchiveEntries = 100_000;
