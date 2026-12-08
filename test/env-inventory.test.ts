import { ENV } from "@cell/executor";
import { expect, test } from "bun:test";
import { join } from "node:path";

import { repoFiles, ROOT } from "./repo.js";

const TOKEN = /\bCELL_[A-Z0-9_]+\b/g;
const REGISTRY = "packages/executor/src/env.ts";

async function mentions(): Promise<Map<string, Set<string>>> {
  const found = new Map<string, Set<string>>();
  for (const file of await repoFiles()) {
    const bytes = await Bun.file(join(ROOT, file)).bytes();
    if (bytes.includes(0)) {
      continue;
    }
    for (const match of new TextDecoder().decode(bytes).matchAll(TOKEN)) {
      const files = found.get(match[0]) ?? new Set<string>();
      files.add(file);
      found.set(match[0], files);
    }
  }
  return found;
}

// Kills: a CELL_* variable read or documented without a registry entry (description, sensitivity).
test("every CELL_* name in the repository is registered", async () => {
  const registered = new Set(Object.keys(ENV));
  for (const [name, files] of await mentions()) {
    expect({ name, files: [...files], registered: registered.has(name) }).toEqual({
      name,
      files: [...files],
      registered: true,
    });
  }
});

// Kills: a registry entry left behind after its last reader was deleted.
test("every registered name is used outside the registry", async () => {
  const found = await mentions();
  for (const name of Object.keys(ENV)) {
    const users = [...(found.get(name) ?? [])].filter((file) => file !== REGISTRY);
    expect({ name, used: users.length > 0 }).toEqual({ name, used: true });
  }
});
