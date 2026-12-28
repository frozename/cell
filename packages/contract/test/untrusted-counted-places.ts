export interface PlaceCounts {
  /** How many numbers were read. */
  reads: number;
  /** The length of each array, in the order they were made. */
  readonly made: number[];
}

/** Runs the work and counts its use of every Int32Array it makes, where the tables keep places. */
export function countPlaces(work: (counts: PlaceCounts) => void): PlaceCounts {
  const counts: PlaceCounts = { reads: 0, made: [] };
  const Uncounted = Int32Array;
  globalThis.Int32Array = new Proxy(Uncounted, {
    construct(target, given): Int32Array {
      const places = Reflect.construct(target, given) as Int32Array;
      counts.made.push(places.length);
      return new Proxy(places, {
        get(held, key): unknown {
          if (typeof key === "string" && /^\d+$/.test(key)) counts.reads++;
          const value: unknown = Reflect.get(held, key, held);
          return typeof value === "function" ? (value.bind(held) as unknown) : value;
        },
        set: (held, key, value) => Reflect.set(held, key, value, held),
      });
    },
  });
  try {
    work(counts);
  } finally {
    globalThis.Int32Array = Uncounted;
  }
  return counts;
}
