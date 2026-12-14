import { expect, test } from "bun:test";

import { isAllowedCommandEnvironment } from "#linux-backend";

// Kills: a name the host Podman process reads passes the per-exec environment check.
test.each([
  "STORAGE_OPTS",
  "STORAGE_DRIVER",
  "BUILDAH_ISOLATION",
  "REGISTRY_AUTH_FILE",
  "HTTPS_PROXY",
  "GODEBUG",
  "LC_ALL",
])("refuses host-affecting environment name %s", (key) => {
  expect(isAllowedCommandEnvironment({ [key]: "value" }, new Set([key]))).toBe(false);
});

// Kills: an innocuous allowlisted name is newly refused by the host-affecting set.
test.each(["CI", "NODE_ENV"])("allows %s", (key) => {
  expect(isAllowedCommandEnvironment({ [key]: "value" }, new Set([key]))).toBe(true);
});

// Kills: a line break in a value writes extra env-file lines or imports a host variable.
test.each(["before\nafter", "before\rafter"])(
  "refuses an environment value containing a line break",
  (value) => {
    expect(isAllowedCommandEnvironment({ CI: value }, new Set(["CI"]))).toBe(false);
    expect(isAllowedCommandEnvironment({ CI: "a=b" }, new Set(["CI"]))).toBe(true);
  },
);
