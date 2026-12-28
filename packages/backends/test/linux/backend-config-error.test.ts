import {
  BackendConfigError,
  type BackendConfigErrorCode,
  backendsForPlatform,
  type LinuxBackendConfiguration,
} from "@cell/backends";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createHelperLauncher, type HelperRuntime } from "#linux-backend";

import { stubRuntime } from "./helper-test-runtime.js";

let root = "";
let executable = "";

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "cell-backend-config-error-")));
  executable = join(root, "host");
  writeFileSync(executable, "host");
  chmodSync(executable, 0o755);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function thrownBy(run: () => void): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

function launch(
  entry: { executable: string; script?: string } | undefined,
  overrides: Partial<HelperRuntime>,
): unknown {
  return thrownBy(() => {
    createHelperLauncher(entry, 2000, { ...stubRuntime(root, executable), ...overrides });
  });
}

function backendOptions(storageIsolation: "report" | "required"): LinuxBackendConfiguration {
  return {
    root,
    workspaceRoot: join(root, "workspaces"),
    dependencyRoot: join(root, "dependencies"),
    imageAllowlist: [],
    podmanPath: join(root, "podman"),
    home: join(root, "podman-home"),
    configHome: join(root, "podman-config"),
    containersConfig: join(root, "containers.conf"),
    serviceUid: 2000,
    serviceGid: 2000,
    identityProvider: () => ({ uid: 2000, gid: 2000 }),
    envAllowlist: [],
    storageIsolation,
  };
}

function expectBackendFailure(
  caught: unknown,
  code: BackendConfigErrorCode,
  message: string,
): void {
  expect(caught).toBeInstanceOf(BackendConfigError);
  if (caught instanceof BackendConfigError) {
    expect(caught.code).toBe(code);
    expect(caught.message).toBe(message);
  }
}

function describeCode(code: BackendConfigErrorCode): string {
  switch (code) {
    case "INVALID_OPTION":
      return "option";
    case "HELPER_DISPATCH_MISSING":
      return "dispatch";
    case "HELPER_ENTRY_MISMATCH":
      return "mismatch";
    case "HELPER_ENTRY_REQUIRED":
      return "required";
    default: {
      const exhaustive: never = code;
      return exhaustive;
    }
  }
}

// Kills: throwing a plain Error or a wrong code for backend option validation.
test("invalid backend options throw INVALID_OPTION", () => {
  const caught = thrownBy(() => {
    backendsForPlatform("linux", {
      ...backendOptions("report"),
      storageIsolation: "bogus" as never,
    });
  });
  expectBackendFailure(caught, "INVALID_OPTION", "storage isolation must be report or required");
});

// Kills: a slot whose directory has the name of an ended process's probe workspace.
test("a workspace slot named like a probe workspace throws INVALID_OPTION", () => {
  const caught = thrownBy(() => {
    backendsForPlatform("linux", {
      ...backendOptions("report"),
      workspaceSlots: ["probe-0", "probe-p1-x"],
    });
  });
  expectBackendFailure(caught, "INVALID_OPTION", "invalid workspace slot name");
  const allowed = { ...backendOptions("report"), workspaceSlots: ["probe-0", "probe-p1"] };
  expect(() => backendsForPlatform("linux", allowed)).not.toThrow();
});

// Kills: leaving helperEntry file validation as a plain error outside the closed backend configuration union.
test("invalid helperEntry files throw INVALID_OPTION", () => {
  const caught = launch({ executable: "host" }, {});
  expectBackendFailure(
    caught,
    "INVALID_OPTION",
    "helperEntry.executable must be an absolute clean path",
  );
});

// Kills: throwing a plain Error, a wrong code or a rewritten message for source mode in a compiled host.
test("source mode in a compiled host throws HELPER_ENTRY_REQUIRED", () => {
  const caught = launch(undefined, { argv0: "bun" });
  expectBackendFailure(
    caught,
    "HELPER_ENTRY_REQUIRED",
    "compiled or bundled host: configure helperEntry",
  );
});

// Kills: throwing a plain Error, a wrong code or a rewritten message when the dispatcher is absent.
test("a host without the helper dispatcher throws HELPER_DISPATCH_MISSING", () => {
  const caught = launch({ executable }, { dispatchInstalled: () => false });
  expectBackendFailure(
    caught,
    "HELPER_DISPATCH_MISSING",
    "helperEntry requires runCellHelperIfRequested in the host entry",
  );
});

// Kills: throwing a plain Error, a wrong code or a rewritten message for an entry that is not the running image.
test("an entry that is not the running image throws HELPER_ENTRY_MISMATCH", () => {
  const caught = launch({ executable }, { execPath: join(root, "other") });
  expectBackendFailure(
    caught,
    "HELPER_ENTRY_MISMATCH",
    "helperEntry does not match the running image",
  );
});

// Kills: leaving dependency cache, registry, fetch or workspace GC backend option validation as plain errors.
test("dependent backend option validation throws INVALID_OPTION", () => {
  const cacheFailure = thrownBy(() => {
    backendsForPlatform("linux", {
      ...backendOptions("report"),
      dependencyCacheRoot: join(root, "workspaces"),
    });
  });
  expectBackendFailure(
    cacheFailure,
    "INVALID_OPTION",
    "Dependency cache root must be confined and separate from workspace and dependency roots",
  );

  const registryFailure = thrownBy(() => {
    backendsForPlatform("linux", {
      ...backendOptions("report"),
      registry: { default: "not a URL", scopes: {}, auth: {} },
    });
  });
  expectBackendFailure(registryFailure, "INVALID_OPTION", "Invalid registry URL");

  const fetchFailure = thrownBy(() => {
    backendsForPlatform("linux", {
      ...backendOptions("report"),
      dependencyFetchControlRoot: "relative",
    });
  });
  expectBackendFailure(fetchFailure, "INVALID_OPTION", "dependency fetch control root is invalid");

  const gcFailure = thrownBy(() => {
    backendsForPlatform("linux", { ...backendOptions("report"), workspaceGcTimeoutMs: 0 });
  });
  expectBackendFailure(
    gcFailure,
    "INVALID_OPTION",
    "workspace GC deadline must be a positive integer",
  );
});

// Kills: widening BackendConfigErrorCode without handling the new member, which the never default turns into a compile error.
test("backend config error codes stay a closed union", () => {
  expect(describeCode("INVALID_OPTION")).toBe("option");
  expect(describeCode("HELPER_DISPATCH_MISSING")).toBe("dispatch");
  expect(describeCode("HELPER_ENTRY_MISMATCH")).toBe("mismatch");
  expect(describeCode("HELPER_ENTRY_REQUIRED")).toBe("required");
});
