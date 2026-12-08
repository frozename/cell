import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { run } from "../scripts/run.js";
import { RULES, scanBytes, scanText } from "../scripts/secret-scan.js";
import { ROOT } from "./repo.js";

// Sentinels are assembled at runtime so this file never contains a credential shape.
function sentinel(prefix: string, body: string): string {
  return `${prefix}${body}`;
}

const BODY_36 = "5z7Kp3Ld9Qx2Vm8Ns6Bc4Rf0Tj1Ha9Yu8We2";

// Kills: dropping a rule from RULES (each id must stay covered by a positive control).
test("every rule has a positive control", () => {
  const controls: Record<string, string> = {
    "anthropic-api-key": sentinel("sk-ant-", BODY_36),
    "aws-access-key-id": sentinel("AKIA", "Q2VM8NS6BC4RF0TJ"),
    "github-token": sentinel("ghp_", BODY_36),
    "llamactl-agent-token": sentinel("ll_agt_", BODY_36),
    "openai-api-key": sentinel("sk-proj-", `${BODY_36}${BODY_36}`),
    "private-key": sentinel("-----BEGIN RSA ", "PRIVATE KEY-----"),
    "slack-token": sentinel("xoxb-", "1234567890-abcdef"),
  };
  expect(Object.keys(controls).sort()).toEqual(RULES.map((rule) => rule.id).sort());
  for (const [id, value] of Object.entries(controls)) {
    expect(scanText(`token = "${value}"`, "f").map((finding) => finding.rule)).toContain(id);
  }
});

// Kills: findings that echo the matched credential back into logs.
test("findings never contain the matched text", () => {
  const value = sentinel("ghp_", BODY_36);
  const findings = scanText(`a\nb = "${value}"\n`, "config.txt");
  expect(findings).toEqual([{ file: "config.txt", line: 2, rule: "github-token" }]);
  expect(JSON.stringify(findings)).not.toContain(value);
});

// Kills: an over-broad pattern that flags ordinary prose or short ids.
test("ordinary text is clean", () => {
  expect(scanText("sk-short ghp_short AKIA ll_agt_x", "f")).toEqual([]);
});

// Kills: binary files decoded and scanned (false positives, slow scans).
test("binary content is skipped", () => {
  const bytes = new TextEncoder().encode(`\0${sentinel("ghp_", BODY_36)}`);
  expect(scanBytes(bytes, "blob.bin")).toEqual([]);
});

async function scanExit(cwd: string): Promise<number> {
  const proc = Bun.spawn([process.execPath, join(ROOT, "scripts/secret-scan.ts")], {
    cwd,
    stdout: "ignore",
    stderr: "ignore",
  });
  return await proc.exited;
}

// Kills: the working-tree scan reading only tracked files, so a new file escapes until it is added.
test("the working-tree scan covers untracked files and skips ignored ones", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cell-secret-scan-"));
  try {
    expect((await run(["git", "init", "-q"], dir)).code).toBe(0);
    await writeFile(join(dir, ".gitignore"), "ignored.txt\n");
    await writeFile(join(dir, "ignored.txt"), `token = "${sentinel("ghp_", BODY_36)}"\n`);
    expect(await scanExit(dir)).toBe(0);
    await writeFile(join(dir, "new.txt"), `token = "${sentinel("ghp_", BODY_36)}"\n`);
    expect(await scanExit(dir)).toBe(1);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});
