import { decodeWireJson } from "@cell/sdk";

import type { SchemaKind } from "./schema-reference.js";
import type { ConformanceViolation } from "./types.js";

import { schemaCorpus } from "./schema-corpus.js";

export type { SchemaKind } from "./schema-reference.js";
export { validateSchemaWire } from "./schema-reference.js";

export interface SchemaCandidate {
  roundTrip(kind: SchemaKind, text: string): string;
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, canonical(item)]),
  );
}

function checkPositive(
  candidate: SchemaCandidate,
  kind: SchemaKind,
  text: string,
): ConformanceViolation[] {
  try {
    const result = decodeWireJson(candidate.roundTrip(kind, text));
    if (JSON.stringify(canonical(result)) !== JSON.stringify(canonical(decodeWireJson(text))))
      throw new TypeError("Changed value");
    return [];
  } catch (error: unknown) {
    return [{ check: `schema.${kind}.positive`, detail: String(error) }];
  }
}

export function checkSchemaRoundTrips(candidate: SchemaCandidate): readonly ConformanceViolation[] {
  const violations: ConformanceViolation[] = [];
  for (const { kind, name, text, valid } of schemaCorpus()) {
    if (valid) {
      violations.push(
        ...checkPositive(candidate, kind, text).map((violation) => ({
          ...violation,
          detail: `${name}: ${violation.detail}`,
        })),
      );
      continue;
    }
    try {
      candidate.roundTrip(kind, text);
      violations.push({
        check: `schema.${kind}.negative`,
        detail: `${name}: accepted invalid wire text`,
      });
    } catch {
      // Rejection is the required result.
    }
  }
  return violations;
}
