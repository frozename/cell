/** The Podman queries the backend runs, by the leading words of their argv. */
const QUERIES: ReadonlySet<string> = new Set([
  "container exists",
  "image inspect",
  "info",
  "inspect",
  "ps",
  "volume exists",
  "volume ls",
]);

/**
 * Whether a stopped Podman command may be killed when it outlives SIGTERM. A query changes
 * nothing, so its client's end leaves nothing to prove, and an exec's command is stopped with its
 * unit or its cgroup, never through its client.
 *
 * Every other command stays on SIGTERM. Rootless Podman can do its work in a child of the client,
 * and a killed client neither forwards the stop nor waits for that child: a create, start, stop,
 * remove or `unshare` helper could still be changing storage after the client's exit, which the
 * lifecycle reads as proof that it no longer is.
 */
export function mayKill(argv: readonly string[]): boolean {
  const [verb = "", action = ""] = argv;
  return verb === "exec" || QUERIES.has(verb) || QUERIES.has(`${verb} ${action}`);
}
