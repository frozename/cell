import { expect } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readSlotProjectAttrs, readSlotProjectQuota } from "#linux-backend";

import { linuxHost, realPodmanTest } from "./preflight.js";

// The slot reader needs no container runtime: it reads the kernel's project xattr through
// `lsattr` and the filesystem's `statfs`, so the gate is Linux itself and every other host
// skips. The kernel refuses to change a project id or the inherit flag outside the init user
// namespace, so a rootless host can only exercise the read and refusal paths: a fresh directory
// reports no project, and a slot configured for a project must refuse. The kernel-level
// provisioning of a slot this test could accept needs a privileged host and a quota filesystem,
// which the unit tests cover with real-format fixtures instead.
const test = realPodmanTest(linuxHost());

// Kills: a real directory without a project read as carrying one, or an unprovisioned slot
// accepted as limited.
test("real slot attributes and limits read rootlessly and refuse an unprovisioned slot", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-slot-real-"));
  try {
    await mkdir(join(root, "workspace"), { recursive: true });
    const attrs = await readSlotProjectAttrs(root);
    if (attrs !== undefined) {
      // A rootless host cannot assign a project id or the inherit flag, so a directory the
      // backend never saw provisioned reports the untagged state: the real `lsattr -p -d` output
      // parses to project 0 with no inheritance. A filesystem without the project xattr reports
      // nothing at all, which the refusal below covers just the same.
      expect(attrs.projectId).toBe(0);
      expect(attrs.projectInherit).toBe(false);
    }
    // Whatever the filesystem reports, a slot configured for project 101 refuses: the directory
    // carries neither that project nor a readable hard limit for it.
    expect(await readSlotProjectQuota(root, 101)).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
