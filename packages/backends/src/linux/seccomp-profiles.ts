import type { SandboxKind } from "@cell/contract";

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { SECCOMP_PROFILE_DOCUMENTS } from "../seccomp-fixtures.js";
import { confinedIO } from "./dependency-cache.js";

/**
 * The seccomp profiles the backend ships. Each is the default profile of containers/common
 * 0.57.4, resolved for a unit that holds no capability, and allows nothing that baseline
 * refuses; every rule that differs from it says why in its `comment`, and
 * `fixtures/seccomp/NOTICE` lists the changes. Both refuse the kernel keyring and new user
 * namespaces with EPERM: of the keyring calls the baseline allows only keyctl and answers
 * add_key and request_key with ENOSYS. `check-build` also refuses to trace another process or
 * touch its memory; `terminal` keeps that for debuggers.
 */
export type SeccompProfileName = keyof typeof SECCOMP_PROFILE_DOCUMENTS;

/**
 * Check and build leases run batch commands and get the stricter profile, as does a unit that
 * runs no lease's commands: the probe unit, a dependency fetch unit and a git-in import
 * container. Terminal and scratch leases are interactive.
 */
export function seccompProfileName(kind: SandboxKind | undefined): SeccompProfileName {
  return kind === "terminal" || kind === "scratch" ? "terminal" : "check-build";
}

interface ProfileFile {
  readonly path: string;
  readonly content: string;
}

/**
 * The shipped profiles as files under the backend's state root, where Podman reads the one a
 * create names. A file is named after its content, so two backend versions that share a root
 * never read each other's profile, and a unit's inspection names exactly the profile it runs.
 */
export class SeccompProfiles {
  private readonly root: string;
  private readonly directory: string;
  private readonly files: Readonly<Record<SeccompProfileName, ProfileFile>>;

  constructor(root: string) {
    this.root = root;
    this.directory = join(root, "seccomp");
    const file = (name: SeccompProfileName): ProfileFile => {
      const content = `${JSON.stringify(SECCOMP_PROFILE_DOCUMENTS[name])}\n`;
      const digest = createHash("sha256").update(content).digest("hex").slice(0, 16);
      return { path: join(this.directory, `${name}-${digest}.json`), content };
    };
    this.files = { "check-build": file("check-build"), terminal: file("terminal") };
  }

  path(name: SeccompProfileName): string {
    return this.files[name].path;
  }

  /**
   * Leaves every profile file holding exactly the shipped profile. It runs before each create
   * that names one, so a file that was lost or altered is put back before Podman reads it. A
   * profile is written whole under another name and renamed into place: Podman never reads a
   * partial one. The confined I/O boundary words its refusal for the dependency cache, but it
   * cannot refuse here: the backend's settings already reject a state root it would not accept.
   */
  async ensure(): Promise<void> {
    await confinedIO(this.root, this.directory, mkdir, { recursive: true, mode: 0o700 });
    for (const { path, content } of Object.values(this.files)) {
      const current = await confinedIO(this.root, path, readFile, "utf8").catch(() => undefined);
      if (current === content) continue;
      const temporary = `${path}.${randomUUID()}.tmp`;
      await confinedIO(this.root, temporary, writeFile, content, { mode: 0o600, flag: "wx" });
      await confinedIO(this.root, temporary, rename, path);
    }
  }
}
