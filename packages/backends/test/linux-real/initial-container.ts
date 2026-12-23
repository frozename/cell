/**
 * Makes sure a lease's initial container exists, so a test that inspects or lists it before
 * prepare replaces it works whichever way the backend creates lease containers: it does nothing
 * when createLease already created it, and creates and starts it when lazyLeaseContainer defers
 * the create to first use.
 */
export async function ensureInitialContainer(
  backend: { readonly startUnit: (leaseId: string) => Promise<void> },
  leaseId: string,
  exists: () => Promise<boolean>,
): Promise<void> {
  if (!(await exists())) await backend.startUnit(leaseId);
}

/** Adapts a Podman runner that rejects on a nonzero exit into the `exists` probe. */
export function containerExists(
  podman: (args: readonly string[]) => Promise<string>,
  container: string,
): () => Promise<boolean> {
  return async (): Promise<boolean> =>
    await podman(["container", "exists", container]).then(
      () => true,
      () => false,
    );
}
