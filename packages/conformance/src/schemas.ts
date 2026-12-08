import {
  AcquireRequestSchema,
  AcquireResponseSchema,
  HelloRequestSchema,
  HelloResponseSchema,
  OfferRequestSchema,
  SandboxOfferSchema,
} from "@cell/contract";

import type { ConformanceViolation } from "./types.js";

export interface SchemaCandidate {
  roundTrip(
    kind:
      | "hello.request"
      | "hello.response"
      | "offer.request"
      | "offer.response"
      | "acquire.request"
      | "acquire.response",
    value: unknown,
  ): unknown;
}
export interface SchemaExamples {
  readonly helloRequest: unknown;
  readonly helloResponse: unknown;
  readonly offerRequest: unknown;
  readonly offerResponse: unknown;
  readonly acquireRequest: unknown;
  readonly acquireResponse: unknown;
}
/** Check candidate encoders and decoders against the contract's strict schemas. */
export function checkSchemaRoundTrips(
  candidate: SchemaCandidate,
  examples: SchemaExamples,
): readonly ConformanceViolation[] {
  const cases = [
    ["hello.request", HelloRequestSchema, examples.helloRequest],
    ["hello.response", HelloResponseSchema, examples.helloResponse],
    ["offer.request", OfferRequestSchema, examples.offerRequest],
    ["offer.response", SandboxOfferSchema, examples.offerResponse],
    ["acquire.request", AcquireRequestSchema, examples.acquireRequest],
    ["acquire.response", AcquireResponseSchema, examples.acquireResponse],
  ] as const;
  const violations: ConformanceViolation[] = [];
  for (const [kind, schema, value] of cases) {
    try {
      const input = schema.parse(value);
      const result = schema.parse(candidate.roundTrip(kind, input));
      if (JSON.stringify(result) !== JSON.stringify(input))
        violations.push({ check: `schema.${kind}`, detail: "round trip changed the value" });
    } catch {
      violations.push({ check: `schema.${kind}`, detail: "round trip failed schema validation" });
    }
  }
  return violations;
}
