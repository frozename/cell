import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getuid } from "node:process";

// The CI job builds the pinned sandbox image into this shared store; each caller keeps its own
// Podman home, configuration and fixture repositories under a root it removes afterwards.
const store = join(tmpdir(), "cell-podman-integration", "podman", "root");
const imageName = "localhost/cell-linux-sandbox";

export interface RealPodman {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

function realPodman(root: string): RealPodman {
  const uid = getuid?.();
  if (uid === undefined) throw new Error("Linux identity unavailable");
  const runtime = "/run/user/" + String(uid);
  return {
    argv: ["/usr/bin/podman", "--root", store, "--runroot", join(runtime, "cell-podman")],
    env: {
      HOME: join(root, "home"),
      XDG_CONFIG_HOME: join(root, "config"),
      CONTAINERS_CONF: join(root, "containers.conf"),
      PATH: "/usr/bin:/bin",
      XDG_RUNTIME_DIR: runtime,
      DBUS_SESSION_BUS_ADDRESS: "unix:path=" + runtime + "/bus",
    },
  };
}

export async function podman(real: RealPodman, args: readonly string[]): Promise<string> {
  const child = Bun.spawn({
    cmd: [...real.argv, ...args],
    env: real.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error("Unexpected Podman exit " + String(code) + ": " + err);
  return out;
}

export async function sandboxImage(real: RealPodman): Promise<string> {
  const refs: unknown = JSON.parse(
    await podman(real, [
      "image",
      "inspect",
      "--format",
      "{{json .RepoDigests}}",
      imageName + ":ci",
    ]),
  );
  const list: readonly unknown[] = Array.isArray(refs) ? refs : [];
  const ref = list.find(
    (value: unknown) => typeof value === "string" && value.startsWith(imageName + "@sha256:"),
  );
  if (typeof ref !== "string") throw new Error("Missing local sandbox image digest");
  return ref;
}

/** Writes the directories and the containers.conf a Podman under `root` reads. */
export async function preparePodman(root: string, containers = ""): Promise<RealPodman> {
  await mkdir(join(root, "home"), { recursive: true });
  await mkdir(join(root, "config"), { recursive: true });
  await mkdir(join(root, "repos"), { recursive: true });
  await writeFile(
    join(root, "containers.conf"),
    containers + '[engine]\ncgroup_manager = "systemd"\n',
  );
  return realPodman(root);
}

/** The import containers that exist, by name and one per line. */
export async function leftovers(real: RealPodman): Promise<string> {
  return (
    await podman(real, [
      "ps",
      "--all",
      "--filter",
      "name=^cell-git-import-",
      "--format",
      "{{.Names}}",
    ])
  ).trim();
}
