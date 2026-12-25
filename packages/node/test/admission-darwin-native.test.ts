import { expect, test } from "bun:test";

import { type AdmissionCatalogue, eligibility } from "../src/admission.js";
import { catalogue, request, selectedClass, setup } from "./admission-fixtures.js";

type CatalogueClass = AdmissionCatalogue["classes"][number];

const checkClass: CatalogueClass = { ...selectedClass, id: "check-s", flavours: ["darwin-native"] };
const buildClass: CatalogueClass = { ...checkClass, id: "build-s", kind: "build" };
const brokered: CatalogueClass["network"] = { runtime: "brokered", prepare: "none" };

// Each class is valid for its kind in every field except the flavour, so a refusal here can only
// come from the kind or from the flavour exceeding the kind's policy.
const misconfigured: CatalogueClass[] = [
  { ...checkClass, id: "terminal-s", kind: "terminal" },
  { ...checkClass, id: "agent-s", kind: "agent", network: brokered },
  { ...checkClass, id: "eval-s", kind: "eval", network: brokered },
  {
    ...checkClass,
    id: "service-s",
    kind: "service",
    network: { runtime: "lease-private", prepare: "none" },
  },
  { ...checkClass, id: "scratch-s", kind: "scratch", idleTtlS: 60 },
  { ...checkClass, id: "macos-ui-s", kind: "macos-ui", network: brokered },
];

const darwinNative: AdmissionCatalogue["flavours"][number] = {
  flavour: "darwin-native",
  bun: ["1.4.3"],
};

// A macOS node whose only flavour is darwin-native (ADR 0003).
function darwinNativeOnly(extra: CatalogueClass[] = []): AdmissionCatalogue {
  return { ...catalogue(), classes: [checkClass, buildClass, ...extra], flavours: [darwinNative] };
}

const refusedKinds = ["terminal", "agent", "eval", "service", "scratch", "macos-ui"] as const;

// Kills: dropping the check that the catalogue holds a class of the requested kind, after which terminal and scratch report ClassUnknown.
// The agent, eval, service and macos-ui rows are here because ADR 0003 asks for every refused kind. The reserved-kind check refuses them as well, so they fail only when both checks go.
test.each(refusedKinds)("darwin-native refuses %s with KindNotOffered", (kind) => {
  const refused = { ...request, kind, class: checkClass.id };
  expect(eligibility(refused, darwinNativeOnly())).toEqual({ reason: "KindNotOffered" });
  expect(eligibility({ ...refused, flavour: "darwin-native" }, darwinNativeOnly())).toEqual({
    reason: "KindNotOffered",
  });
});

// Kills: refusing every kind on darwin-native, or removing darwin-native from the check or build flavours in the kind policy.
test.each([checkClass, buildClass])("darwin-native still serves $kind", (offered) => {
  const served = { ...request, kind: offered.kind, class: offered.id };
  const selection = { selectedClass: offered, flavour: darwinNative.flavour };
  expect(eligibility(served, darwinNativeOnly())).toEqual(selection);
  expect(eligibility({ ...served, flavour: "darwin-native" }, darwinNativeOnly())).toEqual(
    selection,
  );
});

// Kills: adding darwin-native to terminal's or scratch's flavours in the kind policy, or answering a terminal or scratch class whose flavours exceed its kind's policy with a grant or a provider failure instead of KindNotOffered.
// The agent, eval, service and macos-ui rows are refused three times over (reserved kind, reserved network policy, flavour), so no single mutation fails them.
test.each(misconfigured)("a $kind class listing darwin-native is refused", async (entry) => {
  const refused = { ...request, kind: entry.kind, class: entry.id, waitMs: 0 };
  const { queue, state } = setup();
  state.catalogue = darwinNativeOnly([entry]);
  state.load = 0;
  expect(await queue.acquire(refused)).toEqual({ reason: "KindNotOffered" });
  expect(await queue.acquire({ ...refused, flavour: "darwin-native" })).toEqual({
    reason: "KindNotOffered",
  });
  expect(state.commits).toBe(0);
  expect(eligibility(refused, state.catalogue)).toEqual({ reason: "KindNotOffered" });
  expect(eligibility({ ...refused, flavour: "darwin-native" }, state.catalogue)).toEqual({
    reason: "KindNotOffered",
  });
});

