import { EXIT_TABLE, maxExecTokenLength } from "@cell/contract";
import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { ROOT } from "./repo.js";

const contract = Bun.file(join(ROOT, "docs/contracts/sandbox-v1.md"));
const adr = Bun.file(join(ROOT, "docs/adr/0006-close-node-service-contract.md"));
const adr3 = Bun.file(join(ROOT, "docs/adr/0003-darwin-native-runs-check-and-build-only.md"));
const adr4 = Bun.file(join(ROOT, "docs/adr/0004-bind-sandbox-credentials.md"));
const adr5 = Bun.file(join(ROOT, "docs/adr/0005-fix-v1-framing-and-isolation-baseline.md"));
const architecture = Bun.file(join(ROOT, "docs/architecture.md"));
const agents = Bun.file(join(ROOT, "AGENTS.md"));
const product = Bun.file(join(ROOT, "docs/product.md"));
const adr13Name = "0013-fold-result-export-into-the-unpublished-v1-contract.md";
const adr13 = Bun.file(join(ROOT, "docs/adr", adr13Name));
const adr13Link = `[ADR 0013](../adr/${adr13Name})`;
const adr8 = Bun.file(join(ROOT, "docs/adr/0008-result-export-declared-output-files.md"));
const contractsReadme = Bun.file(join(ROOT, "docs/contracts/README.md"));
const profileName = "llamactl-placement-v1.md";
const profile = Bun.file(join(ROOT, "docs/embedders", profileName));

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
  expect(layers).toMatch(/`@cell\/node`\s+\| contract, executor, backends/);
  expect(layers).toContain(
    "`@cell/contract` and the public entry points of `@cell/executor` and `@cell/backends`",
  );
  expect(rules).toContain("composes `@cell/node`");
});

// Kills: letting the embedder decide admission or using a single measurement for a queued request.
test("admission re-evaluates fresh measurements against node-owned thresholds", async () => {
  const [decision, source, layers, rules] = await Promise.all([
    adr.text(),
    contract.text(),
    architecture.text(),
    product.text(),
  ]);
  for (const doc of [decision, source, layers, rules]) {
    expect(doc).toContain("acquire queue, priority-pending state and re-evaluation loop");
    expect(doc).toContain("on every admission evaluation");
    expect(doc).toContain("load1, host memory available, swap percentage and guard band");
    expect(doc).toContain("thresholds, including the configured host memory reserve");
  }
});

// Kills: granting a node-local identity access to control signing keys or omitting the standalone exception.
test("control signing-key custody is separated from the node and its transports", async () => {
  const [decision, source] = await Promise.all([adr.text(), contract.text()]);
  const custody = source.split("5. **Sandboxes never see")[1]?.split("6. **Workspace")[0];
  for (const doc of [decision, custody]) {
    expect(doc).toContain(
      "never readable by the node service identity or the embedder's node-local transport identities",
    );
    expect(doc).toContain("issuing authority is separate from the node-local embedder role");
    expect(doc).toContain("standalone single-host deployment cannot provide this separation");
  }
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
  const placement = await profile.text();
  expect(placement).toContain("versioned independently of the sandbox contract");
  expect(placement).toContain("first JSON line on the SSH data-plane stdin");
  expect(placement).toContain("`placement.retryAfterExec`");
  expect(placement).toContain("retry execution at most once");
});

