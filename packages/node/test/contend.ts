import { LeaseStore } from "../src/index.js";

const path = Bun.argv[2];
const id = Bun.argv[3];
if (path === undefined || id === undefined) throw new Error("missing argument");
const store = new LeaseStore(
  path,
  () => 100,
  () => new Set(["first", "second"]),
);
const granted = store.acquire({
  id,
  client: "c",
  kind: "check",
  classId: "class",
  pool: "p",
  slot: id,
  epoch: 1,
  ttl: 10,
  maxTtl: 20,
  idleTtl: null,
  maxConcurrent: 1,
});
await Bun.stdout.write(`${String(granted)}\n`);
store.close();
