import * as contract from "@cell/contract";
import { expect, test } from "bun:test";

type Spent = Parameters<typeof contract.parseManifestPaced>[1];

const sha256 = "a".repeat(64);
const directory = (path: string): contract.ManifestEntry => {
  return { path, type: "directory", size: 0, mtime: 0, mode: 0o755 };
};
const symlink = (path: string, link: string): contract.ManifestEntry => {
  return { path, type: "symlink", size: 0, mtime: 0, mode: 0, link };
};
const file = (path: string): contract.ManifestEntry => {
  return { path, type: "file", size: 0, mtime: 0, mode: 0o644, sha256 };
};
const unpaced = (): undefined => undefined;

const parseManifest = (value: unknown): unknown =>
  contract.SyncPlanRequestSchema.shape.args.safeParse({ manifest: value }).data?.manifest;
const parseResponse = (value: unknown): unknown =>
  contract.SyncPlanResponseSchema.safeParse(value).data;

const sorted = Array.from({ length: 100_000 }, (_, index) => `f${String(100_000 + index)}`);
const largest: readonly [string, (spent: Spent) => Promise<unknown>][] = [
  [
    "directories",
    (spent): Promise<unknown> => contract.parseManifestPaced(sorted.map(directory), spent),
  ],
  [
    "links",
    (spent): Promise<unknown> =>
      contract.parseManifestPaced(
        sorted.map((path) => symlink(path, "x")),
        spent,
      ),
  ],
  [
    "inspected files",
    (spent): Promise<unknown> => contract.parseWorkspaceInspectionPaced(sorted.map(file), spent),
  ],
  [
    "tree",
    (spent): Promise<unknown> => contract.isWorkspaceTreePaced(sorted.map(directory), spent),
  ],
  [
    "reply",
    (spent): Promise<unknown> =>
      contract.parseSyncPlanResponsePaced({ planId: "plan", need: sorted, remove: sorted }, spent),
  ],
];

// Kills: a step that is not reported, one that reports the work of many entries at once, or not
// waiting for the promise a report returns.
test.each(largest)("the largest %s is validated in small reported steps", async (label, run) => {
  let most = 0;
  let total = 0;
  let reports = 0;
  let waiting = false;
  let overlaps = 0;
  const result = await run((cost) => {
    if (waiting) overlaps += 1;
    most = Math.max(most, cost);
    total += cost;
    reports += 1;
    if (reports % 64 !== 0) return undefined;
    waiting = true;
    return Promise.resolve().then(() => {
      waiting = false;
    });
  });
  expect(result).not.toBeUndefined();
  expect(reports).toBeGreaterThan(10_000);
  expect(most).toBeLessThan(16 * 1024);
  if (label !== "tree") expect(total).toBeGreaterThan(sorted.length * 1024);
  expect(overlaps).toBe(0);
});

// Kills: swallowing the error that ends the work, or doing more of it afterwards.
test.each(largest)("validating the largest %s ends with the error of a report", async (_l, run) => {
  const ended = new Error("ended");
  let reports = 0;
  const outcome = await run(() => {
    reports += 1;
    return reports === 3 ? Promise.reject(ended) : undefined;
  }).catch((error: unknown) => error);
  expect(outcome).toBe(ended);
  expect(reports).toBe(3);
});

const longest = "a".repeat(255);
const values: readonly unknown[] = [
  [],
  undefined,
  null,
  {},
  "text",
  [null],
  [directory("d"), file("d/f"), symlink("d/l", "f")],
  [file("d/f"), directory("d")],
  [file("d/f")],
  [file("d"), file("d/f")],
  [directory("d"), directory("d")],
  [symlink("l", "../out")],
  [symlink("a", "b"), symlink("b", "a")],
  [symlink("a", "b/x"), symlink("b", ".")],
  [file(".env")],
  [file("node_modules")],
  [directory(".git")],
  [directory(longest)],
  [directory(`${longest}a`)],
  [{ ...directory("d"), extra: 1 }],
  [{ ...file("f"), size: -1 }],
  [{ ...file("f"), sha256: "A".repeat(64) }],
  [file("\uD800")],
];

// Kills: a manifest that one form accepts and the other refuses, or a different result.
test.each(values.map((value) => ({ value })))(
  "a manifest has one verdict in both forms: $value",
  async ({ value }) => {
    expect(await contract.parseManifestPaced(value, unpaced)).toEqual(
      parseManifest(value) as contract.ManifestEntry[] | undefined,
    );
  },
);

// Kills: reading the elements of a manifest past the limit, or moving the limit by one.
test("the manifest limit holds in both forms", async () => {
  const paths = Array.from({ length: contract.MAX_MANIFEST_ENTRIES + 1 }, (_, index) =>
    directory(`d${String(index)}`),
  );
  expect(await contract.parseManifestPaced(paths, unpaced)).toBeUndefined();
  expect(await contract.parseManifestPaced(paths.slice(1), unpaced)).toEqual(paths.slice(1));
});

// Kills: a reply that one form accepts and the other refuses: order by bytes, repeats, managed
// names, unknown fields and lists that are not arrays of paths.
test.each(
  [
    { planId: "p", need: ["a", "b"], remove: ["～", "\u{1F600}"] },
    { planId: "p", need: [], remove: ["\u{1F600}", "～"] },
    { planId: "p", need: ["b", "a"], remove: [] },
    { planId: "p", need: ["a", "a"], remove: [] },
    { planId: "p", need: ["a"], remove: ["a", "a/b", "a-b"] },
    { planId: "p", need: [".git"], remove: [] },
    { planId: "p", need: [], remove: ["a/node_modules/b"] },
    { planId: "p", need: [longest + "a"], remove: [] },
    { planId: "p", need: [], remove: [longest + "a"] },
    { planId: "", need: [], remove: [] },
    { planId: "p", need: [], remove: [], extra: 1 },
    { planId: "p", need: "a", remove: [] },
    { planId: "p", need: [1], remove: [] },
    { planId: "p", need: [] },
    undefined,
  ].map((value) => ({ value })),
)("a reply has one verdict in both forms: $value", async ({ value }) => {
  expect(await contract.parseSyncPlanResponsePaced(value, unpaced)).toEqual(
    parseResponse(value) as contract.SyncPlanResponse | undefined,
  );
});
