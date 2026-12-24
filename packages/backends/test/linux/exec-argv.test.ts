import { expect, test } from "bun:test";

import { EXEC_WRAPPER, SIGNALLABLE_EXEC_WRAPPER } from "#linux-exec-wrapper";
import { execCommand } from "#linux-execution";

import { limits } from "./harness.js";

const hostile: readonly [string, ...string[]] = [
  "--privileged",
  "--user=0",
  "-e",
  "X=1",
  "--env-file=/etc/passwd",
  "--",
  "-i",
];

function build(stdin: boolean): readonly string[] {
  return execCommand(
    {
      leaseId: "argv-lease",
      execId: "argv-exec",
      argv: hostile,
      cwd: ".",
      env: { CI: "1" },
      stdin: stdin ? new ReadableStream<Uint8Array>() : null,
      limits,
      signal: new AbortController().signal,
    },
    "cell-lease-container",
    {},
    new Set(["CI"]),
    "/state/exec-env/1-file",
    false,
  ).argv;
}

// Podman 4.9 `exec` stops option parsing at its first positional, the container name. This pins
// that every client element sits after the fixed positionals, so none can be read as an option.
// Kills: reordering client elements ahead of the fixed positionals.
test("client argv always follows the fixed container, setsid and wrapper positionals", () => {
  for (const stdin of [false, true]) {
    const argv = build(stdin);
    const container = argv.indexOf("cell-lease-container");
    expect(argv.slice(0, container).every((item) => !hostile.includes(item))).toBe(true);
    expect(argv.slice(container, container + 4)).toEqual([
      "cell-lease-container",
      "setsid",
      "/bin/sh",
      "-c",
    ]);
    expect(argv.slice(-hostile.length)).toEqual([...hostile]);
    expect(argv.indexOf("cell-exec")).toBeGreaterThan(container);
    expect(argv.indexOf("cell-exec")).toBe(argv.length - hostile.length - 3);
    const options = argv.slice(1, container).filter((item) => item.startsWith("-"));
    for (const fixed of ["--user=1000:1000", "--workdir", "--env-file", "--env"])
      expect(options).toContain(fixed);
  }
});

function wrapperFor(gated: boolean, signallable: boolean): string | undefined {
  const { argv } = execCommand(
    {
      leaseId: "argv-lease",
      execId: "argv-exec",
      argv: ["tool"],
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    },
    "cell-lease-container",
    {},
    new Set(["CI"]),
    "/state/exec-env/1-file",
    gated,
    signallable,
  );
  return argv[argv.indexOf("cell-exec") - 1];
}

// Kills: launching a signallable payload without its own process group, or giving one to an
// invocation that has no leaf to confine the signal to.
test("only a gated, signallable exec uses the signallable wrapper", () => {
  expect(wrapperFor(true, true)).toBe(SIGNALLABLE_EXEC_WRAPPER);
  expect(wrapperFor(true, false)).toBe(EXEC_WRAPPER);
  expect(wrapperFor(false, true)).toBe(EXEC_WRAPPER);
});
