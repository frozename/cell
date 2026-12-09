import { checkSchemaRoundTrips, type SchemaCandidate, validateSchemaWire } from "@cell/conformance";
import * as contract from "@cell/contract";
import { decodeWireJson } from "@cell/sdk";
import { expect, test } from "bun:test";

type Relaxation = (value: Record<string, unknown>) => Record<string, unknown>;

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new TypeError("Expected an object");
  return { ...value };
}

function relaxClasses(relax: Relaxation): SchemaCandidate {
  return {
    roundTrip: (kind, text): string => {
      if (kind === "sandbox.class" || kind === "offer.response") {
        const value = record(decodeWireJson(text));
        const relaxed =
          kind === "offer.response" && Array.isArray(value["classes"])
            ? { ...value, classes: value["classes"].map((entry: unknown) => relax(record(entry))) }
            : relax(value);
        validateSchemaWire(kind, JSON.stringify(relaxed));
        return text;
      }
      return validateSchemaWire(kind, text);
    },
  };
}

const classMutations: readonly [string, Relaxation, string][] = [
  [
    "check with idleTtlS",
    (value): Record<string, unknown> => {
      const idle = value["idleTtlS"];
      if (
        value["kind"] === "check" &&
        typeof idle === "number" &&
        idle > 0 &&
        Number.isSafeInteger(idle)
      ) {
        const { idleTtlS: _idleTtlS, ...withoutIdle } = value;
        return withoutIdle;
      }
      return value;
    },
    "ttl/check/unexpected-idle",
  ],
  [
    "scratch with idleTtlS above maxTtlS",
    (value): Record<string, unknown> => {
      const idle = value["idleTtlS"];
      const max = value["maxTtlS"];
      return value["kind"] === "scratch" &&
        typeof idle === "number" &&
        typeof max === "number" &&
        Number.isSafeInteger(idle) &&
        idle <= 1800 &&
        idle > max
        ? { ...value, idleTtlS: max }
        : value;
    },
    "ttl/scratch/idle-over-total",
  ],
  [
    "check with maxTtlS above 900",
    (value): Record<string, unknown> => {
      const max = value["maxTtlS"];
      return value["kind"] === "check" &&
        typeof max === "number" &&
        Number.isSafeInteger(max) &&
        max > 900
        ? { ...value, maxTtlS: 900 }
        : value;
    },
    "ttl/check/over-total-limit",
  ],
];

// Kills: omitting an independent TTL violation for a class descriptor or its enclosing offer.
test.each(classMutations)("detects accepting %s", (_mutation, relax, name) => {
  const violations = checkSchemaRoundTrips(relaxClasses(relax));
  expect(violations).toEqual(
    ["sandbox.class", "offer.response"].map((kind) => ({
      check: `schema.${kind}.negative`,
      detail: `${name}: accepted invalid wire text`,
    })),
  );
});

// Kills: treating every parent component in a symlink target as an escape.
test("detects rejection of confined parent traversal", () => {
  const violations = checkSchemaRoundTrips({
    roundTrip: (kind, text) => {
      const result = validateSchemaWire(kind, text);
      if (/"link":"[^"]*\.\./.test(result)) throw new TypeError("Parent traversal rejected");
      return result;
    },
  });
  expect(violations.map(({ check }) => check).sort()).toEqual(
    [
      "schema.data-plane.request.positive",
      "schema.manifest.entry.positive",
      "schema.sync-plan.request.positive",
    ].toSorted(),
  );
});

