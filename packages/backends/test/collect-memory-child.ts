import { argv, resourceUsage, stdout } from "node:process";

import { runPodmanProcess } from "../src/linux/process.js";

// `resourceUsage` reports the whole process, so the collection is measured in one of its own.
const bytes = Number(argv[2]);
const stream = argv[3] === "stderr" ? "stderr" : "stdout";
const line = "0123456789abcde\n";
const before = resourceUsage().maxRSS;
const result = await runPodmanProcess({
  argv: [
    "/bin/sh",
    "-c",
    `yes ${line.trim()} | head -c ${String(bytes)} >&${stream === "stderr" ? "2" : "1"}`,
  ],
  env: { PATH: "/usr/bin:/bin" },
  outputMaxBytes: bytes,
  ...(stream === "stderr" ? { metricsMarker: "fixture-metrics" } : {}),
});
const expected = Buffer.alloc(1024 * 1024, line);
let intact = result[stream].byteLength === bytes && !result.outputLimitReached;
for (let offset = 0; offset < bytes; offset += expected.byteLength)
  intact &&= expected.equals(result[stream].subarray(offset, offset + expected.byteLength));
stdout.write(JSON.stringify({ grownKiB: resourceUsage().maxRSS - before, intact }));
