import { afterAll, beforeAll, expect } from "bun:test";
import { join } from "node:path";

import { installedProfile, type ProfileName, shippedProfile } from "../linux/seccomp-model.js";
import { createBackendFixture, image, limits, podman, root } from "./backend-fixture.js";
import { realPodmanGate } from "./preflight.js";

const imageName = "localhost/cell-linux-sandbox";

// The CI job builds the pinned sandbox image, which carries Bun, into the shared store.
async function sandboxImage(): Promise<string> {
  const refs: unknown = JSON.parse(
    await podman(["image", "inspect", "--format", "{{json .RepoDigests}}", imageName + ":ci"]),
  );
  const list: readonly unknown[] = Array.isArray(refs) ? refs : [];
  const ref = list.find(
    (value: unknown) => typeof value === "string" && value.startsWith(imageName + "@sha256:"),
  );
  if (typeof ref !== "string") throw new Error("Missing local sandbox image digest");
  return ref;
}

const sandbox = (await realPodmanGate()) ? await sandboxImage() : image;
// Both fixtures share the suite's state root and are used one after the other: the plain one
// releases its lease before the profiled one creates any.
const plain = await createBackendFixture();
const profiled = await createBackendFixture({
  seccompProfiles: true,
  ociRuntime: "crun",
  imageAllowlist: [image, sandbox],
});
const { test } = profiled;
type Fixture = typeof profiled;

beforeAll(async () => {
  await plain.setup();
  await profiled.setup();
}, 120_000);
afterAll(async () => {
  await plain.cleanup();
  await profiled.cleanup();
}, 120_000);

/**
 * Makes each call directly, in a child of its own, and prints `name=ok` or `name=<errno>`. The
 * namespace flag is CLONE_NEWUSER; 17 is SIGCHLD, 0x400 CLONE_FILES, and -3 and -2 the session
 * and process keyrings. The redis image carries perl on both CI architectures.
 */
const SYSCALLS = String.raw`
$| = 1;
use POSIX ();
my $arm = (POSIX::uname())[4] eq "aarch64";
my %nr = $arm
  ? (unshare => 97, clone => 220, keyctl => 219, add_key => 217, request_key => 218,
     ptrace => 117, setns => 268, clone3 => 435)
  : (unshare => 272, clone => 56, keyctl => 250, add_key => 248, request_key => 249,
     ptrace => 101, setns => 308, clone3 => 435);
my %calls = (
  unshare_newuser => sub { syscall($nr{unshare}, 0x10000000) },
  unshare_files => sub { syscall($nr{unshare}, 0x400) },
  clone_newuser => sub {
    my $r = syscall($nr{clone}, 0x10000000 | 17, 0, 0, 0, 0); POSIX::_exit(0) if $r == 0; $r },
  clone_plain => sub {
    my $r = syscall($nr{clone}, 17, 0, 0, 0, 0); POSIX::_exit(0) if $r == 0; $r },
  clone3 => sub { syscall($nr{clone3}, 0, 0) },
  setns => sub { syscall($nr{setns}, -1, 0) },
  keyctl => sub { syscall($nr{keyctl}, 0, -3, 0) },
  add_key => sub {
    my ($t, $d, $p) = ("user", "cell-probe", "x"); syscall($nr{add_key}, $t, $d, $p, 1, -2) },
  request_key => sub {
    my ($t, $d) = ("user", "cell-absent"); syscall($nr{request_key}, $t, $d, 0, 0) },
  ptrace_traceme => sub { syscall($nr{ptrace}, 0, 0, 0, 0) },
);
for my $name (sort keys %calls) {
  my $pid = fork();
  if ($pid == 0) {
    $! = 0;
    my $r = $calls{$name}->();
    print "$name=", ($r == -1 ? $! + 0 : "ok"), "\n";
    POSIX::_exit(0);
  }
  waitpid($pid, 0);
}
`;

const EPERM = "1";
const ENOSYS = "38";

async function run(
  fixture: Fixture,
  leaseId: string,
  argv: readonly [string, ...string[]],
): Promise<string> {
  const result = await fixture.backend.execUnit({
    leaseId,
    execId: `seccomp-${crypto.randomUUID()}`,
    argv,
    cwd: ".",
    env: {},
    stdin: null,
    limits: { ...limits, timeoutS: 25, outputMaxBytes: 4096 },
    signal: new AbortController().signal,
  });
  const stdout = new TextDecoder().decode(result.stdout);
  if (result.code !== 0)
    throw new Error(`exec failed (${String(result.code)}): ${stdout.slice(0, 512)}`);
  return stdout;
}

