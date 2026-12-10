// Mirrors the parsed request negatives in packages/conformance/corpus/control.json.
// The raw duplicate-draining JSON must also be rejected by the embedder before parsing.
export const controlNegatives = [
  ["offer", "unexpected-argument", { extra: true }],
  [
    "acquire",
    "wait-out-of-range",
    {
      client: "sample-client",
      kind: "check",
      class: "check-m",
      flavour: "linux-container",
      tag: "sample",
      ttlS: 900,
      priority: 3,
      preemptible: true,
      waitMs: 30001,
      requirements: { os: "linux", bun: "1.4.3", repoKey: "sample-repo" },
    },
  ],
  ["renew", "zero-ttl", { leaseId: "sample-lease", ttlS: 0 }],
  [
    "release",
    "negative-duration",
    {
      leaseId: "sample-lease",
      outcome: { rc: 1, secs: -0.1, stage: "run" },
    },
  ],
  ["release", "empty-lease-id", { leaseId: "" }],
  ["list", "empty-client-id", { client: "" }],
  ["list", "unexpected-argument", { extra: true }],
  ["events", "empty-cursor", { lastEventId: "" }],
  ["events", "invalid-cursor", { lastEventId: "sample cursor" }],
  ["events", "unexpected-argument", { extra: true }],
  ["events", "legacy-cursor", { sinceId: "sample-event" }],
  ["drain", "unparsed-duplicate-draining", '{"draining":true,"draining":false}'],
] as const;
