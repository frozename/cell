/**
 * The uncreated-lease marks of a lifecycle that only creates eagerly. Every create clears a mark a
 * previous run may have left, and there is none here; only a lazy registration writes one, so a
 * write fails the test that made it.
 */
export const eagerOnlyMarks = {
  mark: (): Promise<void> => Promise.reject(new Error("unexpected uncreated lease mark")),
  clear: (): Promise<boolean> => Promise.resolve(false),
};
