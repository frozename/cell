import { expect, test } from "bun:test";

import type { DataPlaneVerbHandlers } from "../src/index.js";

import { encode, exchange, type ExchangeResult, execArgs, line } from "./data-plane-fixtures.js";

const refusal = "@@SANDBOX-ERR reject Policy refused@@\n";

/** Credential-shaped content, assembled at runtime so that this file never contains the shape. */
const sentinel = "ghp_" + "a".repeat(36);

function base64(...parts: readonly (string | Uint8Array)[]): string {
  return Buffer.concat(parts.map((part) => Buffer.from(part))).toString("base64");
}

type Patch = Partial<Record<keyof typeof execArgs, unknown>>;

/** Sends one command to a handler that accepts it, so any refusal is the node's own. */
async function send(verb: "exec" | "run", patch: Patch): Promise<ExchangeResult> {
  return await exchange({
    command: verb,
    chunks: [encode(line(verb, { ...execArgs, ...patch }))],
    handlers: {
      exec: (): ReturnType<DataPlaneVerbHandlers["exec"]> =>
        Promise.resolve({
          ok: true,
          reply: { rc: 0, secs: 0, cpuS: 0, peakRssKiB: 0, timedOut: false },
          outputLimited: false,
        }),
    },
  });
}

const fields: Readonly<Record<string, (value: string) => Patch>> = {
  argv: (value) => ({ argv: ["check", value] }),
  cwd: (value) => ({ cwd: `dir/${value}` }),
  env: (value) => ({ env: { CI: "1", LABEL: value } }),
  stdin: (value) => ({ stdin: base64(value) }),
  // Bytes that are not valid UTF-8 around the content must not hide it.
  "binary stdin": (value) => ({
    stdin: base64(Uint8Array.of(0, 0xff, 0xc3), value, Uint8Array.of(0xfe)),
  }),
};

const cases = Object.entries(fields).flatMap(([field, patch]) =>
  (["exec", "run"] as const).map((verb) => ({ field, patch, verb })),
);

// Kills: disabling the node's content check on a command, or dropping argv, cwd, environment values
// or stdin from it, for either verb that runs one.
test.each(cases)(
  "$verb refuses credential content in $field before its handler runs",
  async ({ patch, verb }) => {
    const refused = await send(verb, patch(sentinel));
    expect(refused.stderr).toBe(refusal);
    expect(refused.sshExit).toBe(65);
    expect(refused.stdout).toBe("");
    expect(refused.calls).not.toContain(`handle ${verb}`);
    // The same command without the content is accepted, so only the content is refused.
    const accepted = await send(verb, patch("plain"));
    expect(accepted.calls).toContain(`handle ${verb}`);
    expect(accepted.sshExit).toBe(0);
  },
);

// The most a value can hold: a request line has 16 MiB, and decoded stdin has 1 MiB.
const longest = { argv: 16_000_000, env: 16_000_000, stdin: 1_000_000 } as const;

// Kills: a content check that gives up on a private-key label as long as a field can hold, so the
// command reaches its handler.
test.each([
  ["argv", longest.argv],
  ["env", longest.env],
  ["stdin", longest.stdin],
  ["argv", 128 * 1024],
  ["env", 128 * 1024],
] as const)("a private-key label in %s of %d characters is refused", async (field, length) => {
  const patch = fields[field];
  if (patch === undefined) throw new Error("Expected a command field");
  const key = (gap: string): string =>
    "-----BEGIN " + "A".repeat(length) + gap + "PRIVATE" + " KEY-----";
  const refused = await send("exec", patch(key(" ")));
  expect(refused.stderr).toBe(refusal);
  expect(refused.calls).not.toContain("handle exec");
  // Two spaces end no label, so only the marker is refused and not the length.
  const accepted = await send("exec", patch(key("  ")));
  expect(accepted.calls).toContain("handle exec");
});

// Kills: passing on an environment value that a NUL byte would cut short.
test("an environment value with a NUL byte is refused before the handler runs", async () => {
  const refused = await send("exec", { env: { LABEL: "a\0b" } });
  expect(refused.stderr).toBe(refusal);
  expect(refused.calls).not.toContain("handle exec");
});
