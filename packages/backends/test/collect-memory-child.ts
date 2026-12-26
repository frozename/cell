import { argv, resourceUsage, stdout } from "node:process";

import { runPodmanProcess } from "../src/linux/process.js";

// `resourceUsage` reports the whole process, so the collections are measured in one of its own.
const bytes = Number(argv[2]);
const outputMaxBytes = Number(argv[3]);
const runs = Number(argv[4]);
const stream = argv[5] === "stderr" ? "stderr" : "stdout";
const line = "0123456789abcde\n";
const expected = Buffer.alloc(1024 * 1024, line);

async function collectOnce(): Promise<{ readonly gapMs: number; readonly intact: boolean }> {
  let gapMs = 0;
  let last = performance.now();
  const measure = (): void => {
    const now = performance.now();
    gapMs = Math.max(gapMs, now - last);
    last = now;
  };
  const ticks = setInterval(measure, 1);
  const result = await runPodmanProcess({
    argv: [
      "/bin/sh",
      "-c",
      `yes ${line.trim()} | head -c ${String(bytes)} >&${stream === "stderr" ? "2" : "1"}`,
    ],
    env: { PATH: "/usr/bin:/bin" },
    outputMaxBytes,
    ...(stream === "stderr" ? { metricsMarker: "fixture-metrics" } : {}),
  });
  measure();
  clearInterval(ticks);
  let intact = result[stream].byteLength === bytes && !result.outputLimitReached;
  for (let offset = 0; offset < bytes; offset += expected.byteLength)
    intact &&= expected.equals(result[stream].subarray(offset, offset + expected.byteLength));
  return { gapMs, intact };
}

const before = resourceUsage().maxRSS;
const gapsMs: number[] = [];
let intact = true;
for (let run = 0; run < runs; run += 1) {
  if (run > 0) await Bun.sleep(200);
  const collected = await collectOnce();
  gapsMs.push(collected.gapMs);
  intact &&= collected.intact;
}
stdout.write(JSON.stringify({ gapsMs, grownKiB: resourceUsage().maxRSS - before, intact }));
