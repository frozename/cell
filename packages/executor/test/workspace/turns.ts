/** Runs `work` while counting the event loop turns other work gets; `turn` sees each count. */
export async function turnsDuring(
  work: () => Promise<unknown>,
  turn: (count: number) => void = () => undefined,
): Promise<{ outcome: unknown; turns: number }> {
  let turns = 0;
  let running = true;
  const next = (): void => {
    if (!running) return;
    turns += 1;
    turn(turns);
    setImmediate(next);
  };
  setImmediate(next);
  const outcome = await work().catch((error: unknown) => error);
  running = false;
  return { outcome, turns };
}
