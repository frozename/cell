function unexpected(): Promise<never> {
  return Promise.reject(new Error("unexpected uncreated lease mark"));
}

/**
 * The uncreated-lease marks of a lifecycle that only creates eagerly. Only a lazy registration
 * writes or clears a mark, so any call here fails the test that made it.
 */
export const eagerOnlyMarks = { mark: unexpected, clear: unexpected };
