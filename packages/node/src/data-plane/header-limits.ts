import {
  EXPORT_MAX_FILES,
  MAX_ARGV_ENTRIES,
  MAX_ENV_ENTRIES,
  MAX_MANIFEST_ENTRIES,
} from "@cell/contract";

/** The longest line of any request, and the longest reply line. */
export const maxLineBytes = 16 * 1024 * 1024;
/** Headers up to this size are not counted and wait for no other request. */
export const shortHeaderBytes = 64 * 1024;

// Far above what a verb without an array or map argument can use, so ordinary malformed arguments
// still fail at the argument stage.
const baseValues = 1024;
// A manifest entry is one object with six members, whatever its type.
const manifestEntryValues = 7;
const commandValues = MAX_ARGV_ENTRIES + MAX_ENV_ENTRIES;

/** What a header for one command may hold. */
export type HeaderLimits = { readonly bytes: number; readonly values: number };

// The longest header of these verbs is the token's 4096 characters and a few short fields.
const shortHeader: HeaderLimits = { bytes: shortHeaderBytes, values: baseValues };
const commandHeader: HeaderLimits = { bytes: maxLineBytes, values: baseValues + commandValues };
const longHeaders: ReadonlyMap<string, HeaderLimits> = new Map([
  [
    "sync-plan",
    { bytes: maxLineBytes, values: baseValues + MAX_MANIFEST_ENTRIES * manifestEntryValues },
  ],
  ["exec", commandHeader],
  ["run", commandHeader],
  ["attach", commandHeader],
  // A write carries its data in the header.
  ["fs", { bytes: maxLineBytes, values: baseValues }],
  // Sandbox contract v1 §4: a selection may list every exportable file.
  ["export-read", { bytes: maxLineBytes, values: baseValues + EXPORT_MAX_FILES }],
]);

/** Every valid request for the command, as a client writes it, is within these limits. */
export function headerLimits(command: string): HeaderLimits {
  return longHeaders.get(command) ?? shortHeader;
}
