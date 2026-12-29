import { argv, memoryUsage, resourceUsage, stdout } from "node:process";

import { runPodmanProcess } from "../src/linux/process.js";

// `resourceUsage` reports the whole process, so the collections are measured in one of its own.
const bytes = Number(argv[2]);
const outputMaxBytes = Number(argv[3]);
const runs = Number(argv[4]);
const stream = argv[5] === "stderr" ? "stderr" : "stdout";
const line = "0123456789abcde\n";
const expected = Buffer.alloc(1024 * 1024, line);

interface Collected {
  readonly gapMs: number;
  /** The most the resident size rose above where it was when this collection began. */
  readonly grownKiB: number;
  readonly intact: boolean;
  readonly output: Uint8Array;
}

async function collectOnce(): Promise<Collected> {
  let gapMs = 0;
  let last = performance.now();
  const startRss = memoryUsage.rss();
  let peakRss = startRss;
  const measure = (): void => {
    const now = performance.now();
    gapMs = Math.max(gapMs, now - last);
    last = now;
    peakRss = Math.max(peakRss, memoryUsage.rss());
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
  return { gapMs, grownKiB: (peakRss - startRss) / 1024, intact, output: result[stream] };
}

const before = resourceUsage().maxRSS;
const gapsMs: number[] = [];
const runsGrownKiB: number[] = [];
const earlier: WeakRef<Uint8Array>[] = [];
let mostAlive = 0;
let intact = true;
for (let run = 0; run < runs; run += 1) {
  if (run > 0) await Bun.sleep(200);
  mostAlive = Math.max(mostAlive, earlier.filter((output) => output.deref() !== undefined).length);
  const collected = await collectOnce();
  gapsMs.push(collected.gapMs);
  runsGrownKiB.push(collected.grownKiB);
  earlier.push(new WeakRef(collected.output));
  intact &&= collected.intact;
}

/** How long as many bytes as the limit take to copy in one step. */
function oneStepCopyMs(): number {
  const source = new Uint8Array(outputMaxBytes).fill(1);
  const started = performance.now();
  const copy = source.slice();
  const tookMs = performance.now() - started;
  intact &&= copy.at(-1) === 1;
  return tookMs;
}

// Read before the copies below, whose memory is not the collector's.
const grownKiB = resourceUsage().maxRSS - before;
const copiesMs = Array.from({ length: 3 }, oneStepCopyMs);
stdout.write(JSON.stringify({ copiesMs, gapsMs, grownKiB, intact, mostAlive, runsGrownKiB }));
