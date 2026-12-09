import { LeaseStore } from "../src/lease-store.js";
import { clock, grant, limits } from "./fixtures.js";

const [, , path, id, dimension] = Bun.argv;
if (path === undefined || id === undefined) {
  throw new Error("Missing contender arguments");
}
const store = new LeaseStore(path, clock);
const caps = {
  ...limits,
  ...(dimension === "slots" && { slots: 1 }),
  ...(dimension === "memory" && { memGiB: grant.memGiB }),
  ...(dimension === "cpu" && { cpuQuotaPct: grant.cpuPct }),
};
await Bun.stdout.write("ready\n");
for await (const _ of Bun.stdin.stream()) {
  break;
}
const { granted } = store.acquire({ ...grant, id, slot: id }, caps);
await Bun.stdout.write(`${String(granted)}\n`);
store.close();
