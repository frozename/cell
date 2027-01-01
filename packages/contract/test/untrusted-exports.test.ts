import * as untrusted from "@cell/contract/untrusted";
import { expect, test } from "bun:test";

// Kills: an export added, renamed or dropped without updating this list, above all one that gives a hash.
test("the untrusted entry point exports exactly this runtime surface", () => {
  expect(Object.keys(untrusted).sort()).toEqual([
    "ExportTarError",
    "JsonEntries",
    "JsonReader",
    "KeyedMap",
    "KeyedSet",
    "decodeJsonString",
    "readExportTar",
    "unknownName",
  ]);
});
