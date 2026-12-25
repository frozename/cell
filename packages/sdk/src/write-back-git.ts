import { posix } from "node:path";

import { reject } from "./write-back-rejection.js";

type GitInput = Uint8Array<ArrayBuffer> | Blob;
/** Receives Git's output as it arrives. A refusal it throws stops Git. */
type GitOutput = (chunk: Uint8Array) => void;
/** Runs one Git command to its end and returns its exit code. */
export type Git = (
  args: readonly string[],
  output?: GitOutput,
  stdin?: GitInput,
) => Promise<number>;

const objectTypes = { commit: "commit", tree: "tree", blob: "blob" } as const;

export type ObjectInfo = {
  readonly oid: string;
  readonly type: keyof typeof objectTypes;
  readonly size: number;
};

const LF = 0x0a;
/** More than any single path, object name or line that the commands here print. */
const MAX_TEXT_BYTES = 65_536;
/** Bytes requested from one `cat-file`. A larger object is read alone. */
const READ_BATCH_BYTES = 32 * 1024 * 1024;

const environment = {
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ATTR_NOSYSTEM: "1",
  // The policy walk must see the objects the ref will name, not a local substitute for them.
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_GRAFT_FILE: "/dev/null",
  GIT_NO_LAZY_FETCH: "1",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
};

const configuration = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.commitGraph=false",
  "core.logAllRefUpdates=false",
].flatMap((setting) => ["-c", setting]);

export function hardenedGit(git: string, root: string, signal?: AbortSignal): Git {
  return async (args, output, stdin) => {
    signal?.throwIfAborted();
    const child = Bun.spawn({
      cmd: [
        git,
        "--git-dir",
        posix.join(root, ".git"),
        "--work-tree",
        root,
        ...configuration,
        ...args,
      ],
      cwd: root,
      env: { ...environment, GIT_CEILING_DIRECTORIES: root },
      stdin: stdin ?? "ignore",
      stdout: "pipe",
      stderr: "ignore",
      killSignal: "SIGKILL",
      ...(signal === undefined ? {} : { signal }),
    });
    try {
      for await (const chunk of child.stdout) output?.(chunk);
    } catch (error) {
      child.kill("SIGKILL");
      await child.exited;
      throw error;
    }
    const exit = await child.exited;
    signal?.throwIfAborted();
    return exit;
  };
}

export async function verified(
  git: Git,
  args: readonly string[],
  output?: GitOutput,
  stdin?: GitInput,
): Promise<void> {
  if ((await git(args, output, stdin)) !== 0) reject("integrity");
}

/** Runs a command that prints one short value. */
export async function shortText(
  git: Git,
  args: readonly string[],
): Promise<{ readonly exit: number; readonly text: string }> {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const exit = await git(args, (chunk) => {
    bytes += chunk.byteLength;
    if (bytes > MAX_TEXT_BYTES) reject("integrity");
    chunks.push(chunk);
  });
  return { exit, text: Buffer.concat(chunks).toString("utf8") };
}

/** Hands over each line as Git prints it, so that `use` can refuse before the rest arrives. */
export async function eachLine(
  git: Git,
  args: readonly string[],
  stdin: GitInput | undefined,
  use: (line: string) => void,
): Promise<void> {
  let partial = "";
  await verified(
    git,
    args,
    (chunk) => {
      const lines = (partial + Buffer.from(chunk).toString("latin1")).split("\n");
      partial = lines.pop() ?? "";
      if (partial.length > MAX_TEXT_BYTES) reject("integrity");
      for (const line of lines) use(line);
    },
    stdin,
  );
  if (partial !== "") reject("integrity");
}

/** One object name per line. */
export function oidInput(oids: readonly string[]): Uint8Array<ArrayBuffer> {
  const width = (oids[0]?.length ?? 0) + 1;
  const input = Buffer.alloc(oids.length * width, "\n");
  for (const [index, oid] of oids.entries()) input.write(oid, index * width, "latin1");
  return input;
}

function objectInfo(line: string, oid: string): ObjectInfo {
  const [name, type, size] = line.split(" ");
  if (name !== oid || (type !== "commit" && type !== "tree" && type !== "blob")) {
    return reject("integrity");
  }
  // The table's own string: a part of the line would keep the whole chunk it came from alive.
  return { oid, type: objectTypes[type], size: Number(size) };
}

/** The type and size Git recorded for each object, in the order given. */
export async function describeObjects(
  git: Git,
  oids: readonly string[],
  use: (object: ObjectInfo) => void,
): Promise<void> {
  let index = 0;
  await eachLine(git, ["cat-file", "--buffer", "--batch-check"], oidInput(oids), (line) => {
    use(objectInfo(line, oids[index] ?? reject("integrity")));
    index += 1;
  });
  if (index !== oids.length) reject("integrity");
}

function batchHeader({ oid, type, size }: ObjectInfo): string {
  return `${oid} ${type} ${String(size)}\n`;
}

/** What `cat-file --batch` prints for an object: its header, its content and a newline. */
function batchBytes(object: ObjectInfo): number {
  return batchHeader(object).length + object.size + 1;
}

interface Batch {
  readonly objects: ObjectInfo[];
  bytes: number;
}

function batches(objects: Iterable<ObjectInfo>): Batch[] {
  const groups: Batch[] = [];
  let last: Batch | undefined;
  for (const object of objects) {
    const bytes = batchBytes(object);
    if (last === undefined || last.bytes + bytes > READ_BATCH_BYTES) {
      last = { objects: [], bytes: 0 };
      groups.push(last);
    }
    last.objects.push(object);
    last.bytes += bytes;
  }
  return groups;
}

async function readBatch(git: Git, batch: Batch, output: Uint8Array): Promise<void> {
  let filled = 0;
  await verified(
    git,
    ["cat-file", "--buffer", "--batch"],
    (chunk) => {
      if (filled + chunk.byteLength > batch.bytes) reject("integrity");
      output.set(chunk, filled);
      filled += chunk.byteLength;
    },
    oidInput(batch.objects.map(({ oid }) => oid)),
  );
  if (filled !== batch.bytes) reject("integrity");
}

/**
 * Reads each object in turn. Every batch reuses one buffer, sized once from the sizes Git recorded,
 * so `use` must not keep the bytes it is given.
 */
export async function readObjects(
  git: Git,
  objects: Iterable<ObjectInfo>,
  use: (object: ObjectInfo, data: Uint8Array) => void,
): Promise<void> {
  const groups = batches(objects);
  const buffer = new Uint8Array(groups.reduce((most, { bytes }) => Math.max(most, bytes), 0));
  for (const batch of groups) {
    await readBatch(git, batch, buffer);
    let start = 0;
    for (const object of batch.objects) {
      const end = start + batchBytes(object) - 1;
      const data = end - object.size;
      if (buffer[data - 1] !== LF || buffer[end] !== LF) reject("integrity");
      use(object, buffer.subarray(data, end));
      start = end + 1;
    }
  }
}
