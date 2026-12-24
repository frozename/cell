import { ClientContentStore } from "../src/content-store.js";
import { blob } from "./content-fixture.js";

// Opens a store root in another process, holds one blob, reports, and stays alive until killed.
const root = Bun.argv[2];
if (root === undefined) throw new Error("Expected a store root");
const store = await ClientContentStore.open({ root });
const alpha = blob("alpha");
await store.upload("client-a", "check", alpha, alpha.data, { holder: "child", scope: "lease" });
await Bun.write(Bun.stdout, "ready\n");
await new Promise<never>(() => undefined);
