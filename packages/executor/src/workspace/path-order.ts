import type { WorkPacer } from "./work-pacer.js";

interface EncodedPath {
  readonly path: string;
  readonly bytes: Buffer;
}

/** Paths sorted between yields. */
const RUN_LENGTH = 256;
/** What encoding and placing one path costs beside its text. */
const PATH_COST = 1024;
const MERGE_STEP = 64;

const byteOrder = (left: EncodedPath, right: EncodedPath): number =>
  Buffer.compare(left.bytes, right.bytes);

async function sortedRuns(paths: Iterable<string>, pacer: WorkPacer): Promise<EncodedPath[][]> {
  const runs: EncodedPath[][] = [];
  let run: EncodedPath[] = [];
  let cost = 0;
  for (const path of paths) {
    run.push({ path, bytes: Buffer.from(path) });
    cost += PATH_COST + path.length;
    if (run.length < RUN_LENGTH) continue;
    runs.push(run.sort(byteOrder));
    run = [];
    await pacer.spend(cost);
    cost = 0;
  }
  if (run.length > 0) runs.push(run.sort(byteOrder));
  return runs;
}

async function merged(
  left: readonly EncodedPath[],
  right: readonly EncodedPath[],
  pacer: WorkPacer,
): Promise<EncodedPath[]> {
  const result: EncodedPath[] = [];
  let from = 0;
  for (const next of right) {
    for (let own = left[from]; own !== undefined && byteOrder(own, next) <= 0; own = left[from]) {
      result.push(own);
      from += 1;
      if (result.length % MERGE_STEP === 0) await pacer.spend(0);
    }
    result.push(next);
    if (result.length % MERGE_STEP === 0) await pacer.spend(0);
  }
  return result.concat(left.slice(from));
}

/**
 * The paths in the order of their UTF-8 bytes. Each is encoded once, and the event loop is
 * yielded between short sorted runs and while they are merged.
 */
export async function inByteOrder(paths: Iterable<string>, pacer: WorkPacer): Promise<string[]> {
  let runs = await sortedRuns(paths, pacer);
  while (runs.length > 1) {
    const next: EncodedPath[][] = [];
    for (let index = 0; index < runs.length; index += 2)
      next.push(await merged(runs[index] ?? [], runs[index + 1] ?? [], pacer));
    runs = next;
  }
  return (runs[0] ?? []).map(({ path }) => path);
}
