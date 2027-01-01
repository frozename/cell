import * as contract from "@cell/contract";
import { expect, test } from "bun:test";

import { execClaims, execToken } from "./exec-token-fixture.js";

const digest = "a".repeat(64);
const other = "b".repeat(64);
const outputs = {
  paths: [".cell-export/a.csv", ".cell-export/report.md"],
  maxBytes: 536870912,
  maxFiles: 1024,
};
const planFile = { path: ".cell-export/a.csv", sha256: digest, size: 12 };
const reportFile = { path: ".cell-export/report.md", sha256: other, size: 34 };
const plan = { files: [planFile, reportFile], totalBytes: 46, totalFiles: 2 };
const read = { bytes: 1024, sha256: other };

function manyPaths(count: number): string[] {
  return Array.from(
    { length: count },
    (_unused, index) => `.cell-export/f${String(index).padStart(5, "0")}.csv`,
  );
}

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

// Kills: making the documented defaults required, or shifting a default away from §10.1.
test("export declarations default the caps and may only lower them", () => {
  const parsed = contract.ExportOutputsSchema.parse({ paths: outputs.paths });
  expect(parsed.maxBytes).toBe(536870912);
  expect(parsed.maxFiles).toBe(1024);
  expect(parsed).toEqual({ ...outputs });
  const lowered = contract.ExportOutputsSchema.parse({
    paths: outputs.paths,
    maxBytes: 1048576,
    maxFiles: 8,
  });
  expect(lowered.maxBytes).toBe(1048576);
  expect(lowered.maxFiles).toBe(8);
});

// Kills: accepting unsorted, duplicate or escaping declared paths.
test("export declarations require unique sorted workspace paths", () => {
  const cases = [
    [".cell-export/report.md", ".cell-export/a.csv"],
    [".cell-export/a.csv", ".cell-export/a.csv"],
    ["../outside"],
    [".cell-export/../a.csv"],
    ["/absolute"],
    [],
  ];
  for (const paths of cases) {
    expect(contract.ExportOutputsSchema.safeParse({ ...outputs, paths }).success).toBe(false);
  }
  expect(
    contract.ExportOutputsSchema.safeParse({ ...outputs, paths: manyPaths(1024) }).success,
  ).toBe(true);
  expect(
    contract.ExportOutputsSchema.safeParse({ ...outputs, paths: manyPaths(1025) }).success,
  ).toBe(false);
});

// Kills: accepting declared, planned or selected paths that the fs rules already deny.
test("export paths reuse the denied-filename and managed-path rules", () => {
  const denied = [
    ".cell-export/.env",
    ".cell-export/.git/config",
    ".cell-export/node_modules/pkg/index.js",
    ".cell-export/id_rsa",
  ];
  for (const path of denied) {
    expect(contract.ExportOutputsSchema.safeParse({ ...outputs, paths: [path] }).success).toBe(
      false,
    );
    expect(contract.ExportPlanFileSchema.safeParse({ path, sha256: digest, size: 1 }).success).toBe(
      false,
    );
    expect(
      contract.ExportReadRequestSchema.safeParse({
        verb: "export-read",
        execToken,
        args: { paths: [path] },
      }).success,
    ).toBe(false);
  }
  // Paths outside the pinned export directory are not export paths either.
  for (const path of ["src/main.ts", "results/a.csv", ".cell-export"]) {
    expect(contract.ExportOutputsSchema.safeParse({ ...outputs, paths: [path] }).success).toBe(
      false,
    );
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
    files: [{ path: ".cell-export/z.csv", sha256: digest, size: 12 }, reportFile],
  };
  expect(contract.ExportPlanResponseSchema.safeParse(unsorted).success).toBe(false);
  const empty = { files: [], totalBytes: 0, totalFiles: 0 };
  expect(contract.ExportPlanResponseSchema.safeParse(empty).success).toBe(true);
});

