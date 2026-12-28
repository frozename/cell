/** Texts joined from the given pieces, the same on every run. */
export function randomTexts(pieces: readonly string[], count: number, maxPieces: number): string[] {
  let seed = 0x2545f491;
  const below = (limit: number): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 8) % limit;
  };
  return Array.from({ length: count }, () =>
    Array.from({ length: below(maxPieces + 1) }, () => pieces[below(pieces.length)] ?? "").join(""),
  );
}
