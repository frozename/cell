import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const host = fileURLToPath(new URL("./helper-entry-fixture.ts", import.meta.url));
const core = fileURLToPath(new URL("./helper-dispatch-fixture.ts", import.meta.url));
const key = "b".repeat(64);

async function invoke(
  fixture: string,
  args: readonly string[],
  flags: readonly string[] = [],
): Promise<{
  code: number;
  stdout: string;
  stderr: string;
}> {
  const bun = Bun.argv[0];
  if (bun === undefined) throw new Error("test runtime unavailable");
  const child = Bun.spawn([bun, "--no-env-file", ...flags, fixture, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

// Kills: intercepting an ordinary invocation or returning a truthy value for ordinary argv.
test("ordinary argv returns false and runs host main", async () => {
  expect(await invoke(host, ["serve"])).toEqual({ code: 0, stdout: "HOST-MAIN\n", stderr: "" });
});

// Kills: returning to host main on protocol mismatch or using the wrong helper exit code.
test.each([
  ["dependency", 6],
  ["workspace", 23],
] as const)("%s rejects a protocol mismatch", async (kind, code) => {
  const result = await invoke(host, ["__cell-helper", "2", kind]);
  expect(result).toEqual({ code, stdout: "", stderr: "cell helper protocol mismatch\n" });
});

// Kills: treating an unknown helper kind as an ordinary invocation or dispatching a default helper.
test("unknown kind is rejected before checking the protocol", async () => {
  const result = await invoke(host, ["__cell-helper", "2", "other"]);
  expect(result).toEqual({ code: 2, stdout: "", stderr: "unknown cell helper kind\n" });
});

// Kills: accepting an invocation without a helper kind.
test("missing kind is rejected", async () => {
  const result = await invoke(host, ["__cell-helper", "1"]);
  expect(result).toEqual({ code: 2, stdout: "", stderr: "unknown cell helper kind\n" });
});

// Kills: consuming a dependency action, losing an empty argument, or returning when the main resolves.
test("dependency argv is passed through unchanged", async () => {
  const tail = ["verify", "/x y", ""];
  expect(await invoke(core, ["__cell-helper", "1", "dependency", ...tail])).toEqual({
    code: 6,
    stdout: JSON.stringify(tail) + "\n",
    stderr: "",
  });
});

// Kills: consuming a workspace action or key or letting fallthrough run host main.
test("workspace argv is passed through unchanged", async () => {
  const tail = ["pending", "/p", key];
  expect(await invoke(core, ["__cell-helper", "1", "workspace", ...tail])).toEqual({
    code: 23,
    stdout: JSON.stringify(tail) + "\n",
    stderr: "",
  });
});

// Kills: treating Bun's bundled runtime flags as dispatcher arguments or missing the workspace rejection exit.
test("dispatcher accepts the exact bundled workspace invocation", async () => {
  const result = await invoke(
    host,
    ["__cell-helper", "1", "workspace", "pending", "/p", "invalid-key"],
    ["--config=/dev/null"],
  );
  expect(result.stdout).toBe("");
  expect([20, 23]).toContain(result.code);
  // Without Linux libc the filesystem factory reports unavailable before the key is checked.
  if (result.code === 23) expect(result.stderr).toContain("workspace filesystem:");
  else expect(result.stderr).toBe("");
});

// Kills: treating a synchronous throw as Bun exit 1 instead of dependency unavailable.
test("a synchronous throw exits dependency unavailable", async () => {
  expect(await invoke(core, ["__cell-helper", "1", "dependency", "throw"])).toEqual({
    code: 6,
    stdout: "",
    stderr: "",
  });
});

// Kills: not awaiting a workspace main rejection or aliasing the marker-present exit.
test("a rejection exits workspace unavailable", async () => {
  expect(await invoke(core, ["__cell-helper", "1", "workspace", "reject"])).toEqual({
    code: 23,
    stdout: "",
    stderr: "",
  });
});

async function invokeReal(
  kind: string,
  action: string,
  args: readonly string[],
): ReturnType<typeof invoke> {
  const root = await mkdtemp(join(tmpdir(), "cell-helper-entry-"));
  try {
    return await invoke(host, ["__cell-helper", "1", kind, action, join(root, "absent"), ...args]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// Kills: not routing verify to the real dependency main.
test("dispatcher routes to the real dependency helper", async () => {
  const { code, stdout } = await invokeReal("dependency", "verify", []);
  expect([5, 6]).toContain(code);
  expect(stdout).toBe("");
});

// Kills: running host main or treating an absent workspace as an existing pending marker.
test("dispatcher routes to the real workspace helper", async () => {
  const { code, stdout, stderr } = await invokeReal("workspace", "pending", [key]);
  expect([3, 20, 21, 22, 23, 25]).toContain(code);
  expect(stdout).toBe("");
  // macOS lacks the Linux libc symbols and reports a filesystem diagnostic; Linux exits silently.
  expect(stderr === "" || stderr.startsWith("workspace filesystem:")).toBe(true);
});
