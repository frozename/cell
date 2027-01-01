import exitTable from "../fixtures/sandbox-v1/exit-table.json" with { type: "json" };

/** The sandbox contract version this package implements. Changing the contract requires a bump. */
export const CONTRACT_VERSION = "v1";

export type ContractVersion = typeof CONTRACT_VERSION;

/** Isolation flavours a node can offer. Each one maps to exactly one backend directory. */
export const FLAVOURS = ["linux-container", "darwin-native", "linux-guest", "darwin-vm"] as const;

export type Flavour = (typeof FLAVOURS)[number];

export function isContractVersion(value: string): value is ContractVersion {
  return value === CONTRACT_VERSION;
}

export function isFlavour(value: string): value is Flavour {
  return FLAVOURS.some((flavour) => flavour === value);
}

export {
  type ArchiveEntryInput,
  type ArchiveWriterLimits,
  exportArchiveBytes,
  type ExportArchiveFile,
  type ExportArchiveMember,
  prepareArchive,
  prepareExportArchive,
} from "./archive/pax-writer.js";
export * from "./markers.js";
export {
  isMcpToolName,
  MCP_TOOL_NAMES,
  type McpToolInputs,
  type McpToolName,
  mcpToolsJson,
  mcpToolsPinLine,
  parseMcpToolInput,
} from "./mcp-tools.js";
export * from "./output-lines.js";
export * from "./rc-trailer.js";
export * from "./schemas/index.js";
export { MAX_TRANSFER_BYTES } from "./transfer.js";

export const EXIT_TABLE = Object.freeze(
  exitTable.rows.map((row) =>
    Object.freeze({
      ...row,
      argv: Object.freeze([...row.argv]),
      penumbra_verdict: Object.freeze({ ...row.penumbra_verdict }),
    }),
  ),
);
