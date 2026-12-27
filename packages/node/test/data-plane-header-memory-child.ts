import { memoryUsage, resourceUsage } from "node:process";

import { encode, exchange, execArgs, line } from "./data-plane-fixtures.js";

// Sends one header of nearly 16 MiB whose array argument repeats one element, then reports the exit
// status and the peak memory growth in MiB.
const command = Bun.argv[2];
const item = Bun.argv[3];
if ((command !== "sync-plan" && command !== "exec" && command !== "probe") || item === undefined)
  throw new Error("Expected a verb and an element");
const count = Math.floor((16 * 1024 * 1024 - 2048) / (item.length + 1));
const args = {
  "sync-plan": { manifest: ["@"] },
  exec: { ...execArgs, argv: ["@"] },
  probe: { bun: ["@"] },
}[command];
const header = encode(line(command, args).replace('"@"', `${item},`.repeat(count) + item));
Bun.gc(true);
const baseline = memoryUsage().rss;
const { sshExit } = await exchange({ command, chunks: [header] });
const grown = resourceUsage().maxRSS * 1024 - baseline;
await Bun.write(Bun.stdout, `${String(sshExit)} ${String(Math.round(grown / 1024 / 1024))}`);