// Kills: reporting KindNotOffered when every candidate was skipped due to a down mark.
test("placement exhaustion preserves the most recent applicable down reason", async () => {
  const placement = await profile.text();
  expect(placement).toContain("If all candidates were skipped because they were marked down");
  expect(placement).toContain("emit the most recent down mark's reason (`ssh` or `transport`)");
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

// Kills: moving the exec token length bound off the documented maximum in either direction.
test("the exec token length bound is the one section 3.5 documents", async () => {
  const exec = (await contract.text()).split("### 3.5 Lease-bound `execToken`")[1] ?? "";
  const documented = /Reject a token longer than (\d+) characters before any MAC work/.exec(exec);
  expect(documented?.[1]).toBe("4096");
  expect(maxExecTokenLength).toBe(Number(documented?.[1]));
});

// Kills: accepting ambiguous claims or letting unverified claims or headers choose the algorithm or issuer.
test("control credentials have strict claims and configured verification", async () => {
  const source = await contract.text();
  const control = source
    .split("### 3.2 Client credential")[1]
    ?.split("### 3.3 Lease procedures")[0];
  expect(control).toContain("Reject unknown or duplicate members");
  expect(control).toContain("`v` other than `1`");
  expect(control).toContain("nonempty list of unique verbs");
  expect(control).toContain("identifiers that do not match the section 3 grammar");
  expect(control).toContain("Unverified `iss` and key ID may only select from configured keys");
  expect(control).toContain("signature algorithm always comes from configuration");
  expect(control).toContain(
    "After signature verification, require `iss` to equal the configured issuer",
  );
  expect(control).toContain(
    "bad signature, claims, time, audience, issuer or node yield tRPC `UNAUTHORIZED`",
  );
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

// Kills: accepting a stale or unknown sandbox-v1 DEFER reason.
test("rc-75 sandbox DEFER fixture reasons match the draft", async () => {
  const [source, decision] = await Promise.all([contract.text(), adr.text()]);
  const refusalType = /type SandboxRefusal =\n([^;]+);/.exec(source)?.[1] ?? "";
  const refusalNames = Array.from(refusalType.matchAll(/\| "([A-Za-z]+)"/g), ([, name]) => name);
  expect(refusalNames).toContain("PoolMemoryExhausted");
  const reasons = new Set([
    ...refusalNames,
    "transport",
    "preempted",
    "client_error",
    "ssh",
    "disabled",
    "repo_not_allowed",
    "toolchain_unsupported",
  ]);
  const exceptions: { id: string; reason: string }[] = [];
  // The frozen legacy testhost markers are not sandbox-v1 DEFER lines.
  const marker = /^llamactl sandbox: DEFER (.*)$/gm;
  for (const row of EXIT_TABLE.filter(({ rc }) => rc === 75)) {
    const lineReasons = Array.from(
      (row.stdout_or_stderr_line ?? "").matchAll(marker),
      ([, reason = ""]) => reason,
    );
    const textReasons = Array.from(row.text.matchAll(marker), ([, reason = ""]) => reason);
    expect({ id: row.id, reasons: textReasons }).toEqual({ id: row.id, reasons: lineReasons });
    for (const reason of lineReasons) {
      expect(row.penumbra_verdict.reason).toBe(`defer:${reason}`);
      if (!reasons.has(reason)) {
        exceptions.push({ id: row.id, reason });
      }
    }
  }
  expect(exceptions).toEqual([]);
  const followUp = decision.split("### Fixture follow-up")[1]?.split("\n### ")[0];
  expect(followUp).toContain("`v1-defer-pool`");
  expect(followUp).toContain("`PoolExhausted` to `PoolMemoryExhausted`");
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
  expect(source).toContain("the string member, not the top-level numeric `code`");
  expect(source).toContain(
    "The handler must end the subscription with `return` no later than credential expiry",
  );
  expect(source).toContain("reconnect with a fresh credential and its `lastEventId`");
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
  expect(source).toContain("strip the brackets for the SSH destination argument");
  expect(source).toContain("same host and port for host-key pinning");
  expect(controlPlane).toContain(
    "Neither refusal `detail` nor data-plane ERR `message` may start with `llamactl sandbox: `, `sandbox-exec: `, `testhost-run: ` or `testhost-exec: `.",
  );
});

// Kills: trusting a caller-provided SSH identity or interpolating raw identifiers into node-local paths or commands.
test("the node trusts forced-command identity and encodes request identifiers before reuse", async () => {
  const source = await contract.text();
  expect(source).toContain("runs as the dedicated data-plane account");
  expect(source).toContain("a local channel restricted to that account");
  expect(source).toContain("The node service takes the client ID from that trusted configuration");
  expect(source).toContain("must not use client-supplied identifiers");
  expect(source).toContain(
    "as filesystem path components, shell text or option strings unless encoded or hashed first",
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
  for (const pattern of [
    ".git-credentials",
    ".pgpass",
    ".pypirc",
    ".dockercfg",
    "*.p12",
    "*.pfx",
  ]) {
    expect(source).toContain(`\`${pattern}\``);
  }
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

// Kills: describing the shipped @cell/node package as planned or not yet available.
test("docs describe the shipped @cell/node as current, not planned", async () => {
  for (const file of ["README.md", "AGENTS.md", "docs/product.md", "docs/architecture.md"]) {
    const text = await Bun.file(join(ROOT, file)).text();
    const offenders = text
      .split(/(?<=[.!?])\s+|\n/)
      .map((sentence) => sentence.trim())
      .filter((sentence) => sentence.includes("@cell/node") && /\bplanned\b/i.test(sentence));
    expect({ file, offenders }).toEqual({ file, offenders: [] });
  }
  expect(await product.text()).not.toContain("`@cell/node` once available");
});

// Kills: adding a package or top-level directory without listing it in the contributor layout.
test("AGENTS.md layout lists every package and top-level tool directory", async () => {
  const text = await agents.text();
  const section = text.split("## Layout")[1]?.split("## Commands")[0] ?? "";
  const layout = section.split("```")[1] ?? "";
  const entries = await readdir(join(ROOT, "packages"), { withFileTypes: true });
  const names = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const name of names) {
    expect(layout).toContain(`${name}/`);
  }
  expect(layout).toContain("examples/");
  expect(layout).toContain("images/");
  const nodeLine = layout.split("\n").find((line) => line.includes("node/")) ?? "";
  expect(nodeLine).toMatch(/node\/.*depends on: contract, executor, backends/);
});

// Kills: claiming CI tests a macOS Seatbelt backend that only probes unavailable.
test("AGENTS.md does not claim an unimplemented Seatbelt test", async () => {
  expect(await agents.text()).not.toContain("macOS for Seatbelt");
});

// Kills: listing reserved v1 kinds as offered by linux-container.
test("architecture marks reserved v1 kinds in the linux-container row", async () => {
  const text = await architecture.text();
  const row = text.split("\n").find((line) => line.startsWith("| `linux-container`")) ?? "";
  expect(row).toContain("reserved");
  for (const kind of ["eval", "service", "agent"]) {
    expect(row).toContain(kind);
  }
});

// Kills: leaving an accepted decision marked proposed, dropping the supersession link ADR 0001 requires, or implying the standalone custody exception is implemented.
test("ADRs 0004-0006 are accepted and record 0003's partial supersession", async () => {
  const [adr3Text, adr4Text, adr5Text, adr6Text] = await Promise.all([
    adr3.text(),
    adr4.text(),
    adr5.text(),
    adr.text(),
  ]);
  for (const text of [adr4Text, adr5Text, adr6Text]) {
    expect(text).toMatch(/^- Status: accepted/m);
    expect(text).not.toMatch(/^- Status: proposed/m);
  }
  expect(adr4Text).toContain("- Status: accepted; supersedes 0003 in part");
  expect(adr3Text).toContain("- Status: accepted; superseded in part by 0004");
  const header = adr6Text.split("\n## ")[0] ?? "";
  expect(header).toMatch(/standalone[^\n]*custody exception[^\n]*not implemented/i);
});

// Kills: reopening settled flavour OS questions or letting section 8 grow past the three D1 open items.
test("section 8 keeps at most three open items", async () => {
  const source = await contract.text();
  const section = source.split("## 8. Open issues before publication")[1]?.split("\n## 9.")[0];
  expect(section).toBeDefined();
  expect((section?.match(/^- /gm) ?? []).length).toBeLessThanOrEqual(3);
  expect(section).toContain("cacheKey");
  expect(section).toContain("offer.toolchains");
  expect(section).toContain("darwin-native");
  for (const settled of ["git-in", "install scripts", "AGENTS.md", "fixture"]) {
    expect(section).not.toContain(settled);
  }
});

// Kills: leaving the git-in ref name unspecified, or naming a ref the node does not accept.
test("section 4.5 names the single git-in ref", async () => {
  const source = await contract.text();
  const section = source.split("### 4.5")[1]?.split("### 4.6")[0] ?? "";
  expect(section).toContain("one advertised ref, named exactly `refs/cell/git-in`, at `head`");
  expect(source.split("## 9. Deferred until after production")[1]).not.toContain("`git-in` ref");
});

// Kills: dropping a deferred item or its tracking note from section 9, or losing a settlement note.
test("moved section 8 items stay traceable", async () => {
  const source = await contract.text();
  const deferred = source.split("## 9. Deferred until after production")[1]?.split("\n## 10.")[0];
  for (const item of ["common-verbs", "testhost executor (interpreter)"]) {
    expect(deferred).toContain(item);
  }
  // ADR 0013 settles the pre-publication allowance, so section 9 no longer flags it for sign-off.
  expect(deferred).not.toContain("AGENTS.md");
  expect(source.split("## 2. Versioning rule")[1]?.split("\n## 3.")[0]).toContain(adr13Link);
  expect(source).toContain("outside the node contract");
  expect(source).toContain("supersedes ADR 0003 in part");
});

// Kills: dropping a flavour's sandbox or host OS row, or the offer host-OS rule, from section 3.1.
test("section 3.1 lists sandbox and host OS per flavour", async () => {
  const source = await contract.text();
  const section = source.split("### 3.1")[1]?.split("### 3.2")[0] ?? "";
  for (const flavour of ["linux-container", "darwin-native", "linux-guest", "darwin-vm"]) {
    expect(section).toContain(flavour);
  }
  expect(section).toContain("host OS of every flavour");
});

// Kills: reintroducing a `v1.1` minor level, or dropping the pre-publication allowance from section 2.
test("section 2 folds default-off additions into the unpublished v1 draft", async () => {
  const source = await contract.text();
  const section = source.split("## 2. Versioning rule")[1]?.split("\n## 3.")[0];
  expect(section).toContain("The version string is `v1`.");
  expect(section).toContain("v1 is an unpublished draft.");
  expect(section).toContain("revised in place without a version bump");
  expect(section).toContain("ships off by default");
  expect(section).toContain("Section 10, result export, is part of the v1 draft");
  expect(section).toContain("The contract has no minor level.");
  expect(section).toContain(adr13Link);
  expect(source).not.toContain("v1.1");
  expect(source).not.toContain("DataPlaneVerbV11");
});

// Kills: renaming section 10 without keeping the anchor accepted ADR 0008 links to, or the
// in-document link to it.
test("section 10 is off by default and keeps ADR 0008's anchor", async () => {
  const source = await contract.text();
  expect(source).toContain(
    '<a id="10-result-export-v11-draft-not-in-force"></a>\n\n## 10. Result export (draft, off by default)',
  );
  expect(source).toContain("(#10-result-export-draft-off-by-default)");
  const intro = source.split("## 10. Result export")[1]?.split("### 10.1")[0];
  expect(intro).toContain("under the version string `v1`");
  expect(intro).toContain("no class sets `export: true`");
  expect(intro).toContain(adr13Link);
});

// Kills: leaving the contracts README silent on the pre-publication rule or admitting a minor level.
test("the contracts README states the option B versioning policy", async () => {
  const policy = (await contractsReadme.text()).split("## Versioning policy")[1]?.split("\n## ")[0];
  expect(policy).toContain("Before publication, the draft is revised in place");
  expect(policy).toContain("off by default");
  expect(policy).toContain("There is no minor level");
  expect(policy).toContain("section 10");
  expect(policy).toContain(`(../adr/${adr13Name})`);
});

// Kills: recording a different versioning choice, grant or writer location than the owner chose,
// leaving the accepted decision proposed, dropping the reader and hash from its scope, or omitting
// the partial supersession of ADR 0008 from either status line.
test("ADR 0013 records option B, the class grant and the archive code location", async () => {
  const [text, adr8Text] = await Promise.all([adr13.text(), adr8.text()]);
  expect(text).toContain("- Status: accepted; supersedes 0008 in part");
  expect(text).toMatch(/^- Accepted: \d{4}-\d{2}-\d{2}$/m);
  expect(text).not.toMatch(/^- Status: proposed/m);
  expect(adr8Text).toContain("- Status: accepted; superseded in part by 0013");
  expect(text).toContain("`@cell/contract/untrusted`");
  expect(text).toContain("`readExportTar`");
  expect(text).toContain("streaming SHA-256");
  expect(text).toContain("`CONTRACT_VERSION` stays `v1`");
  expect(text).toContain("`SandboxClass.export`");
  expect(text).toContain("default `false`");
  expect(text).toContain("only for kind `check`");
  expect(text).toContain("Nothing shipped sets it to `true`");
  expect(text).toContain("moves from `@cell/sdk` into `@cell/contract`");
  expect(text).toContain("vendored snapshot");
});
