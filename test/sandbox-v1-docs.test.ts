import { expect, test } from "bun:test";
import { join } from "node:path";

import { ROOT } from "./repo.js";

const contract = Bun.file(join(ROOT, "docs/contracts/sandbox-v1.md"));
const adr = Bun.file(join(ROOT, "docs/adr/0006-close-node-service-contract.md"));
const architecture = Bun.file(join(ROOT, "docs/architecture.md"));
const product = Bun.file(join(ROOT, "docs/product.md"));
const profileName = "llamactl-placement-v1.md";

// Kills: assigning mandatory node-service checks to a service with no package or embedder owner.
test("ADR 0006 separates node enforcement from embedder transport", async () => {
  const [decision, layers, rules] = await Promise.all([
    adr.text(),
    architecture.text(),
    product.text(),
  ]);
  expect(decision).toContain("`@cell/node` provides transport-agnostic node-service handlers");
  expect(decision).toContain("public entry points of `@cell/executor`");
  expect(decision).toContain("The embedder owns the tRPC and SSH transports");
  expect(layers).toMatch(/`@cell\/node` \(planned\)\s+\| contract, executor, backends/);
  expect(rules).toContain("composes `@cell/node`");
});

// Kills: moving the profile without its contract link, or making its placement knobs normative in sandbox v1 again.
test("llamactl placement is versioned separately from sandbox v1", async () => {
  const source = await contract.text();
  expect(source).toContain(`(../embedders/${profileName})`);
  expect(source).toContain("The fleet layer owns offer order");
  for (const rule of [
    "in the offer order",
    "counts as one",
    "60 s from observation",
    "re-placement flag",
    "flag-gated replacement",
    "placement.retryAfterExec",
  ]) {
    expect({ rule, inContract: source.includes(rule) }).toEqual({ rule, inContract: false });
  }
  expect(await Bun.file(join(ROOT, "docs/contracts", profileName)).exists()).toBe(false);
  const profile = await Bun.file(join(ROOT, "docs/embedders", profileName)).text();
  expect(profile).toContain("versioned independently of the sandbox contract");
  expect(profile).toContain("first JSON line on the SSH data-plane stdin");
  expect(profile).toContain("`placement.retryAfterExec`");
  expect(profile).toContain("retry execution at most once");
});

// Kills: evaluating a symlink's name rather than its resolved file, or leaving stale denied files for GC.
test("sync screens resolved files and removes stale denied files before readiness", async () => {
  const source = await contract.text();
  expect(
    source.includes("basename of the resolved regular-file entry, including through links"),
  ).toBe(true);
  expect(source.includes("`remove` must include stale denied regular files")).toBe(true);
  expect(source.includes("must not become ready until those files have been removed")).toBe(true);
});

// Kills: applying third-party issuance skew to a node-minted exec token or accepting overlong control claims.
test("control verification and exec-token verification have separate clock rules", async () => {
  const source = await contract.text();
  const control = source
    .split("### 3.2 Client credential")[1]
    ?.split("### 3.3 Lease procedures")[0];
  const exec = source.split("### 3.5 Lease-bound `execToken`")[1]?.split("## 4. Data plane")[0];
  expect(control).toContain("require `0 < exp - iat <= 900`, `iat <= now + 30` and `now < exp`");
  expect(exec).toContain("The node sets `iat`");
  expect(exec).toContain("require `iat <= now`");
  expect(exec).not.toContain("issuer");
  expect(exec).not.toContain("now + 30");
});

// Kills: retaining any old refusal name in the normative draft or omitting the enum delta in the ADR.
test("wire refusal names identify the admission dimension", async () => {
  const [source, decision] = await Promise.all([contract.text(), adr.text()]);
  for (const name of ["PoolMemoryExhausted", "CpuQuotaExhausted", "HostMemoryHeadroomLow"]) {
    expect(source).toContain(`| "${name}"`);
    expect(source).toContain(`\`${name}\` when`);
    expect(decision).toContain(`\`${name}\``);
  }
  expect(source).not.toMatch(/PoolExhausted|CpuSlotsExhausted|NoMemoryHeadroom/);
  expect(source).toContain("`pool.slots.used` counts active leases");
});

// Kills: treating SSE metadata as lease events, wrapping the tracked JSON body twice, or classifying the wrong error field.
test("tracked SSE distinguishes its wire framing from the library envelope", async () => {
  const source = await contract.text();
  for (const event of ["message", "connected", "ping", "return", "serialized-error"]) {
    expect(source).toContain(`| \`${event}\``);
  }
  expect(source).toContain("`{ id, data: SandboxEvent }`");
  expect(source).toContain("`restore-id` is not a wire event");
  expect(source).toContain("classify `data.code` in the decoded error shape");
});

// Kills: permitting SSH option-shaped fields or accepting protocol-looking refusal text as display output.
test("SSH targets and refusal display text have explicit safe grammars", async () => {
  const source = await contract.text();
  const controlPlane = source
    .split("## 3. Control plane")[1]
    ?.split("### 3.1 Classes and limits")[0];
  expect(source).toContain("`ssh.host` is at most 253 ASCII bytes");
  expect(source).toContain("a bracketed IPv6 literal");
  expect(source).toContain("`[A-Za-z0-9_][A-Za-z0-9_-]{0,127}`");
  expect(source).toContain("construct the SSH argument vector");
  expect(controlPlane).toContain(
    "Neither refusal `detail` nor data-plane ERR `message` may start with `llamactl sandbox: `, `sandbox-exec: `, `testhost-run: ` or `testhost-exec: `.",
  );
});

// Kills: skipping checkout validation, rejecting a whole directory listing for a denied entry, or silently ignoring protected allowlist paths.
test("checkout, file access, and source enumeration enforce their own boundary", async () => {
  const source = await contract.text();
  expect(source).toContain(
    "Apply section 4.2's link and resolved-basename deny rules to the checkout",
  );
  expect(source).toContain(
    "omit denied entries from the results rather than rejecting the operation",
  );
  expect(source).toContain(
    "An explicit untracked allowlist path at or below a protected path is `client_error`",
  );
  expect(source).toContain("`*.ppk`");
  expect(source).toContain("(?:AKIA|ASIA)");
  expect(source).toContain("-----BEGIN PGP PRIVATE KEY BLOCK-----");
  expect(source).toContain("AGE-SECRET-KEY-");
  expect(source).toContain("`bunfig.toml` is deliberately excluded from the filename deny-list");
});

// Kills: leaving the OOM event to the client or losing the CLI's authoritative exit-137 handling.
test("the node emits OOM events while the CLI preserves the result", async () => {
  const source = await contract.text();
  const leases = source.split("### 3.3 Lease procedures")[1]?.split("### 3.4 Refusal reasons")[0];
  const verdict = source.split("Failure to verdict summary:")[1]?.split("### 5.1")[0];
  expect(leases).toContain("Emit `oom` for a node-confirmed out-of-memory kill");
  expect(verdict).not.toContain("`oom` event");
  expect(verdict).toContain("Preserve an authoritative OOM child result of 137");
});
