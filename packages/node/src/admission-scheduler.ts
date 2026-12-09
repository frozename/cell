export type AdmissionScheduler = {
  /** Monotonic time in milliseconds. */
  now(): number;
  /** Resolve after ms even without a wake, or sooner when woken. */
  wait(ms: number): Promise<void>;
  wake(): void;
};

export function createScheduler(): AdmissionScheduler {
  const waiting = new Set<() => void>();
  return {
    now: () => performance.now(),
    wait: (ms) =>
      new Promise((resolve) => {
        const finish = (): void => {
          clearTimeout(timer);
          waiting.delete(finish);
          resolve();
        };
        const timer = setTimeout(finish, Math.ceil(ms));
        waiting.add(finish);
      }),
    wake: (): void => {
      for (const finish of waiting) finish();
    },
  };
}
