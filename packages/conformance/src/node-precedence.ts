import type { DataPlaneErrorCode } from "@cell/contract";
import type { ClientGrant, DataExchange } from "@cell/sdk";

import type { NodeConformanceHandle } from "./node-types.js";
import type { ConformanceViolation } from "./types.js";

import { errorFault, type NodeCase, sendHeader, withLease } from "./node-wire.js";

const group = "node.precedence";

/** Valid claims and encoding under a MAC the node never produced. */
function tamperedToken(token: string): string {
  const mac = token.lastIndexOf(".") + 1;
  return token.slice(0, mac) + (token[mac] === "A" ? "B" : "A") + token.slice(mac + 1);
}

const requests = {
  "granted-verb": { verb: "hello", args: {} },
  // No check or build lease is ever granted fs. Its arguments are valid, so only the grant can
  // refuse it.
  "ungranted-verb": { verb: "fs", args: { op: "list", path: "." } },
} as const;

function errorCase(
  name: string,
  code: DataPlaneErrorCode,
  exchange: DataExchange,
  verb: "fs" | "hello",
  header: unknown,
): NodeCase {
  return {
    check: `${group}.${name}`,
    run: async () => errorFault(await sendHeader(exchange, verb, header), code),
  };
}

/** Both verbs must fail as `lease_invalid`: `reject` for the ungranted one means the grant ran first. */
function invalidLease(name: string, exchange: DataExchange, execToken: string): NodeCase[] {
  return (["granted-verb", "ungranted-verb"] as const).map((grantState) => {
    const { verb, args } = requests[grantState];
    return errorCase(`${name}.${grantState}`, "lease_invalid", exchange, verb, {
      verb,
      execToken,
      args,
    });
  });
}

/** Section 4.7, stages 1 to 4, except `preempted`: a handle has no way to preempt a lease. */
export function checkPrecedence(node: NodeConformanceHandle): Promise<ConformanceViolation[]> {
  const { exchange, foreignExchange } = node;
  const held = ({ execToken }: ClientGrant): NodeCase[] => {
    const badToken = tamperedToken(execToken);
    const { verb, args } = requests["ungranted-verb"];
    return [
      errorCase("header-unknown-field", "reject", exchange, "hello", {
        verb: "hello",
        execToken: badToken,
        args: {},
        unknown: true,
      }),
      errorCase("header-verb-mismatch", "reject", exchange, "hello", {
        verb: "version",
        execToken: badToken,
        args: {},
      }),
      ...invalidLease("token-tampered", exchange, badToken),
      ...invalidLease("token-foreign", foreignExchange, execToken),
      errorCase("grant-missing", "reject", exchange, verb, { verb, execToken, args }),
    ];
  };
  return withLease(node, group, held, ({ execToken }) =>
    invalidLease("lease-released", exchange, execToken),
  );
}
