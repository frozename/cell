import * as contract from "@cell/contract";
import { expect, test } from "bun:test";

import { encodeToken, execClaims } from "./exec-token-fixture.js";

const digest = "a".repeat(64);
const other = "b".repeat(64);
const outputs = {
  paths: ["results/a.csv", "results/report.md"],
  maxBytes: 536870912,
  maxFiles: 1024,
};
const planFile = { path: "results/a.csv", sha256: digest, size: 12 };
const reportFile = { path: "results/report.md", sha256: other, size: 34 };
const plan = { files: [planFile, reportFile], totalBytes: 46, totalFiles: 2 };
const read = { bytes: 1024, sha256: other };

// Kills: raising a declared cap above the 512 MiB transfer cap or the 1024-file ceiling.
test("export declarations cap maxBytes and maxFiles at the contract defaults", () => {
  expect(contract.ExportOutputsSchema.safeParse(outputs).success).toBe(true);
  expect(contract.ExportOutputsSchema.safeParse({ ...outputs, maxBytes: 536870913 }).success).toBe(
    false,
  );
  expect(contract.ExportOutputsSchema.safeParse({ ...outputs, maxFiles: 1025 }).success).toBe(
    false,
  );
  expect(contract.ExportOutputsSchema.safeParse({ ...outputs, maxBytes: 0 }).success).toBe(false);
  expect(contract.EXPORT_MAX_BYTES).toBe(536870912);
  expect(contract.EXPORT_MAX_FILES).toBe(1024);
});

// Kills: accepting unsorted, duplicate or escaping declared paths.
test("export declarations require unique sorted workspace paths", () => {
  const cases = [
    ["results/report.md", "results/a.csv"],
    ["results/a.csv", "results/a.csv"],
    ["../outside"],
    ["results/../a.csv"],
    ["/absolute"],
  ];
  for (const paths of cases) {
    expect(contract.ExportOutputsSchema.safeParse({ ...outputs, paths }).success).toBe(false);
  }
});

// Kills: accepting a plan whose totals disagree with its files or whose paths are unordered.
test("export plan responses pin totals and UTF-8 byte order", () => {
  expect(contract.ExportPlanResponseSchema.safeParse(plan).success).toBe(true);
  expect(contract.ExportPlanResponseSchema.safeParse({ ...plan, totalBytes: 47 }).success).toBe(
    false,
  );
  expect(contract.ExportPlanResponseSchema.safeParse({ ...plan, totalFiles: 1 }).success).toBe(
    false,
  );
  const unsorted = {
    ...plan,
    files: [{ path: "results/z.csv", sha256: digest, size: 12 }, reportFile],
  };
  expect(contract.ExportPlanResponseSchema.safeParse(unsorted).success).toBe(false);
  const empty = { files: [], totalBytes: 0, totalFiles: 0 };
  expect(contract.ExportPlanResponseSchema.safeParse(empty).success).toBe(true);
});

// Kills: accepting an empty, unsorted or duplicate export-read selection.
test("export-read selections are non-empty, unique and sorted", () => {
  const request = (paths: unknown): unknown => ({
    verb: "export-read",
    execToken: "sample-token",
    args: { paths },
  });
  expect(contract.ExportReadRequestSchema.safeParse(request(outputs.paths)).success).toBe(true);
  expect(contract.ExportReadRequestSchema.safeParse(request([])).success).toBe(false);
  expect(
    contract.ExportReadRequestSchema.safeParse(request(["results/report.md", "results/a.csv"]))
      .success,
  ).toBe(false);
  expect(
    contract.ExportReadRequestSchema.safeParse(request(["results/a.csv", "results/a.csv"])).success,
  ).toBe(false);
});

// Kills: accepting an export-read body over the transfer cap or with a non-hex digest.
test("export-read responses cap the tar body at 512 MiB", () => {
  expect(contract.ExportReadResponseSchema.safeParse(read).success).toBe(true);
  expect(contract.ExportReadResponseSchema.safeParse({ ...read, bytes: 536870913 }).success).toBe(
    false,
  );
  expect(contract.ExportReadResponseSchema.safeParse({ ...read, sha256: "xyz" }).success).toBe(
    false,
  );
});

