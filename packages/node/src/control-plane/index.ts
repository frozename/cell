import type { ControlPlane, ControlPlaneDependencies, ControlResult } from "./types.js";

import { createAdmissionWithStore } from "../admission-service.js";
import { LeaseStore } from "../lease-store.js";
import { acquireHandler, createExecIssuer } from "./acquire.js";
import { createAuth, internalError } from "./auth.js";
import { createEventWake, eventsHandler } from "./events.js";
import { createLifecycle, leaseHandlers } from "./leases.js";
import { createCatalogue, offerDrainHandlers } from "./offer-drain.js";

function positiveInt(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new TypeError("Invalid control-plane interval or page size");
  return value;
}

type Operations = {
  track<T>(work: Promise<T>): Promise<T>;
  wrap<R, T>(
    handler: (request: R) => Promise<ControlResult<T>>,
  ): (request: R) => Promise<ControlResult<T>>;
  close(wake: () => void, dispose: () => void): Promise<void>;
};

function operations(closed: AbortController): Operations {
  const pending = new Set<Promise<unknown>>();
  function track<T>(work: Promise<T>): Promise<T> {
    pending.add(work);
    return work.finally(() => {
      pending.delete(work);
    });
  }

  function wrap<R, T>(handler: (request: R) => Promise<ControlResult<T>>): typeof handler {
    return (request) =>
      closed.signal.aborted ? Promise.resolve(internalError()) : track(handler(request));
  }

  let closing: Promise<void> | undefined;
  async function settle(dispose: () => void): Promise<void> {
    while (pending.size > 0) await Promise.allSettled(pending);
    dispose();
  }
  function close(wake: () => void, dispose: () => void): Promise<void> {
    if (closing !== undefined) return closing;
    closed.abort();
    wake();
    closing = settle(dispose);
    return closing;
  }

  return { track, wrap, close };
}

export function createControlPlane(deps: ControlPlaneDependencies): ControlPlane {
  const wall = (): number => Date.now() / 1000;
  const clock = deps.epochSeconds ?? wall;
  const now = deps.epochSeconds ?? ((): number => Math.floor(wall()));
  const closed = new AbortController();
  const eventOptions = {
    node: deps.node,
    clock,
    pageSize: positiveInt(deps.eventPageSize ?? 64),
    pollMs: positiveInt(deps.pollMs ?? 250),
    ...(deps.maxStreamS === undefined ? {} : { maxStreamS: positiveInt(deps.maxStreamS) }),
    wake: createEventWake(),
    closed: closed.signal,
  };
  const catalogue = createCatalogue(deps, closed.signal);
  const issuer = createExecIssuer(deps, catalogue.get());
  // ADR 0006: "The embedder owns the tRPC and SSH transports, including HTTPS/SSE".
  const store = new LeaseStore(deps.databasePath, now, deps.liveLeaseIds?.bind(deps));
  try {
    const pending = operations(closed);
    const notify = (): void => {
      eventOptions.wake.wake();
      admission.wake();
    };
    const lifecycle = createLifecycle(store, deps.units, notify);
    const admission = createAdmissionWithStore(
      {
        ...deps.admission,
        databasePath: deps.databasePath,
        catalogue: catalogue.get.bind(catalogue),
      },
      store,
      (events) => {
        // The transaction has committed already. Retry unconfirmed cleanup on sweep.
        void pending.track(lifecycle.transitions(events)).catch(() => undefined);
      },
    );
    const auth = createAuth(deps, now);
    const { offer, drain } = offerDrainHandlers(auth, deps, catalogue, (draining) => {
      if (draining) {
        admission.refuseQueued(catalogue.get().enabled ? "Draining" : "SandboxDisabled");
      } else {
        admission.wake();
      }
    });
    const { renew, release, list } = leaseHandlers(auth, store, deps.node, lifecycle, issuer);
    return {
      offer: pending.wrap(offer),
      acquire: pending.wrap(
        acquireHandler(auth, { deps, admission, store, lifecycle, issuer, now, notify }),
      ),
      renew: pending.wrap(renew),
      release: pending.wrap(release),
      list: pending.wrap(list),
      events: pending.wrap(eventsHandler(auth, store, eventOptions)),
      drain: pending.wrap(drain),
      sweep: () => (closed.signal.aborted ? Promise.resolve() : pending.track(lifecycle.sweep())),
      close: () =>
        pending.close(admission.wake, () => {
          store.close();
        }),
    };
  } catch (error) {
    store.close();
    throw error;
  }
}
