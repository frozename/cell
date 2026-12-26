import { expect, test } from "bun:test";

import { type CommandResult, removeSandboxTmpfsVolumes } from "#linux-backend";

import { podmanDialect } from "../src/linux/podman-dialect.js";

function failed(stderr: string): CommandResult {
  return {
    code: 125,
    stdout: new Uint8Array(),
    stderr: new TextEncoder().encode(stderr),
    timedOut: false,
    outputLimitReached: false,
    streamsClosedByBound: false,
    cpuS: 0,
    peakRssKiB: 0,
  };
}

/** Whether a failed volume removal reads as a missing volume, which is then checked for. */
async function volumeMissing(stderr: string): Promise<boolean> {
  const calls: string[] = [];
  await removeSandboxTmpfsVolumes(
    {
      base: (argv) => ({ argv, env: {} }),
      run: ({ argv }) => {
        calls.push(argv[1] ?? "");
        return Promise.resolve(failed(stderr));
      },
    },
    "cell-x",
  );
  return calls.includes("exists");
}

const readers = {
  conflict: (stderr: string) => podmanDialect.nameConflict("create", failed(stderr)),
  missing: (stderr: string) => podmanDialect.missing(failed(stderr)),
  volume: volumeMissing,
} as const;

/** What each reader accepts, as one expression over the whole text. */
const meaning = {
  conflict: /already exists|name .* in use/i,
  missing: /no such container|container .* not found/i,
  volume: /no such volume|volume .* not found/i,
} as const;

const messages = [
  'Error: creating container storage: the container name "cell-x" is already in use by 0f3a. You have to remove that container to be able to reuse that name: that name is already in use',
  "Error: volume with name cell-x-tmp already exists: volume already exists",
  'Error: no container with name or ID "cell-x" found: no such container',
  "Error: no such volume cell-x-tmp",
  "Error: container cell-x not found",
  'WARN[0000] retrying\nError: Volume "cell-x-tmp" NOT FOUND in the database\n',
  "Error: volume cell-x-tmp is being used by the following container(s): 0f3a",
  // The two parts must be on one line, in order, with a space of their own on each side.
  "container cell-x\nnot found",
  "container cell-x\r not found",
  "container cell-x\u2028 not found",
  "container not found",
  "container  not found",
  "name in use",
  "name  in use",
  " in use by a name ",
  " not found: container ",
  "name a\nname b in use",
  "container container  not found",
  "volume\u212a volume x not found",
  "",
];

// Kills: a reader that changes the meaning of an engine message: one that joins words across
// lines, ignores their order or their spaces, or stops ignoring their case.
test.each(["conflict", "missing", "volume"] as const)(
  "the %s reader accepts exactly the messages it names",
  async (reader) => {
    const accepted = [];
    for (const message of messages) if (await readers[reader](message)) accepted.push(message);
    expect(accepted).toEqual(messages.filter((message) => meaning[reader].test(message)));
    expect(accepted.length).toBeGreaterThan(0);
    expect(accepted.length).toBeLessThan(messages.length);
  },
);

// Kills: searching the rest of the text again from each word a message may start with, whose cost
// grows with the square of the text.
test.each([
  ["conflict", "name "],
  ["missing", "container "],
  ["volume", "volume "],
] as const)(
  "the %s reader's work grows with the length of the text only",
  async (reader, word) => {
    const text = word.repeat((256 * 1024) / word.length);
    const start = performance.now();
    expect(await readers[reader](text)).toBe(false);
    expect(performance.now() - start).toBeLessThan(1000);
  },
  120_000,
);
