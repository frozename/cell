export const INVOCATION_ENVIRONMENT_NAME = ["CELL", "INVOCATION"].join("_");

const RESERVED_ENV = new Set([
  "CONTAINER_HOST",
  "CONTAINERS_CONF",
  "CONTAINERS_CONF_OVERRIDE",
  "CONTAINERS_STORAGE_CONF",
  "DBUS_SESSION_BUS_ADDRESS",
  "DOCKER_HOST",
  "HOME",
  "PATH",
  "XDG_CONFIG_HOME",
  "XDG_RUNTIME_DIR",
  "TMPDIR",
  "BASH_ENV",
  "ENV",
  "SHELL",
  "IFS",
  INVOCATION_ENVIRONMENT_NAME,
]);

export function isAllowedCommandEnvironment(
  environment: Readonly<Record<string, string>>,
  allowlist: ReadonlySet<string>,
): boolean {
  return Object.keys(environment).every(
    (key) => allowlist.has(key) && !isHostAffectingEnvironmentKey(key),
  );
}

function isHostAffectingEnvironmentKey(key: string): boolean {
  return (
    RESERVED_ENV.has(key) ||
    ["LD_", "DYLD_", "XDG_", "CONTAINERS_", "CONTAINER_", "PODMAN_", "DBUS_"].some((prefix) =>
      key.startsWith(prefix),
    )
  );
}
