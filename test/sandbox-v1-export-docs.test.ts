import { expect, test } from "bun:test";
import { join } from "node:path";

import { ROOT } from "./repo.js";

const contract = Bun.file(join(ROOT, "docs/contracts/sandbox-v1.md"));

/** The text between a heading and the next heading of the same level or higher. */
async function section(heading: string, next: string): Promise<string> {
  const source = await contract.text();
  return source.split(heading)[1]?.split(next)[0] ?? "";
}

// Kills: describing export as granted to no kind, or leaving the default and the enabling act unnamed.
test("section 10 names check as eligible and the class flag as the off mechanism", async () => {
  const intro = await section("## 10. Result export", "### 10.1");
  expect(intro).toContain("`check` is the only kind eligible for them");
  expect(intro).toContain("no class sets `export: true`");
  expect(intro).toContain("`SandboxClass.export` defaults to `false`");
  const conformance = await section("### 10.5 Conformance", "### 10.6");
  expect(conformance).toContain(
    "`check` is the only kind eligible for the export verbs and that no class grants them by default",
  );
  expect(conformance).toContain("no built-in class, fixture or default configuration sets it");
  expect(conformance).toContain("per class");
  expect(conformance).toContain("on a node running the v1 draft");
  expect(conformance).toContain("signs off on that class");
  expect(conformance).not.toContain("no kind grants");
});

// Kills: dropping the section 10 markers from the section 3 control-plane types and grants.
test("section 3 carries the default-off export fields with section 10 references", async () => {
  const classes = await section("### 3.1 Classes and limits", "### 3.2");
  expect(classes).toContain(
    "export?: boolean; // section 10; default false, kind check only, set by no shipped class",
  );
  expect(classes).toContain("A class may set `export` to `true` only for `check`");
  const procedures = await section("### 3.3 Lease procedures", "### 3.4");
  expect(procedures).toContain("outputs?: ExportOutputs; // section 10.1");
  expect(procedures).toContain("`outputs` is the section 10 export declaration");
  const token = await section("### 3.5 Lease-bound `execToken`", "## 4. Data plane");
  expect(token).toContain(
    "`export-plan` and `export-read` additionally require kind `check` and a class that sets `export: true`",
  );
  expect(token).toContain("checked against the node's current class catalogue on each call");
});

// Kills: leaving the export verbs out of the section 4 verb type, header bounds, kind table,
// transfer cap or error pointer.
test("section 4 lists the export verbs wherever section 10 relies on it", async () => {
  const dataPlane = await section("## 4. Data plane (protocol v3)", "### 4.1");
  expect(dataPlane).toContain('| "export-plan" // section 10, off by default');
  expect(dataPlane).toContain('| "export-read"; // section 10, off by default');
  expect(dataPlane).toContain("`sync-out`, `gc` and `export-plan` is at most 65536 bytes");
  expect(dataPlane).toContain("An `export-read` header uses the general bound");
  expect(dataPlane).toContain("`sync-out` and `export-read` bodies");
  expect(dataPlane).toContain("`git-in`, `sync-out` and `export-read` are nonnegative integers");
  expect(dataPlane).toMatch(
    /\| `check` +\| `sync-plan`, `sync-apply`, `prepare` \| `export-plan`, `export-read` \(class opt-in, section 10\) \|/,
  );
  expect(dataPlane).toContain("| `build`, `eval`, `macos-ui`");
  const errors = await section("### 4.7 Errors, refusal and result precedence", "## 5.");
  expect(errors).toContain("and the class export grant for `export-plan` and `export-read`");
  expect(errors).toContain("`export-plan` and `export-read` add the rows of section 10.4");
});

// Kills: omitting the export confinement, network and per-call re-check from the security invariants.
test("section 6 states the export invariants", async () => {
  const invariants = await section("## 6. Security invariants", "## 7.");
  const item = invariants.split("11. **Result export is read-only")[1] ?? "";
  expect(item).toContain("reserved `.cell-export/` directory");
  expect(item).toContain("never writes the workspace");
  expect(item).toContain("adds no network path");
  expect(item).toContain(
    "re-checks the class export grant on every `export-plan` and `export-read` call",
  );
});

// Kills: leaving section 10.4 ambiguous about grouped conditions, or naming ExportTooLarge a wire code.
test("section 10.4 states that refusal conditions are grouped", async () => {
  const errors = await section("### 10.4 Errors", "### 10.5");
  expect(errors).toContain("it is the `over-cap` condition and maps to `quota`");
  expect(errors).toContain("Rows group conditions that share a code");
  for (const condition of [
    "symlink-escape",
    "hardlink",
    "credential-content",
    "busy",
    "over-cap",
  ]) {
    expect(errors).toContain(`\`${condition}\``);
  }
});

// Kills: dropping the operator audit of export declarations and calls, or letting it log contents.
test("section 10.6 describes the export audit in operator terms", async () => {
  const audit = (await contract.text()).split("### 10.6 Operator audit")[1] ?? "";
  expect(audit).toContain("At acquire");
  expect(audit).toContain("one export entry");
  expect(audit).toContain("the tar digest");
  expect(audit).toContain("never records file contents, file paths or credentials");
});