// Kills: admission dropping the flavour a kind may not use from the class and granting the request on another flavour, or adding darwin-native to terminal's or scratch's flavours in the kind policy.
// This is the admission queue on its own. The node service narrows a class to the flavours its backends provision before admission reads it; node-service-darwin-native.test.ts pins that path.
test.each(["terminal", "scratch"] as const)(
  "a %s class listing darwin-native is not granted on its other flavour",
  async (kind) => {
    const entry = misconfigured.find((item) => item.kind === kind);
    if (entry === undefined) throw new Error(`No ${kind} class`);
    const mixed: CatalogueClass = { ...entry, flavours: ["linux-container", "darwin-native"] };
    const refused = { ...request, kind, class: mixed.id, waitMs: 0 };
    const { queue, state } = setup();
    state.catalogue = {
      ...darwinNativeOnly([mixed]),
      flavours: [...catalogue().flavours, darwinNative],
    };
    state.load = 0;
    expect(await queue.acquire(refused)).toEqual({ reason: "KindNotOffered" });
    expect(await queue.acquire({ ...refused, flavour: "linux-container" })).toEqual({
      reason: "KindNotOffered",
    });
    expect(state.commits).toBe(0);
    expect(eligibility(refused, state.catalogue)).toEqual({ reason: "KindNotOffered" });
  },
);

// The macOS layout ADR 0003 describes: check on darwin-native, terminal in the Linux guest.
const guestTerminal: CatalogueClass = {
  ...checkClass,
  id: "terminal-s",
  kind: "terminal",
  flavours: ["linux-guest"],
};

function mixedNode(): AdmissionCatalogue {
  return {
    ...catalogue(),
    classes: [checkClass, guestTerminal],
    flavours: [darwinNative, { flavour: "linux-guest", bun: ["1.4.3"] }],
  };
}

// Kills: matching a request against every catalogue flavour instead of the class's own, which selects terminal on darwin-native; or ignoring the explicit flavour and selecting linux-guest in its place.
// The kind is offered here, so the reason is FlavourUnavailable (sandbox-v1 section 3.4), not KindNotOffered.
test("a terminal class in the Linux guest is never selected on darwin-native", () => {
  const terminal = { ...request, kind: "terminal", class: guestTerminal.id } as const;
  expect(eligibility(terminal, mixedNode())).toEqual({
    selectedClass: guestTerminal,
    flavour: "linux-guest",
  });
  for (const requirements of [{}, { os: "darwin" }] as const) {
    expect(
      eligibility({ ...terminal, flavour: "darwin-native", requirements }, mixedNode()),
    ).toEqual({ reason: "FlavourUnavailable" });
  }
  expect(eligibility({ ...terminal, requirements: { os: "darwin" } }, mixedNode())).toEqual({
    reason: "FlavourUnavailable",
  });
});

// Kills: answering a class that lists a string outside the contract's flavour set with KindNotOffered, which would hide an invalid catalogue behind an ordinary refusal.
test("a class listing an unknown flavour stays a provider failure", async () => {
  const unknownFlavour = "bogus" as unknown as CatalogueClass["flavours"][number];
  const entry: CatalogueClass = { ...checkClass, id: "unknown-s", flavours: [unknownFlavour] };
  const invalid = { ...request, class: entry.id, waitMs: 0 };
  const { queue, state } = setup();
  state.catalogue = darwinNativeOnly([entry]);
  state.load = 0;
  expect(await queue.acquire(invalid)).toEqual({ kind: "failed", failure: "provider" });
  expect(state.commits).toBe(0);
  expect(() => eligibility(invalid, state.catalogue)).toThrow();
});