async function syscalls(fixture: Fixture, leaseId: string): Promise<Record<string, string>> {
  const output = await run(fixture, leaseId, ["perl", "-e", SYSCALLS]);
  return Object.fromEntries(
    output
      .trim()
      .split("\n")
      .map((line) => line.split("=")),
  ) as Record<string, string>;
}

/** What Podman recorded for a lease's unit: its security options and its OCI runtime. */
async function recorded(leaseId: string): Promise<{ securityOpt: unknown; runtime: unknown }> {
  const format = '{"securityOpt":{{json .HostConfig.SecurityOpt}},"runtime":{{json .OCIRuntime}}}';
  return JSON.parse(await podman(["inspect", "--format", format, `cell-${leaseId}`])) as {
    securityOpt: unknown;
    runtime: unknown;
  };
}

async function profileOption(name: ProfileName): Promise<string> {
  const { digest } = installedProfile(await shippedProfile(name));
  return `seccomp=${join(root, "seccomp", `${name}-${digest}.json`)}`;
}

/** The calls both shipped profiles refuse, and how; the remaining calls of the script must work. */
const DENIED = {
  add_key: EPERM,
  clone3: ENOSYS,
  clone_newuser: EPERM,
  keyctl: EPERM,
  request_key: EPERM,
  setns: EPERM,
  unshare_newuser: EPERM,
  clone_plain: "ok",
  unshare_files: "ok",
};

// Kills: turning the profile on for a backend that was not given the option. With it off a unit
// carries no seccomp option and runs under the host's default profile, which on the CI host is
// the baseline the shipped profiles derive from: keyctl works, and add_key and request_key get
// that profile's ENOSYS. Of the three keyring calls the option therefore takes away only keyctl;
// for the other two it changes the errno.
test("with the option off a lease keeps the host's default profile", async () => {
  const lease = "seccomp-off";
  try {
    await plain.startLease(lease, "check");
    expect((await recorded(lease)).securityOpt).toEqual(["no-new-privileges"]);
    expect(await syscalls(plain, lease)).toMatchObject({
      keyctl: "ok",
      add_key: ENOSYS,
      request_key: ENOSYS,
      clone_plain: "ok",
    });
  } finally {
    await plain.cleanup();
    plain.leases.clear();
  }
}, 120_000);

// Kills: a check lease that can create a user namespace, reach the kernel keyring, join another
// namespace or trace a process; a denial answered with anything but EPERM; a profile that also
// breaks ordinary process creation; or a unit created under another profile or runtime.
test("a check lease is refused user namespaces, the keyring and tracing with EPERM", async () => {
  const lease = "seccomp-check";
  await profiled.startLease(lease, "check");
  expect(await syscalls(profiled, lease)).toEqual({ ...DENIED, ptrace_traceme: EPERM });
  expect(await recorded(lease)).toEqual({
    securityOpt: ["no-new-privileges", await profileOption("check-build")],
    runtime: "crun",
  });
}, 120_000);

// Kills: a terminal lease left on the check profile, where a debugger cannot trace, or one that
// escapes the denials every lease kind shares.
test("a terminal lease gets the same denials and may still trace", async () => {
  const lease = "seccomp-terminal";
  await profiled.startLease(lease, "terminal");
  expect(await syscalls(profiled, lease)).toEqual({ ...DENIED, ptrace_traceme: "ok" });
  expect((await recorded(lease)).securityOpt).toEqual([
    "no-new-privileges",
    await profileOption("terminal"),
  ]);
}, 120_000);

const WORKLOAD = [
  'const child = Bun.spawn(["/bin/sh", "-c", "printf spawned"]);',
  "const spawned = await new Response(child.stdout).text();",
  'if ((await child.exited) !== 0) throw new Error("the spawned shell failed");',
  'const source = new Blob(["postMessage(40 + 2)"], { type: "application/javascript" });',
  "const worker = new Worker(URL.createObjectURL(source));",
  "worker.onmessage = (event) => { console.log(spawned, event.data); worker.terminate(); };",
].join("\n");

// Kills: a profile under which the runtime the sandbox image ships cannot start, spawn a process
// or start a thread: clone3 is answered ENOSYS so that libc falls back to clone, and a profile
// that answered it EPERM, or refused clone outright, would break every one of these.
test("Bun starts, spawns and threads under the strictest profile", async () => {
  const lease = "seccomp-bun";
  profiled.leases.add(lease);
  await profiled.backend.createUnit({ leaseId: lease, kind: "check", limits, image: sandbox });
  await profiled.backend.startUnit(lease);
  expect(await run(profiled, lease, ["bun", "-e", WORKLOAD])).toBe("spawned 42\n");
}, 120_000);
