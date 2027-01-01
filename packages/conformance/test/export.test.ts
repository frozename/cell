import * as contract from "@cell/contract";
import { prepareArchive } from "@cell/sdk";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

import exportCorpus from "../corpus/export.json" with { type: "json" };

// Synthetic content behind the pinned digest-match scenario; never a real credential or dataset.
const digestMatchContent = "id,value\nsample,1\n";

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function headerText(header: Uint8Array, offset: number, length: number): string {
  return new TextDecoder().decode(header.subarray(offset, offset + length)).split("\0")[0] ?? "";
}

function headerSize(header: Uint8Array): number {
  const field = String.fromCharCode(...header.subarray(124, 136)).split(/[\0 ]/)[0] ?? "";
  return field === "" ? 0 : Number.parseInt(field, 8);
}

/** Walks the tar record by record and returns the bytes of the named regular-file member. */
function tarMember(tar: Uint8Array, name: string): Uint8Array | undefined {
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    const size = headerSize(header);
    const typeFlag = String.fromCharCode(header[156] ?? 0);
    // Zero blocks (preamble and trailer) and PAX records carry no member bytes to check.
    if (typeFlag === "0" && headerText(header, 0, 100) === name) {
      return tar.subarray(offset + 512, offset + 512 + size);
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return undefined;
}

// Kills: dropping an acceptance case from the corpus or inventing a case the contract lacks.
test("covers every result-export acceptance case", () => {
  const names = Object.keys(exportCorpus["export.scenario"]).sort();
  expect(names).toEqual([...contract.ExportScenarioNameSchema.options].sort());
});

// Kills: pinning a corpus refusal to a code outside the closed vocabulary or off the §10.4 map.
test("maps every corpus refusal case to a named code in the closed vocabulary", () => {
  const codes = new Set<string>(contract.DataPlaneErrorCodeSchema.options);
  const refusal = exportCorpus["export.refusal"];
  expect(Object.keys(refusal).sort()).toEqual(
    [...contract.ExportRefusalConditionSchema.options].sort(),
  );
  for (const [condition, fixture] of Object.entries(refusal)) {
    const { code } = fixture.positive;
    expect(codes.has(code)).toBe(true);
    const mapped: string =
      contract.EXPORT_REFUSAL_CODES[condition as contract.ExportRefusalCondition];
    expect(mapped).toBe(code);
    expect(contract.ExportRefusalSchema.safeParse(fixture.positive).success).toBe(true);
  }
  for (const [name, fixture] of Object.entries(exportCorpus["export.scenario"])) {
    const positive: Record<string, unknown> = fixture.positive;
    const scenarioRefusal = positive["refusal"];
    if (scenarioRefusal !== undefined) {
      expect(contract.ExportRefusalSchema.safeParse(scenarioRefusal).success).toBe(true);
    }
    expect(contract.ExportScenarioSchema.safeParse(positive).success).toBe(true);
    expect(name).toMatch(/^[a-z-]+$/);
  }
});

// Kills: pinning a scenario verb that §10.2 or §10.3 does not refuse at, or dropping the
// declaration, plan totals, selection or layout inputs that make the scenario reach its refusal.
test("pins each scenario to the verb and inputs §10 refuses at", () => {
  const expected: Record<string, { verb: string; input: string }> = {
    "undeclared-path": { verb: "export-read", input: "selected" },
    "size-cap": { verb: "export-plan", input: "plan" },
    "count-cap": { verb: "export-plan", input: "plan" },
    hardlink: { verb: "export-plan", input: "layout" },
    // §10.2 refuses a declared path that resolves through a symlink at export-plan, so
    // symlink-escape shares the hardlink pin: layout at export-plan, no plan, no selection.
    "symlink-escape": { verb: "export-plan", input: "layout" },
    "lease-expired": { verb: "export-plan", input: "declaration" },
    "digest-match": { verb: "export-read", input: "planned" },
    "verb-not-granted": { verb: "export-plan", input: "sandboxClass" },
  };
  for (const [name, fixture] of Object.entries(exportCorpus["export.scenario"])) {
    const positive: Record<string, unknown> = fixture.positive;
    const pin = expected[name];
    if (pin === undefined) throw new Error(`Unexpected scenario ${name}`);
    expect(positive["verb"]).toBe(pin.verb);
    expect(positive["declaration"]).toBeDefined();
    expect(positive[pin.input]).toBeDefined();
  }
  // The old pin of symlink-escape to export-read must not parse: §10.2 refuses the escaping
  // declared path while planning, before any selection exists.
  const symlinkEscape = exportCorpus["export.scenario"]["symlink-escape"].positive as {
    verb: string;
    layout: { path: string; type: string; link?: string }[];
  };
  expect(
    symlinkEscape.layout.some(({ type, link }) => type === "symlink" && link === "/outside"),
  ).toBe(true);
  expect(
    contract.ExportScenarioSchema.safeParse({ ...symlinkEscape, verb: "export-read" }).success,
  ).toBe(false);
  // The size cap and the count cap refuse different inputs, so they cannot collapse into one.
  const sizeCap = exportCorpus["export.scenario"]["size-cap"].positive;
  const countCap = exportCorpus["export.scenario"]["count-cap"].positive;
  expect(sizeCap.declaration.maxBytes).toBeLessThan(contract.EXPORT_MAX_BYTES);
  expect(sizeCap.plan.totalBytes).toBeGreaterThan(sizeCap.declaration.maxBytes);
  expect(countCap.declaration.maxFiles).toBeLessThan(contract.EXPORT_MAX_FILES);
  expect(countCap.plan.totalFiles).toBeGreaterThan(countCap.declaration.maxFiles);
  expect(countCap.plan.totalBytes).toBeLessThanOrEqual(contract.EXPORT_MAX_BYTES);
});

// Kills: letting the plan digest and the read body drift without updating the corpus pin, or
// letting the tar carry member bytes that do not hash to the planned digest.
test("pins the digest-match scenario to the archive bytes the writer produces", async () => {
  const { planned, read } = exportCorpus["export.scenario"]["digest-match"].positive;
  const data = new TextEncoder().encode(digestMatchContent);
  // The plan digest is the digest of the file bytes the read streams back.
  expect(planned.path).toBe(".cell-export/sample.csv");
  expect(planned.size).toBe(data.length);
  expect(sha256(data)).toBe(planned.sha256);
  const archive = prepareArchive([
    { path: planned.path, type: "file", mode: 0o644, mtime: 0, data },
  ]);
  const chunks: Uint8Array[] = [];
  for await (const chunk of archive.stream()) chunks.push(chunk);
  const tar = new Uint8Array(archive.bytes);
  let offset = 0;
  for (const chunk of chunks) {
    tar.set(chunk, offset);
    offset += chunk.length;
  }
  expect(offset).toBe(archive.bytes);
  expect(read.bytes).toBe(archive.bytes);
  expect(sha256(tar)).toBe(read.sha256);
  // Extract the member from the tar itself: it must hash to the planned file digest.
  const member = tarMember(tar, planned.path);
  expect(member).toBeDefined();
  expect(member?.length).toBe(planned.size);
  expect(sha256(member ?? new Uint8Array())).toBe(planned.sha256);
  expect(tarMember(tar, ".cell-export/missing.csv")).toBeUndefined();
});
