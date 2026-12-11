import { decodeExecToken } from "@cell/contract";
import { DeferError, runClient } from "@cell/sdk";
import { expect, test } from "bun:test";

import {
  argv,
  dependencies,
  grant,
  hello,
  leased,
  recordOutput,
  verbs,
} from "./client-fixtures.js";

// Kills: skipping lease release or SIGTERM forwarding, or appending DEFER to unterminated stderr.
test("forwards SIGTERM and releases the lease when exec has no authoritative result", async () => {
  let releases = 0;
  const signals: unknown[] = [];
  const output = recordOutput();
  const deps = leased(
    {
      signal: (request) => {
        signals.push(request.args);
        return Promise.resolve();
      },
      exec: () => Promise.reject(new DeferError("client_error", { stderr: "partial" })),
    },
    {
      ...output.sinks,
      onSigterm: (handler) => {
        handler();
        return (): void => undefined;
      },
    },
  );
  expect(
    await runClient(argv, {
      ...deps,
      control: {
        ...deps.control,
        release: () => {
          releases += 1;
          return Promise.resolve();
        },
      },
    }),
  ).toBe(75);
  expect(signals).toEqual([{ execId: deps.randomExecId(), sig: "SIGTERM" }]);
  expect(releases).toBe(1);
  expect(output.stderr()).toBe("partial\nllamactl sandbox: DEFER client_error\n");
});

// Kills: allowing a received SIGTERM to replace an authoritative exec result.
test.each([0, 1, 143])("keeps authoritative rc %i despite SIGTERM", async (rc) => {
  const deps = leased(
    {
      exec: () => Promise.resolve({ rc, timedOut: false, stdout: "", stderr: "" }),
    },
    {
      onSigterm: (handler) => {
        handler();
        return (): void => undefined;
      },
    },
  );
  expect(await runClient(argv, deps)).toBe(rc);
});

// Kills: waiting until exec completes to observe signal rejection, or letting a sync throw escape the callback.
test.each(["rejection", "throw"])(
  "keeps rc 0 with an early signal %s and no unhandled rejection",
  async (failure) => {
    const output = recordOutput();
    let signals = 0;
    const deps = leased(
      {
        signal: () => {
          signals += 1;
          if (failure === "throw") throw new Error("signal failure");
          return Promise.reject(new Error("signal failure"));
        },
        exec: async () => {
          await Bun.sleep(5);
          return { rc: 0, timedOut: false, stdout: "", stderr: "" };
        },
      },
      {
        ...output.sinks,
        onSigterm: (handler) => {
          handler();
          return (): void => undefined;
        },
      },
    );
    expect(await runClient(argv, deps)).toBe(0);
    expect(signals).toBe(1);
    expect(output.stderr()).toBe("");
  },
);

// Kills: releasing before all pending signal sends settle on exec failure, or waiting for only the last send.
test("settles every pending signal send before releasing on an exec failure", async () => {
  const first = Promise.withResolvers<undefined>();
  const second = Promise.withResolvers<undefined>();
  const unregistered = Promise.withResolvers<undefined>();
  const output = recordOutput();
  let signals = 0;
  let released = false;
  const deps = leased(
    {
      signal: () => {
        signals += 1;
        return signals === 1 ? first.promise : second.promise;
      },
      exec: () => Promise.reject(new Error("internal exec failure")),
    },
    {
      ...output.sinks,
      onSigterm: (handler) => {
        handler();
        handler();
        return (): void => {
          unregistered.resolve(undefined);
        };
      },
    },
  );
  const result = runClient(argv, {
    ...deps,
    control: {
      ...deps.control,
      release: () => {
        released = true;
        return Promise.resolve();
      },
    },
  });
  await unregistered.promise;
  second.resolve(undefined);
  await Bun.sleep(0);
  expect(released).toBe(false);
  first.reject(new Error("first signal failed"));
  expect(await result).toBe(75);
  expect(signals).toBe(2);
  expect(released).toBe(true);
  expect(output.stderr()).toBe("llamactl sandbox: DEFER client_error\n");
});

// Kills: requiring signal or forwarding SIGTERM when either the advertisement or the token grant is absent.
test.each(["not advertised", "not granted"] as const)(
  "keeps rc 0 and releases without sending SIGTERM when signal is %s",
  async (missing) => {
    const withoutSignal = verbs.filter((verb) => verb !== "signal");
    const acquired = grant();
    if (missing === "not granted") {
      const claims = decodeExecToken(acquired.execToken);
      if (claims === undefined) throw new Error("invalid fixture token");
      const payload = Buffer.from(JSON.stringify({ ...claims, verbs: withoutSignal }));
      acquired.execToken = payload.toString("base64url") + "." + "A".repeat(43);
    }
    let releases = 0;
    let signals = 0;
    const output = recordOutput();
    const deps = leased(
      {
        hello: () => Promise.resolve(hello(missing === "not advertised" ? withoutSignal : verbs)),
        signal: () => {
          signals += 1;
          return Promise.resolve();
        },
      },
      {
        ...output.sinks,
        control: {
          ...dependencies().control,
          acquire: () => Promise.resolve(acquired),
          release: () => {
            releases += 1;
            return Promise.resolve();
          },
        },
        onSigterm: (handler) => {
          handler();
          return (): void => undefined;
        },
      },
    );
    expect(await runClient(argv, deps)).toBe(0);
    expect(signals).toBe(0);
    expect(releases).toBe(1);
    expect(output.stderr()).toBe("");
  },
);