// Kills: letting a plan file or total exceed the byte cap, or a plan list more than maxFiles files.
test("export plan files and totals stay within the contract caps", () => {
  expect(contract.ExportPlanFileSchema.safeParse({ ...planFile, size: 536870913 }).success).toBe(
    false,
  );
  expect(
    contract.ExportPlanResponseSchema.safeParse({ ...plan, totalBytes: 536870913 }).success,
  ).toBe(false);
  const paths = manyPaths(1025);
  const files = paths.map((path) => ({ path, sha256: digest, size: 1 }));
  expect(
    contract.ExportPlanResponseSchema.safeParse({
      files,
      totalBytes: 1025,
      totalFiles: 1025,
    }).success,
  ).toBe(false);
});

// Kills: accepting an empty, unsorted or duplicate export-read selection.
test("export-read selections are non-empty, unique and sorted", () => {
  const request = (paths: unknown): unknown => ({
    verb: "export-read",
    execToken,
    args: { paths },
  });
  expect(contract.ExportReadRequestSchema.safeParse(request(outputs.paths)).success).toBe(true);
  expect(contract.ExportReadRequestSchema.safeParse(request([])).success).toBe(false);
  expect(
    contract.ExportReadRequestSchema.safeParse(
      request([".cell-export/report.md", ".cell-export/a.csv"]),
    ).success,
  ).toBe(false);
  expect(
    contract.ExportReadRequestSchema.safeParse(
      request([".cell-export/a.csv", ".cell-export/a.csv"]),
    ).success,
  ).toBe(false);
  expect(contract.ExportReadRequestSchema.safeParse(request(manyPaths(1025))).success).toBe(false);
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
  const base = { verb: "export-plan", execToken, args: {} };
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
  expect(contract.EXPORT_REFUSAL_CODES.hardlink).toBe("reject");
  expect(contract.EXPORT_REFUSAL_CODES["lease-expired"]).toBe("lease_invalid");
});

