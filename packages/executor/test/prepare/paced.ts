import { KeyedMap } from "@cell/contract/untrusted";
import { validateDependencyInputs as validateInputs, WorkPacer } from "@cell/executor";

import * as keys from "#prepare-cache-key";
import * as lockfiles from "#prepare-lockfile";

const pacer = new WorkPacer(() => undefined, 0);

type Fields = Readonly<Record<string, unknown>>;
type Validated = ReturnType<typeof validateInputs>;
type Lock = Awaited<ReturnType<typeof lockfiles.parseBunLock>>;

/** A parsed lockfile with ordinary objects, as tests write them. */
interface PlainLock extends Pick<Lock, "lockfileVersion" | "configVersion"> {
  readonly workspaces: Fields;
  readonly packages: Fields;
  readonly [field: string]: unknown;
}

function mapped(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(mapped);
  return typeof value === "object" && value !== null ? toMap(value) : value;
}

const toMap = (fields: object): ReadonlyMap<string, unknown> =>
  new KeyedMap(Object.entries(fields).map(([key, value]) => [key, mapped(value)]));

function plain(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plain);
  return value instanceof KeyedMap ? toFields(value) : value;
}

const toFields = (map: ReadonlyMap<unknown, unknown>): Fields =>
  Object.fromEntries([...map].map(([key, value]) => [String(key), plain(value)]));

/** The checks with a pacer that never ends them, for tests of what they accept. */
export async function parseBunLock(bytes: Uint8Array): Promise<PlainLock> {
  const lock = await lockfiles.parseBunLock(bytes, pacer);
  return {
    ...toFields(lock.fields),
    lockfileVersion: lock.lockfileVersion,
    configVersion: lock.configVersion,
    workspaces: toFields(lock.workspaces),
    packages: toFields(lock.packages),
  };
}
export const selectLockfile = (
  candidates: lockfiles.LockfileCandidates,
  digest: string,
): ReturnType<typeof lockfiles.selectLockfile> =>
  lockfiles.selectLockfile(candidates, digest, pacer);
export const validateLockfilePolicy = (
  lock: PlainLock,
  members: readonly string[],
  origins: readonly string[],
): Promise<void> => {
  const { lockfileVersion, configVersion } = lock;
  return lockfiles.validateLockfilePolicy(
    {
      lockfileVersion,
      configVersion,
      workspaces: toMap(lock.workspaces),
      packages: toMap(lock.packages),
      fields: toMap(lock),
    },
    members,
    origins,
    pacer,
  );
};
export const validateDependencyInputs = (
  inputs: Parameters<typeof validateInputs>[0],
  digest: string,
  origins: readonly string[],
  limits?: Parameters<typeof validateInputs>[4],
): Validated => validateInputs(inputs, digest, origins, pacer, limits);
export const deriveCacheKey = (
  input: keys.CacheKeyInputs,
): ReturnType<typeof keys.deriveCacheKey> => keys.deriveCacheKey(input, pacer);
export const computePatchSetDigest = (
  entries: Parameters<typeof keys.computePatchSetDigest>[0],
): Promise<Uint8Array> => keys.computePatchSetDigest(entries, pacer);

/** What `work` did, as a function that returns its value or throws its error when called. */
export async function settled(work: () => Promise<unknown>): Promise<() => unknown> {
  const [result] = await Promise.allSettled([work()]);
  return () => {
    if (result.status === "rejected") throw result.reason as Error;
    return result.value;
  };
}
