import * as contract from "@cell/contract";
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

async function collect(source: AsyncIterable<Uint8Array>, bytes: number): Promise<Uint8Array> {
  const tar = new Uint8Array(bytes);
  let offset = 0;
  for await (const chunk of source) {
    tar.set(chunk, offset);
    offset += chunk.length;
  }
  expect(offset).toBe(bytes);
  return tar;
}

function headerSize(header: Uint8Array): number {
  const field = String.fromCharCode(...header.subarray(124, 136)).split(/[\0 ]/)[0] ?? "";
  return field === "" ? 0 : Number.parseInt(field, 8);
}

/**
 * Walks the tar record by record and returns its members in order, taking a long name from the
 * preceding PAX path record.
 */
function tarMembers(tar: Uint8Array): { type: string; path: string; data: Uint8Array }[] {
  const members: { type: string; path: string; data: Uint8Array }[] = [];
  let paxPath: string | undefined;
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    const size = headerSize(header);
    const type = String.fromCharCode(header[156] ?? 0);
    const data = tar.subarray(offset + 512, offset + 512 + size);
    if (type === "x") {
      paxPath = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(new TextDecoder().decode(data))?.[1];
    } else if (header.some((byte) => byte !== 0)) {
      const prefix = headerText(header, 345, 155);
      const name = headerText(header, 0, 100);
      members.push({ type, path: paxPath ?? (prefix === "" ? name : `${prefix}/${name}`), data });
      paxPath = undefined;
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return members;
}

function tarMember(tar: Uint8Array, name: string): Uint8Array | undefined {
  return tarMembers(tar).find(({ type, path }) => type === "0" && path === name)?.data;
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
  const archive = contract.prepareExportArchive([{ path: planned.path, data }]);
  const tar = await collect(archive.stream(), archive.bytes);
  expect(read.bytes).toBe(archive.bytes);
  expect(contract.exportArchiveBytes([planned])).toBe(read.bytes);
  expect(sha256(tar)).toBe(read.sha256);
  // Extract the member from the tar itself: it must hash to the planned file digest.
  const member = tarMember(tar, planned.path);
  expect(member).toBeDefined();
  expect(member?.length).toBe(planned.size);
  expect(sha256(member ?? new Uint8Array())).toBe(planned.sha256);
  expect(tarMember(tar, ".cell-export/missing.csv")).toBeUndefined();
});

// Kills: any change to the export writer's bytes, members, order or size function that the
// corpus pin does not record, or a vector pinned against a test copy instead of the writer.
test("pins the export archive vectors to the production export writer", async () => {
  const vectors = exportCorpus["export.archive"];
  expect(Object.keys(vectors)).toEqual(["empty", "single", "members", "long-path"]);
  for (const vector of Object.values(vectors)) {
    const files = vector.files.map((file: { path: string; text: string; repeat?: number }) => ({
      path: file.path,
      data: new TextEncoder().encode(file.text.repeat(file.repeat ?? 1)),
    }));
    const archive = contract.prepareExportArchive(files);
    expect(archive.bytes).toBe(vector.bytes);
    expect(
      contract.exportArchiveBytes(files.map(({ path, data }) => ({ path, size: data.length }))),
    ).toBe(vector.bytes);
    const tar = await collect(archive.stream(), archive.bytes);
    expect(sha256(tar)).toBe(vector.sha256);
    // Regular files only, in selection order, each member byte-equal to its input.
    expect(tarMembers(tar)).toEqual(files.map(({ path, data }) => ({ type: "0", path, data })));
  }
  expect(exportCorpus["export.archive"].single.sha256).toBe(
    exportCorpus["export.scenario"]["digest-match"].positive.read.sha256,
  );
});