// Kills: pinning a scenario whose body disagrees with its §10.5 case name, its refusal verb,
// or the inputs that make §10.2 and §10.3 refuse it.
test("export scenarios pin each §10.5 acceptance case", () => {
  const declaration = { paths: outputs.paths };
  const layout = [
    { path: ".cell-export/a.csv", type: "file" },
    { path: ".cell-export/alias.csv", type: "symlink", link: "../outside" },
  ];
  const cases = [
    {
      name: "undeclared-path",
      verb: "export-read",
      refusal: { condition: "undeclared-path", code: "reject" },
      declaration,
      selected: [".cell-export/a.csv", ".cell-export/notes.txt"],
    },
    {
      name: "size-cap",
      verb: "export-plan",
      refusal: { condition: "over-cap", code: "quota" },
      declaration: { ...declaration, maxBytes: 32 },
      plan,
    },
    {
      name: "count-cap",
      verb: "export-plan",
      refusal: { condition: "over-cap", code: "quota" },
      declaration: { ...declaration, maxFiles: 1 },
      plan,
    },
    {
      name: "hardlink",
      verb: "export-plan",
      refusal: { condition: "hardlink", code: "reject" },
      declaration,
      layout: [
        { path: ".cell-export/a.csv", type: "file" },
        { path: ".cell-export/linked.csv", type: "hardlink" },
      ],
    },
    {
      name: "symlink-escape",
      verb: "export-plan",
      refusal: { condition: "symlink-escape", code: "reject" },
      declaration,
      layout,
    },
    {
      name: "lease-expired",
      verb: "export-plan",
      refusal: { condition: "lease-expired", code: "lease_invalid" },
      declaration,
    },
    { name: "digest-match", verb: "export-read", planned: planFile, read },
  ];
  for (const scenario of cases) {
    expect(contract.ExportScenarioSchema.safeParse(scenario).success).toBe(true);
  }
  const rejection = (edits: Record<string, unknown>): Record<string, unknown> => {
    const base = cases[1] as Record<string, unknown>;
    return { ...base, ...edits };
  };
  // The caps are refused where §10.2 refuses them, at export-plan, never at export-read.
  expect(
    contract.ExportScenarioSchema.safeParse(rejection({ name: "size-cap", verb: "export-read" }))
      .success,
  ).toBe(false);
  expect(
    contract.ExportScenarioSchema.safeParse(
      rejection({ refusal: { condition: "busy", code: "unavailable" } }),
    ).success,
  ).toBe(false);
  // The inputs, not the name, decide which cap fires: a plan under the byte cap is not size-cap.
  const underCap = {
    files: [
      { path: ".cell-export/a.csv", sha256: digest, size: 12 },
      { path: ".cell-export/report.md", sha256: other, size: 10 },
    ],
    totalBytes: 22,
    totalFiles: 2,
  };
  expect(contract.ExportScenarioSchema.safeParse(rejection({ plan: underCap })).success).toBe(
    false,
  );
  // A layout without the hostile entry does not pin the case it names.
  expect(
    contract.ExportScenarioSchema.safeParse(
      rejection({
        name: "hardlink",
        layout: [{ path: ".cell-export/a.csv", type: "file" }],
      }),
    ).success,
  ).toBe(false);
  const symlinkCase = {
    name: "symlink-escape",
    verb: "export-plan",
    refusal: { condition: "symlink-escape", code: "reject" },
    declaration,
    layout: [
      { path: ".cell-export/a.csv", type: "file" },
      { path: ".cell-export/alias.csv", type: "symlink", link: "a.csv" },
    ],
  };
  expect(contract.ExportScenarioSchema.safeParse(symlinkCase).success).toBe(false);
  // §10.2 refuses a declared path that resolves through a symlink at export-plan, like a hard
  // link. The old pin of symlink-escape to export-read with no plan must not parse.
  expect(
    contract.ExportScenarioSchema.safeParse({
      ...symlinkCase,
      verb: "export-read",
      layout: [
        { path: ".cell-export/a.csv", type: "file" },
        { path: ".cell-export/alias.csv", type: "symlink", link: "../outside" },
      ],
    }).success,
  ).toBe(false);
  // A selection confined to the declaration is not the undeclared-path case.
  expect(
    contract.ExportScenarioSchema.safeParse(
      rejection({
        name: "undeclared-path",
        verb: "export-read",
        refusal: { condition: "undeclared-path", code: "reject" },
        selected: outputs.paths,
      }),
    ).success,
  ).toBe(false);
  // digest-match needs both pins; a refusal scenario may not carry them.
  expect(
    contract.ExportScenarioSchema.safeParse({ name: "digest-match", verb: "export-read" }).success,
  ).toBe(false);
  expect(
    contract.ExportScenarioSchema.safeParse({
      name: "digest-match",
      verb: "export-read",
      planned: planFile,
      read,
    }).success,
  ).toBe(true);
  expect(
    contract.ExportScenarioSchema.safeParse({ ...planFile, name: "digest-match" }).success,
  ).toBe(false);
});

const checkClass = {
  id: "check-m",
  kind: "check",
  flavours: ["linux-container", "darwin-native"],
  limits: { memGiB: 0.5, cpuPct: 200, pids: 64, timeoutS: 60, outputMaxBytes: 256 },
  maxTtlS: 900,
  network: { runtime: "none", prepare: "none" },
};
const buildClass = { ...checkClass, id: "build-m", kind: "build", maxTtlS: 1800 };