// Kills: attaching arguments to a verb that takes none, or the wrong verb to the envelope.
test("export-plan requests carry no arguments", () => {
  const base = { verb: "export-plan", execToken: "sample-token", args: {} };
  expect(contract.ExportPlanRequestSchema.safeParse(base).success).toBe(true);
  expect(
    contract.ExportPlanRequestSchema.safeParse({ ...base, args: { paths: outputs.paths } }).success,
  ).toBe(false);
  expect(contract.ExportPlanRequestSchema.safeParse({ ...base, verb: "export-read" }).success).toBe(
    false,
  );
});

// Kills: mapping a refusal condition to a code outside the closed §4.7 vocabulary.
test("every export refusal maps to a named code in the closed vocabulary", () => {
  const codes = new Set<string>(contract.DataPlaneErrorCodeSchema.options);
  for (const condition of contract.ExportRefusalConditionSchema.options) {
    const code = contract.EXPORT_REFUSAL_CODES[condition];
    expect(codes.has(code)).toBe(true);
    expect(contract.ExportRefusalSchema.safeParse({ condition, code }).success).toBe(true);
    const wrong = [...codes].find((value) => value !== code) ?? "";
    expect(contract.ExportRefusalSchema.safeParse({ condition, code: wrong }).success).toBe(false);
  }
  expect(contract.EXPORT_REFUSAL_CODES["over-cap"]).toBe("quota");
  expect(contract.EXPORT_REFUSAL_CODES["undeclared-path"]).toBe("reject");
  expect(contract.EXPORT_REFUSAL_CODES["symlink-escape"]).toBe("reject");
  expect(contract.EXPORT_REFUSAL_CODES["lease-expired"]).toBe("lease_invalid");
});

// Kills: pinning a scenario whose body disagrees with its §10.5 case name.
test("export scenarios pin each §10.5 acceptance case", () => {
  const scenario = (
    name: string,
    verb: string,
    refusal: { condition: string; code: string } | undefined,
  ): Record<string, unknown> => ({
    name,
    verb,
    ...(refusal === undefined ? {} : { refusal }),
    ...(name === "digest-match" ? { planned: planFile, read } : {}),
  });
  const cases = [
    ["undeclared-path", "export-read", "undeclared-path", "reject"],
    ["size-cap", "export-read", "over-cap", "quota"],
    ["count-cap", "export-read", "over-cap", "quota"],
    ["symlink-escape", "export-read", "symlink-escape", "reject"],
    ["lease-expired", "export-plan", "lease-expired", "lease_invalid"],
  ] as const;
  for (const [name, verb, condition, code] of cases) {
    expect(
      contract.ExportScenarioSchema.safeParse(scenario(name, verb, { condition, code })).success,
    ).toBe(true);
  }
  expect(
    contract.ExportScenarioSchema.safeParse(
      scenario("size-cap", "export-read", { condition: "busy", code: "unavailable" }),
    ).success,
  ).toBe(false);
  expect(
    contract.ExportScenarioSchema.safeParse(scenario("digest-match", "export-read", undefined))
      .success,
  ).toBe(true);
  const missingRead = scenario("digest-match", "export-read", undefined);
  expect(contract.ExportScenarioSchema.safeParse({ ...missingRead, read: undefined }).success).toBe(
    false,
  );
  expect(
    contract.ExportScenarioSchema.safeParse(scenario("lease-expired", "export-read", undefined))
      .success,
  ).toBe(false);
});

// Kills: granting an export verb to any kind's default workspace verbs, letting a signed v1
// exec claim carry a draft verb, or widening the v1 verb enum before #168 and the review land.
test("no kind grants the export verbs by default", () => {
  const exportVerbs = contract.ExportVerbSchema.options;
  expect(exportVerbs).toEqual(["export-plan", "export-read"]);
  for (const verb of exportVerbs) {
    expect(contract.DataPlaneVerbSchema.options).not.toContain(verb);
    for (const kind of contract.SandboxKindSchema.options) {
      // The verbs are not v1 DataPlaneVerb members; the cast only proves no kind admits them.
      const granted = contract.hasKindVerbs({
        kind,
        verbs: [verb as unknown as contract.DataPlaneVerb],
      });
      expect(granted).toBe(false);
    }
    const claims = { ...execClaims, verbs: [verb] as unknown as typeof execClaims.verbs };
    expect(contract.SandboxExecClaimsV1Schema.safeParse(claims).success).toBe(false);
    expect(() => encodeToken(JSON.stringify(claims))).not.toThrow();
  }
});
