import * as contract from "@cell/contract";
import { expect, test } from "bun:test";

import { controls, placesGiven } from "./text-places.js";

const marker = `m${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
const digest = marker.slice(1).repeat(4);
const metadata = { size: 0 as const, mtime: 0 };
const manifest: contract.ManifestEntry[] = [
  { ...metadata, path: marker, type: "directory", mode: 0o755 },
  { ...metadata, path: `${marker}/${marker}-d`, type: "directory", mode: 0o755 },
  { ...metadata, path: `${marker}/${marker}-f`, type: "file", mode: 0o644, sha256: digest },
  {
    ...metadata,
    path: `${marker}/${marker}-l`,
    type: "symlink",
    mode: 0,
    link: `../${marker}/${marker}-d/${marker}-none`,
  },
  { ...metadata, path: `${marker}-m`, type: "symlink", mode: 0, link: `${marker}/${marker}-l` },
];
const paths = manifest.map(({ path }) => path).toSorted();
const unpaced = (): undefined => undefined;

const requests: readonly [string, () => Promise<unknown>][] = [
  ["a manifest", (): Promise<unknown> => contract.parseManifestPaced(manifest, unpaced)],
  [
    "a request with a manifest",
    (): Promise<unknown> =>
      Promise.resolve(
        contract.SyncPlanRequestSchema.shape.args.safeParse({ manifest }).data?.manifest,
      ),
  ],
  [
    "an inspection",
    (): Promise<unknown> => contract.parseWorkspaceInspectionPaced(manifest, unpaced),
  ],
  [
    "a reply",
    (): Promise<unknown> =>
      contract.parseSyncPlanResponsePaced(
        { planId: marker, need: paths, remove: [`${marker}-gone`] },
        unpaced,
      ),
  ],
];

// Kills: a path, a component, a link target or a digest of a request used as a key of a built-in
// table or object, or parsed as JSON on its own.
test.each(requests)("no built-in table is given a text of %s", async (_label, request) => {
  let accepted: unknown;
  const places = await placesGiven([marker, digest], async () => {
    accepted = await request();
  });
  expect(accepted).toBeDefined();
  expect(places).toEqual([]);
});

// Kills: a watch that misses one of the functions, so that the test above passes by accident.
test.each(controls)("a text given to %s is seen", async (_label, control) => {
  const give = (text: string) => (): Promise<unknown> => Promise.resolve(control(text));
  expect(await placesGiven([marker], give(marker))).toHaveLength(1);
  expect(await placesGiven([marker], give("other"))).toEqual([]);
});
