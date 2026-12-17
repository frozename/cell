import type { RegistryConfig } from "@cell/executor";

export const FETCH_DRIVER_START_FAILED = 86;
/** The driver's exit status when /tmp or /home/sandbox is not the bounded tmpfs it was given. */
export const FETCH_DRIVER_SCRATCH_UNPROVEN = 87;
/** The control file naming each scratch mount's expected byte and inode caps. */
export const FETCH_SCRATCH_FILE = "scratch.json";

/**
 * The fetch driver. Before it opens the proxy bridge it proves its scratch mounts the way the lease
 * scratch check does: each of /tmp and /home/sandbox must be the topmost mount at its path, a tmpfs
 * mounted rw,noexec,nosuid,nodev, and statfs must report the size cap within one 64 KiB page and
 * the inode cap exactly when the fetch sets them. Anything else, an unreadable control file
 * included, exits ${String(FETCH_DRIVER_SCRATCH_UNPROVEN)} before the install runs.
 */
export function fetchDriverSource(): string {
  return `import { spawn } from "node:child_process";
import { readFileSync, statfsSync } from "node:fs";
import { connect, createServer } from "node:net";

if (!scratchMountsProven()) process.exit(87);
const startFailed = () => process.exit(86);
const bridge = createServer({ allowHalfOpen: true }, (tcp) => {
  const unix = connect({ path: "/cell/ctl/proxy.sock", allowHalfOpen: true });
  const destroy = () => {
    tcp.destroy();
    unix.destroy();
  };
  tcp.on("error", destroy);
  unix.on("error", destroy);
  tcp.pipe(unix).pipe(tcp);
});
bridge.on("error", startFailed);
bridge.listen(3128, "127.0.0.1", () => {
  let child;
  try {
    child = spawn(process.execPath, [
      "install", "--frozen-lockfile", "--ignore-scripts", "--config=/cell/ctl/bunfig.toml",
      "--backend=copyfile", "--no-progress", "--no-summary",
    ], {
      cwd: "/work",
      env: {
        HOME: "/home/sandbox",
        BUN_INSTALL_CACHE_DIR: "/cell/cache",
        HTTP_PROXY: "http://127.0.0.1:3128",
        HTTPS_PROXY: "http://127.0.0.1:3128",
        NO_PROXY: "",
        DO_NOT_TRACK: "1",
        PATH: "/usr/local/bin:/usr/bin:/bin",
      },
      stdio: ["ignore", "inherit", "inherit"],
    });
  } catch {
    startFailed();
  }
  process.on("SIGTERM", () => child.kill("SIGTERM"));
  child.once("error", startFailed);
  child.once("exit", (code) => process.exit(code ?? 1));
});

function scratchMountsProven() {
  const scratchMounts = ["/tmp", "/home/sandbox"];
  try {
    const expected = JSON.parse(readFileSync("/cell/ctl/scratch.json", "utf8"));
    const mounts = new Map();
    for (const line of readFileSync("/proc/self/mountinfo", "utf8").split("\\n")) {
      const [before, after] = line.split(" - ");
      const fields = (before ?? "").trim().split(" ");
      if (after === undefined || !scratchMounts.includes(fields[4])) continue;
      mounts.set(fields[4], { options: (fields[5] ?? "").split(","), fstype: after.trim().split(" ")[0] });
    }
    for (const [index, path] of scratchMounts.entries()) {
      const caps = expected[index];
      const mount = mounts.get(path);
      if (caps === undefined || mount?.fstype !== "tmpfs") return false;
      if (!["rw", "noexec", "nosuid", "nodev"].every((option) => mount.options.includes(option)))
        return false;
      const stats = statfsSync(path);
      if (caps.bytes !== null && Math.abs(stats.blocks * stats.bsize - caps.bytes) > 65536) return false;
      if (caps.inodes !== null && stats.files !== caps.inodes) return false;
    }
    return true;
  } catch {
    return false;
  }
}
`;
}

/**
 * The fetch driver's scratch.json: the byte and inode caps of /tmp then /home/sandbox, null where
 * the fetch leaves that cap at tmpfs's default.
 */
export function fetchScratchExpectations(
  volumes: readonly { readonly bytes?: number | undefined; readonly inodes?: number | undefined }[],
): string {
  return (
    JSON.stringify(
      volumes.map(({ bytes, inodes }) => ({ bytes: bytes ?? null, inodes: inodes ?? null })),
    ) + "\n"
  );
}

function registryHref(value: string): string {
  const url = URL.parse(value);
  if (
    url === null ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  )
    throw new Error("Invalid registry URL");
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return JSON.stringify(url.href);
}

export function fetchBunfig(registry: RegistryConfig): string {
  const lines = ["[install]", "registry = " + registryHref(registry.default)];
  const scopes = Object.entries(registry.scopes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (scopes.length > 0) {
    lines.push("", "[install.scopes]");
    for (const [scope, url] of scopes)
      lines.push(JSON.stringify(scope) + " = " + registryHref(url));
  }
  return lines.join("\n") + "\n";
}