// Kills: listing the export verbs outside the v1 verb enum, marking a kind other than check
// eligible, or adding them to check's workspace verbs, which would let hasKindVerbs grant them
// as ordinary workspace verbs and a claim carry one without the other.
test("check is the only kind eligible for the export verbs, and only through their own list", () => {
  const exportVerbs = contract.ExportVerbSchema.options;
  expect(exportVerbs).toEqual(["export-plan", "export-read"]);
  for (const verb of exportVerbs) {
    expect(contract.DataPlaneVerbSchema.safeParse(verb).success).toBe(true);
    const claims = { ...execClaims, verbs: [...execClaims.verbs, verb] };
    expect(contract.SandboxExecClaimsV1Schema.safeParse(claims).success).toBe(false);
  }
  for (const kind of contract.SandboxKindSchema.options) {
    expect(contract.hasKindExportEligibility(kind)).toBe(kind === "check");
    for (const verb of exportVerbs) {
      expect(contract.hasKindVerbs({ kind, verbs: [verb] })).toBe(false);
    }
  }
});

// Kills: defaulting SandboxClass.export to true, writing a default false into parsed classes
// (which would put the key on every offer), or admitting export: true for a kind other than check.
test("no class grants export by default, and only a check class may set it", () => {
  const parsed = contract.SandboxClassSchema.parse(checkClass);
  expect(parsed.export).toBeUndefined();
  expect(Object.keys(parsed)).not.toContain("export");
  expect(contract.SandboxClassSchema.safeParse({ ...checkClass, export: false }).success).toBe(
    true,
  );
  expect(contract.SandboxClassSchema.safeParse({ ...checkClass, export: true }).success).toBe(true);
  expect(contract.SandboxClassSchema.safeParse({ ...checkClass, export: "true" }).success).toBe(
    false,
  );
  expect(contract.SandboxClassSchema.safeParse({ ...buildClass, export: false }).success).toBe(
    true,
  );
  expect(contract.SandboxClassSchema.safeParse({ ...buildClass, export: true }).success).toBe(
    false,
  );
});

// Kills: pinning verb-not-granted to a class that carries the grant or to an ineligible kind,
// dropping the class the node re-checks, or letting another scenario carry a class.
test("the verb-not-granted scenario carries a check class without the export grant", () => {
  const scenario = {
    name: "verb-not-granted",
    verb: "export-plan",
    refusal: { condition: "verb-not-granted", code: "reject" },
    declaration: { paths: outputs.paths },
    sandboxClass: checkClass,
  };
  const parse = (value: Record<string, unknown>): boolean =>
    contract.ExportScenarioSchema.safeParse(value).success;
  expect(parse(scenario)).toBe(true);
  expect(parse({ ...scenario, sandboxClass: { ...checkClass, export: false } })).toBe(true);
  expect(parse({ ...scenario, sandboxClass: { ...checkClass, export: true } })).toBe(false);
  expect(parse({ ...scenario, sandboxClass: buildClass })).toBe(false);
  expect(parse({ ...scenario, sandboxClass: undefined })).toBe(false);
  expect(parse({ ...scenario, refusal: { condition: "verb-not-granted", code: "quota" } })).toBe(
    false,
  );
  expect(
    parse({
      name: "lease-expired",
      verb: "export-plan",
      refusal: { condition: "lease-expired", code: "lease_invalid" },
      declaration: { paths: outputs.paths },
      sandboxClass: checkClass,
    }),
  ).toBe(false);
});

// Kills: dropping the plan, selection or layout clause of the verb-not-granted case, which would
// let the scenario claim inputs a node never reaches once the grant re-check refuses export-plan.
test("the verb-not-granted scenario carries no plan, selection or layout", () => {
  const scenario = {
    name: "verb-not-granted",
    verb: "export-plan",
    refusal: { condition: "verb-not-granted", code: "reject" },
    declaration: { paths: outputs.paths },
    sandboxClass: checkClass,
  };
  const parse = (value: Record<string, unknown>): boolean =>
    contract.ExportScenarioSchema.safeParse(value).success;
  expect({
    bare: parse(scenario),
    plan: parse({ ...scenario, plan }),
    selected: parse({ ...scenario, selected: [planFile.path] }),
    layout: parse({ ...scenario, layout: [{ path: planFile.path, type: "file" }] }),
  }).toEqual({ bare: true, plan: false, selected: false, layout: false });
});
