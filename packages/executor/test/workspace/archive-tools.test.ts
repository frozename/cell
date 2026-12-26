import { TarArchiveReader } from "@cell/executor";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const long = `d/${"n".repeat(120)}`;
const target = `${"t".repeat(120)}/x`;

// Neither the host's git configuration nor a surrounding repository may shape the archive.
const env = { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };

async function run(cwd: string, ...argv: string[]): Promise<Uint8Array> {
  const child = Bun.spawn(argv, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).bytes(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`${argv[0] ?? ""} failed: ${err}`);
  return out;
}

const tar = (cwd: string): Promise<Uint8Array> =>
  run(cwd, "tar", "--format=pax", "-cf", "-", "d", "link", "plain");

async function gitArchive(cwd: string): Promise<Uint8Array> {
  await run(cwd, "git", "init", "-q");
  await run(cwd, "git", "add", ".");
  const author = ["-c", "user.name=test", "-c", "user.email=test@example.com"];
  await run(cwd, "git", ...author, "commit", "-q", "-m", "tree");
  return await run(cwd, "git", "-c", "tar.umask=0022", "archive", "--format=tar", "HEAD");
}

// Kills: a limit on PAX values, metadata or padding that an archive of a standard tool passes.
test.each([
  ["tar", tar],
  ["git archive", gitArchive],
])("reads an archive that %s writes", async (_label, write) => {
  const root = await mkdtemp(join(tmpdir(), "cell-archive-tools-"));
  try {
    await mkdir(join(root, "d"));
    await Bun.write(join(root, long), "content");
    await Bun.write(join(root, "plain"), "x".repeat(70_000));
    await symlink(target, join(root, "link"));
    for (const path of ["d", long, "plain"])
      await utimes(join(root, path), 1710000000.123, 1710000000.123);
    const body = await write(root);
    const { bytes, entries } = await TarArchiveReader.takingOwnershipOf(body).read();
    expect(bytes).toBe(body.length);
    // A host's tar may add its own metadata members beside the ones it was asked for.
    const found = new Map(entries.map((entry) => [entry.path, entry]));
    expect(found.get("d")?.type).toBe("directory");
    expect(new TextDecoder().decode(found.get(long)?.data)).toBe("content");
    expect(found.get("plain")?.size).toBe(70_000);
    expect(found.get("link")?.link).toBe(target);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
