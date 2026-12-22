import { expect, test } from "bun:test";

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
