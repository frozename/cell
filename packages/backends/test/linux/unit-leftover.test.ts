import { expect, test } from "bun:test";

import { containerId, fixture, unitCgroup } from "./invocation-cgroup-fixture.js";

const scope = unitCgroup.path;
const other = scope.replace(containerId, "b".repeat(64));

/** A host whose cgroup tree holds `unit`, stopped and still delegated unless a file says otherwise. */
function host(unit: string, files: Record<string, string> = {}): ReturnType<typeof fixture> {
  const state = fixture({ memoryPeak: true });
  state.files.set("/sys/fs/cgroup/system.slice/cron.service/cgroup.procs", "1\n");
  state.files.set(`${unit}/cgroup.events`, "populated 0\n");
  state.files.set(`${unit}/cell-unit/cgroup.procs`, "");
  for (const [path, value] of Object.entries(files)) state.files.set(path, value);
  return state;
}

function clearings(state: ReturnType<typeof fixture>): (string | undefined)[][] {
  return state.requests.map(({ argv }) => argv.slice(-2));
}

// Kills: looking for the leftover only at the cgroup named for the container, where the runtime
// keeps the unit's processes one level below it; or clearing it as an undelegated unit, which
// leaves the controller and the home that refuse the start.
test.each([
  ["the cgroup named for the container", scope],
  ["a cgroup below the one named for the container", `${scope}/container`],
])("a stopped unit's delegated cgroup is found at %s and cleared", async (_label, unit) => {
  const state = host(unit);
  expect(await state.boundary.clearLeftoverUnit(containerId, 2_000)).toBe(true);
  expect(clearings(state)).toEqual([[unit, "1"]]);
});

// Kills: clearing a cgroup that is not this container's stopped, delegated unit: another
// container's, a running unit's, one that is not delegated, or a home outside the unit.
test.each([
  ["another container's delegated cgroup", host(other)],
  [
    "a cgroup that still holds processes",
    host(scope, { [`${scope}/cgroup.events`]: "populated 1\n" }),
  ],
  ["a unit without a home", fixture({ memoryPeak: true })],
  ["a home outside the container's cgroup", host("/sys/fs/cgroup/user.slice")],
])("%s is left as it is", async (_label, state) => {
  state.files.set(`${scope}/invoke-1/cgroup.events`, "populated 0\n");
  expect(await state.boundary.clearLeftoverUnit(containerId, 2_000)).toBe(false);
  expect(clearings(state)).toEqual([]);
});

// Kills: walking the host's cgroup tree for an identity that is not a container ID.
test("an invalid container ID is refused before the tree is read", async () => {
  const state = host(scope);
  let failure: unknown;
  await state.boundary.clearLeftoverUnit("../..", 2_000).catch((error: unknown) => {
    failure = error;
  });
  expect(failure).toEqual(new Error("invalid unit identity"));
  expect(clearings(state)).toEqual([]);
});
