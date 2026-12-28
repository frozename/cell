import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const GIT = "/usr/bin/git";
export type Format = "sha1" | "sha256";

/** Host Git for building fixtures only, isolated from the developer's own configuration. */
export async function git(
  repo: string,
  args: readonly string[],
  stdin?: Uint8Array,
): Promise<Uint8Array> {
  const child = Bun.spawn({
    cmd: [GIT, ...args],
    cwd: repo,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: repo,
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "cell",
      GIT_AUTHOR_EMAIL: "cell@example.com",
      GIT_AUTHOR_DATE: "1700000000 +0000",
      GIT_COMMITTER_NAME: "cell",
      GIT_COMMITTER_EMAIL: "cell@example.com",
      GIT_COMMITTER_DATE: "1700000000 +0000",
    },
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).bytes(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${err}`);
  return out;
}

async function line(repo: string, args: readonly string[], stdin?: Uint8Array): Promise<string> {
  return new TextDecoder().decode(await git(repo, args, stdin)).trim();
}

const encoder = new TextEncoder();

export function bytes(text: string): Uint8Array {
  return encoder.encode(text);
}

export function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

export interface RawEntry {
  readonly mode: string;
  readonly name: string | Uint8Array;
  readonly oid: string;
}

function nameBytes(entry: RawEntry): Uint8Array {
  return typeof entry.name === "string" ? bytes(entry.name) : entry.name;
}

// Git orders tree entries by name bytes, with a tree compared as if its name ended in "/".
function sortKey(entry: RawEntry): Uint8Array {
  return entry.mode === "40000" ? concat(nameBytes(entry), bytes("/")) : nameBytes(entry);
}

function hexBytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
}

export class FixtureRepo {
  readonly dir: string;
  readonly format: Format;

  private constructor(dir: string, format: Format) {
    this.dir = dir;
    this.format = format;
  }

  static async create(parent: string, format: Format): Promise<FixtureRepo> {
    const dir = await mkdtemp(join(parent, "repo-"));
    await git(dir, ["init", "--quiet", "--bare", "--template=", `--object-format=${format}`]);
    return new FixtureRepo(dir, format);
  }

  /** An empty repository of the same object format beside this one. */
  fresh(): Promise<FixtureRepo> {
    return FixtureRepo.create(dirname(this.dir), this.format);
  }

  blob(data: string | Uint8Array): Promise<string> {
    const content = typeof data === "string" ? bytes(data) : data;
    return line(this.dir, ["hash-object", "-w", "--stdin"], content);
  }

  /** Writes a tree exactly as given, bypassing every check `git mktree` would make. */
  tree(entries: readonly RawEntry[], sorted = true): Promise<string> {
    const ordered = sorted
      ? [...entries].sort((left, right) => Buffer.compare(sortKey(left), sortKey(right)))
      : entries;
    const raw = concat(
      ...ordered.map((entry) =>
        concat(bytes(entry.mode + " "), nameBytes(entry), new Uint8Array([0]), hexBytes(entry.oid)),
      ),
    );
    return line(this.dir, ["hash-object", "-t", "tree", "--literally", "-w", "--stdin"], raw);
  }

  commit(tree: string, parents: readonly string[] = []): Promise<string> {
    const args = ["commit-tree", tree, "-m", "fixture", ...parents.flatMap((p) => ["-p", p])];
    return line(this.dir, args);
  }

  /** Writes a commit object exactly as given, bypassing every check `git commit-tree` would make. */
  rawCommit(text: string): Promise<string> {
    return line(
      this.dir,
      ["hash-object", "-t", "commit", "--literally", "-w", "--stdin"],
      bytes(text),
    );
  }

  /** A self-contained pack of everything reachable from `head`, minus anything below `exclude`. */
  pack(head: string, exclude: readonly string[] = []): Promise<Uint8Array> {
    const input = [head, ...exclude.map((oid) => "^" + oid)].join("\n") + "\n";
    return git(this.dir, ["pack-objects", "--stdout", "--revs", "--quiet"], bytes(input));
  }

  /** A pack of every object in the repository, read without walking any (possibly malformed) tree. */
  async everything(): Promise<Uint8Array> {
    const list = await git(this.dir, [
      "cat-file",
      "--batch-all-objects",
      "--batch-check=%(objectname)",
    ]);
    return await git(this.dir, ["pack-objects", "--stdout", "--quiet"], list);
  }

  /** A pack holding exactly the listed objects, reachable or not. */
  objects(oids: readonly string[]): Promise<Uint8Array> {
    return git(this.dir, ["pack-objects", "--stdout", "--quiet"], bytes(oids.join("\n") + "\n"));
  }

  /** A bundle written by Git itself, prerequisites included when `base` is given. */
  async gitBundle(head: string, ref: string, base?: string): Promise<Uint8Array> {
    await git(this.dir, ["update-ref", ref, head]);
    const file = join(this.dir, "out.bundle");
    await git(this.dir, [
      "bundle",
      "create",
      "--quiet",
      file,
      base === undefined ? ref : `${base}..${ref}`,
    ]);
    return new Uint8Array(await readFile(file));
  }
}

export function bundle(args: {
  readonly header?: string;
  readonly lines: readonly (string | Uint8Array)[];
  readonly pack: Uint8Array;
}): Uint8Array {
  const lines = args.lines.map((item) =>
    concat(typeof item === "string" ? bytes(item) : item, bytes("\n")),
  );
  return concat(bytes((args.header ?? "# v2 git bundle") + "\n"), ...lines, bytes("\n"), args.pack);
}

export function headerFor(format: Format): string {
  return format === "sha256" ? "# v3 git bundle" : "# v2 git bundle";
}

export function capsFor(format: Format): string[] {
  return format === "sha256" ? ["@object-format=sha256"] : [];
}

export function crafted(
  format: Format,
  head: string,
  pack: Uint8Array,
  ref = "refs/cell/git-in",
): Uint8Array {
  return bundle({ header: headerFor(format), lines: [...capsFor(format), `${head} ${ref}`], pack });
}

export interface FakePodman {
  readonly path: string;
  readonly root: string;
  calls(): Promise<string[][]>;
}

/**
 * A fake Podman for hosts without one: it records each call, applies only the `--env` values to
 * an empty environment and runs the command after the image in a fresh scratch directory with
 * the host's Git, standing in for the container's tmpfs working directory.
 */
export async function fakePodman(root: string): Promise<FakePodman> {
  const dir = join(root, "fake-podman");
  await mkdir(join(dir, "scratch"), { recursive: true });
  const log = join(dir, "calls");
  const path = join(dir, "podman");
  await writeFile(log, "");
  await writeFile(
    path,
    `#!/bin/bash
set -eu
{ printf '%s\\0' "$@"; printf '\\n'; } >> '${log}'
envs=()
while [ $# -gt 0 ]; do
  case "$1" in
    rm) exit 0 ;;
    --env) envs+=("$2"); shift 2 ;;
    --) shift; break ;;
    *) shift ;;
  esac
done
shift
work=$(mktemp -d '${dir}/scratch/run.XXXXXX')
cd "$work"
status=0
/usr/bin/env -i "\${envs[@]}" /bin/sh "$@" || status=$?
cd /
rm -rf "$work"
exit "$status"
`,
  );
  await chmod(path, 0o755);
  return {
    path,
    root: dir,
    async calls(): Promise<string[][]> {
      const text = await readFile(log, "utf8");
      return text
        .split("\n")
        .filter((entry) => entry !== "")
        .map((entry) => entry.split("\0").slice(0, -1));
    },
  };
}

export async function withScratch<T>(
  prefix: string,
  run: (root: string) => Promise<T>,
): Promise<T> {
  // The real path: on macOS the temporary folder is reached through a link, which the workspace
  // reader refuses as it walks from the root.
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
