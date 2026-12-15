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

// Kills: letting the plan digest and the read body drift without updating the corpus pin.
test("pins the digest-match scenario to the archive bytes the writer produces", async () => {
  const { planned, read } = exportCorpus["export.scenario"]["digest-match"].positive;
  const data = new TextEncoder().encode(digestMatchContent);
  // The plan digest is the digest of the file bytes the read streams back.
  expect(planned.path).toBe("results/sample.csv");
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
});
