import { expect, test } from "bun:test";

import { controlNegatives } from "./control-corpus.js";
import { acquireInput, operator, setup, unauthorized } from "./control-fixtures.js";

// Kills: removing per-call verification, leaking verifier details, or skipping claim expiry, node or issuer binding.
test("control calls verify fresh claims and fail with a fixed unauthorized reply", async () => {
  await using f = setup();
  const good = f.auth({});
  expect(await f.plane.offer(good)).toMatchObject({ ok: true });
  expect(await f.plane.offer(good)).toMatchObject({ ok: true });
  expect(f.state.calls).toBe(2);
  f.state.now = 900;
  expect(await f.plane.offer(good)).toEqual(unauthorized);
  f.state.now = 100;
  for (const invalid of [
    { input: null, bearer: undefined },
    { input: {}, bearer: "garbage" },
    f.auth({}, { node: "other-node" }),
    f.auth({}, { iss: "other-issuer" }),
    f.auth({}, { client: "unlisted" }),
  ]) {
    expect(await f.plane.offer(invalid)).toEqual(unauthorized);
  }
});

// Kills: treating decoded claims as signed or leaking errors from verification.
test("a decoded but unsigned credential is unauthorized", async () => {
  await using f = setup(({ deps }) => {
    deps.verifier = { verify: (): Promise<undefined> => Promise.resolve(undefined) };
  });
  expect(await f.plane.offer(f.auth({}))).toEqual(unauthorized);
});

// Kills: parsing before the grant check, skipping identity binding, or checking client equality before input validation.
test("procedure grants and client matching have distinct precedence", async () => {
  await using f = setup();
  expect(await f.plane.acquire(f.auth(null, { verbs: ["sandbox.offer"] }))).toMatchObject({
    error: { code: "FORBIDDEN" },
  });
  expect(await f.plane.acquire(f.auth({ ...acquireInput, client: "other" }))).toMatchObject({
    error: { code: "FORBIDDEN" },
  });
  expect(await f.plane.list(f.auth({ client: "other" }))).toMatchObject({
    error: { code: "FORBIDDEN" },
  });
  expect(
    await f.plane.acquire(f.auth({ ...acquireInput, client: "other", ttlS: 0 })),
  ).toMatchObject({
    error: { code: "BAD_REQUEST" },
  });
});

// Kills: bypassing the contract input schema for a procedure.
test.each(controlNegatives)("%s rejects corpus negative %s", async (procedure, _name, input) => {
  await using f = setup();
  const req =
    procedure === "drain"
      ? { bearer: operator, input }
      : f.auth(input, { client: "sample-client" });
  const result = await f.plane[procedure]({ ...req, signal: new AbortController().signal });
  expect(result).toMatchObject({ ok: false, error: { code: "BAD_REQUEST" } });
});

// Kills: allowing a client to drain, treating valid client claims as garbage, or treating an operator bearer as a client.
test("only the operator can drain", async () => {
  await using f = setup();
  const input = { draining: true };
  expect(await f.plane.drain(f.auth(input))).toMatchObject({
    ok: false,
    error: { code: "FORBIDDEN" },
  });
  expect(await f.plane.drain({ bearer: "garbage", input })).toEqual(unauthorized);
  expect(await f.plane.offer({ bearer: operator, input: {} })).toEqual(unauthorized);
  expect(await f.plane.drain({ bearer: operator, input })).toEqual({ ok: true, data: input });
});
