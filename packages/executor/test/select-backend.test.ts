import type { Flavour } from "@cell/contract";

import { type IsolationBackend, selectBackend } from "@cell/executor";
import { expect, test } from "bun:test";

function backend(flavour: Flavour, available: boolean): IsolationBackend {
  return {
    flavour,
    probe: () => Promise.resolve({ available, detail: available ? "ready" : "missing" }),
  };
}

// Kills: selectBackend returning a backend of another flavour.
test("selects only the requested flavour", async () => {
  const container = backend("linux-container", true);
  const chosen = await selectBackend(
    [backend("darwin-native", true), container],
    "linux-container",
  );
  expect(chosen).toBe(container);
});

// Kills: selectBackend trusting a backend whose probe reports it unavailable.
test("skips backends that probe unavailable", async () => {
  const ready = backend("linux-container", true);
  const chosen = await selectBackend([backend("linux-container", false), ready], "linux-container");
  expect(chosen).toBe(ready);
});

// Kills: a fallback to any backend when none of the requested flavour is available.
test("returns undefined when no backend of the flavour is available", async () => {
  const chosen = await selectBackend([backend("darwin-native", true)], "linux-container");
  expect(chosen).toBeUndefined();
});
