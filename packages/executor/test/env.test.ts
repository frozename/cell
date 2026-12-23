import { readEnv, resolveRoot } from "@cell/executor";
import { expect, test } from "bun:test";
import { join } from "node:path";

import { InvalidRootError } from "../src/env.js";

// Kills: resolveRoot ignoring CELL_ROOT and writing under the operator's real home.
test("uses an absolute CELL_ROOT as the state root", () => {
  expect(resolveRoot({ CELL_ROOT: "/srv/cell" }, "/home/op")).toBe("/srv/cell");
});

// Kills: a missing default, or a default outside the operator's home.
test("defaults to ~/.cell when CELL_ROOT is unset", () => {
  expect(resolveRoot({}, "/home/op")).toBe(join("/home/op", ".cell"));
});

// Kills: an empty CELL_ROOT treated as set, which resolves the root to the cwd.
test("treats an empty CELL_ROOT as unset", () => {
  expect(readEnv("CELL_ROOT", { CELL_ROOT: "" })).toBeUndefined();
  expect(resolveRoot({ CELL_ROOT: "" }, "/home/op")).toBe(join("/home/op", ".cell"));
});

// Kills: a relative CELL_ROOT resolved against whatever directory the executor started in.
test("refuses a relative CELL_ROOT", () => {
  expect(() => resolveRoot({ CELL_ROOT: "state" }, "/home/op")).toThrow(InvalidRootError);
});
