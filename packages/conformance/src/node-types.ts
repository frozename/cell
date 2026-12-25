import type { AcquireRequest } from "@cell/contract";
import type { DataExchange, RunClientDependencies } from "@cell/sdk";

/**
 * One running node under test, reached only through the SDK's transport types. The suite acquires
 * leases one at a time and releases each before the next.
 */
export type NodeConformanceHandle = {
  /** A request this node grants. `kind` is narrowed because `fs` must be outside the lease's grant. */
  readonly acquire: AcquireRequest & { readonly kind: "check" | "build" };
  /** Control calls authenticated as `acquire.client`. */
  readonly control: Pick<RunClientDependencies["control"], "acquire" | "release">;
  /** Data-plane exchanges the same node authenticates as `acquire.client`. */
  readonly exchange: DataExchange;
  /** Data-plane exchanges the same node authenticates as a different, otherwise valid client. */
  readonly foreignExchange: DataExchange;
  close(): Promise<void>;
};

export type NodeConformanceFactory = () => Promise<NodeConformanceHandle>;
