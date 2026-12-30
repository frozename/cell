#!/usr/bin/env bun
// Regenerate packages/contract/fixtures/mcp/tools.json and its sha256 pin from the contract's zod
// schemas. test/mcp-tools.test.ts in the contract package fails until both are committed.
import { mcpToolsJson, mcpToolsPinLine } from "@cell/contract";
import { join } from "node:path";

const FIXTURE_DIR = join(import.meta.dir, "..", "packages", "contract", "fixtures", "mcp");

const text = mcpToolsJson();
await Bun.write(join(FIXTURE_DIR, "tools.json"), text);
await Bun.write(join(FIXTURE_DIR, "tools.json.sha256"), await mcpToolsPinLine(text));