// Kills: validating each symlink on its own without checking the manifest link graph for cycles.
test("detects acceptance of self and two-entry link cycles", () => {
  const violations = checkSchemaRoundTrips({
    roundTrip: (kind, text) => {
      if (kind !== "sync-plan.request" && kind !== "data-plane.request")
        return validateSchemaWire(kind, text);
      const value = record(decodeWireJson(text));
      if (value["verb"] !== "sync-plan") return validateSchemaWire(kind, text);
      const args = record(value["args"]);
      const manifest = args["manifest"];
      if (!Array.isArray(manifest)) throw new TypeError("Expected a manifest");
      const entries = manifest.map((entry: unknown) => contract.ManifestEntrySchema.parse(entry));
      const independent = entries.map((entry) =>
        entry.type === "symlink" ? { ...entry, link: "target" } : entry,
      );
      validateSchemaWire(
        kind,
        JSON.stringify({ ...value, args: { ...args, manifest: independent } }),
      );
      return text;
    },
  });
  expect(violations).toEqual(
    ["cycle-self", "cycle-pair"].flatMap((name) =>
      ["sync-plan.request", "data-plane.request"].map((kind) => ({
        check: `schema.${kind}.negative`,
        detail: `${kind === "data-plane.request" ? "sync-plan.request/" : ""}workspace-link/${name}: accepted invalid wire text`,
      })),
    ),
  );
});

// Kills: checking managed path restrictions in need but not in remove.
test("detects acceptance of managed entries in remove", () => {
  const violations = checkSchemaRoundTrips({
    roundTrip: (kind, text) => {
      if (kind !== "sync-plan.response") return validateSchemaWire(kind, text);
      const value = record(decodeWireJson(text));
      const remove = value["remove"];
      if (!Array.isArray(remove) || !remove.every((path: unknown) => typeof path === "string"))
        return validateSchemaWire(kind, text);
      validateSchemaWire(kind, JSON.stringify({ ...value, remove: [] }));
      return text;
    },
  });
  for (const item of ["top/.git", "nested/node_modules"]) {
    expect(violations).toContainEqual({
      check: "schema.sync-plan.response.negative",
      detail: `remove-path/${item}: accepted invalid wire text`,
    });
  }
});

// Kills: rejecting cleanup of stale denied files, including a path that needs a replacement entry.
test("detects omitting stale denied removals and delete-before-replace paths from plans", () => {
  const violations = checkSchemaRoundTrips({
    roundTrip: (kind, text) => {
      const result = validateSchemaWire(kind, text);
      if (kind !== "sync-plan.response") return result;
      const plan = contract.SyncPlanResponseSchema.parse(decodeWireJson(result));
      const remove = plan.remove.filter((path) => !path.includes(".env") && !path.endsWith(".pem"));
      return JSON.stringify({ ...plan, remove });
    },
  });
  for (const name of [
    "remove-path/top/.env.local",
    "remove-path/top/sample.pem",
    "stale-denied-replacement",
  ]) {
    expect(violations).toContainEqual({
      check: "schema.sync-plan.response.positive",
      detail: `${name}: TypeError: Changed value`,
    });
  }
});

const removeMutations: readonly [string, (paths: string[]) => string[], string, string][] = [
  ["sorting before validation", (paths): string[] => paths.toSorted(), "negative", "unsorted"],
  [
    "deduplicating before validation",
    (paths): string[] => [...new Set(paths)],
    "negative",
    "duplicate",
  ],
  [
    "rejecting multiple entries",
    (paths): string[] => {
      if (paths.length > 1) throw new TypeError("Multiple remove paths rejected");
      return paths;
    },
    "positive",
    "sorted",
  ],
];

// Kills: omitting the unsorted, duplicate, or valid multi-entry remove case.
test.each(removeMutations)("detects remove adapters %s", (_mutation, normalize, verdict, name) => {
  const violations = checkSchemaRoundTrips({
    roundTrip: (kind, text) => {
      if (kind !== "sync-plan.response") return validateSchemaWire(kind, text);
      const value = record(decodeWireJson(text));
      const remove = value["remove"];
      if (!Array.isArray(remove) || !remove.every((path: unknown) => typeof path === "string"))
        return validateSchemaWire(kind, text);
      validateSchemaWire(kind, JSON.stringify({ ...value, remove: normalize(remove) }));
      return text;
    },
  });
  const detail =
    verdict === "negative"
      ? "accepted invalid wire text"
      : "TypeError: Multiple remove paths rejected";
  const expected = [
    { check: `schema.sync-plan.response.${verdict}`, detail: `remove-order/${name}: ${detail}` },
  ];
  if (verdict === "positive")
    expected.unshift({
      check: "schema.sync-plan.response.positive",
      detail: `stale-denied-replacement: ${detail}`,
    });
  expect(violations).toEqual(expected);
});
