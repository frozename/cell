import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

import {
  architectures,
  baseline,
  baselineText,
  lines,
  PROFILE_NAMES,
  type ProfileName,
  resolve,
  type SeccompProfile,
  type SeccompRule,
  shippedProfile,
  type Verdict,
  verdictKey,
} from "./seccomp-model.js";

const ALLOW = "SCMP_ACT_ALLOW";
const ERRNO = "SCMP_ACT_ERRNO";
const EPERM = 1;
const ENOSYS = 38;
const CLONE_NEWUSER = 0x1000_0000;

// The documented difference between the baseline and the shipped profiles. A profile is the
// baseline, resolved for a unit that holds no capability, with exactly these changes.
/** Calls the baseline allows whatever their arguments and no shipped profile does. */
const NARROWED = ["clone", "clone3", "keyctl", "setns", "unshare"];
/** Calls every shipped profile answers with EPERM. */
const KEYRING = ["add_key", "keyctl", "request_key"];
/** Calls the check-build profile alone answers with EPERM. */
const TRACE = ["process_vm_readv", "process_vm_writev", "ptrace"];

const refused: Verdict = { action: ERRNO, errno: EPERM, args: "" };

async function shipped(name: ProfileName): Promise<SeccompProfile> {
  const profile = await shippedProfile(name);
  expect(profile).toBeDefined();
  return profile ?? { ...(await baseline()), syscalls: [] };
}

function outright(verdicts: readonly Verdict[] | undefined, action: string): boolean {
  return verdicts?.some((entry) => entry.action === action && entry.args === "") === true;
}

/** What a profile must hold for one architecture: the baseline with the documented changes. */
function documented(base: SeccompProfile, name: ProfileName, arch: string): string[] {
  const narrowed = new Set([...NARROWED, ...(name === "check-build" ? TRACE : [])]);
  const expected = new Map<string, Verdict[]>();
  for (const [syscall, verdicts] of resolve(base, arch)) {
    const kept = narrowed.has(syscall)
      ? verdicts.filter((entry) => entry.action !== ALLOW || entry.args !== "")
      : verdicts;
    if (kept.length > 0) expected.set(syscall, kept);
  }
  const add = (syscall: string, entry: Verdict): void => {
    expected.set(syscall, [...(expected.get(syscall) ?? []), entry]);
  };
  for (const syscall of [...KEYRING, ...(name === "check-build" ? TRACE : [])])
    add(syscall, refused);
  // The clone flags are the first argument everywhere but on s390, where they are the second.
  const cloneFlags = arch === "s390" || arch === "s390x" ? 1 : 0;
  for (const [syscall, index] of [
    ["clone", cloneFlags],
    ["unshare", 0],
  ] as const) {
    const flag = `${String(index)}:SCMP_CMP_MASKED_EQ:${String(CLONE_NEWUSER)}`;
    add(syscall, { action: ERRNO, errno: EPERM, args: `${flag}:${String(CLONE_NEWUSER)}` });
    add(syscall, { action: ALLOW, errno: undefined, args: `${flag}:0` });
  }
  add("clone3", { action: ERRNO, errno: ENOSYS, args: "" });
  return lines(expected);
}

// Kills: a baseline that is not the documented upstream file, which would let every comparison
// below pass against a profile nobody ships as a default.
test("the baseline is containers/common 0.57.4's default profile, byte for byte", async () => {
  expect(
    createHash("sha256")
      .update(await baselineText())
      .digest("hex"),
  ).toBe("cc374cf23846ce1f62f4dc807a8e2b8673c783c6f56cb475467621035d281e6c");
});

/** The verdicts that allow what the baseline's verdicts for the same syscall do not. */
function beyond(before: readonly Verdict[] | undefined, verdicts: readonly Verdict[]): Verdict[] {
  // A call the baseline lists as both allowed and refused counts as refused here.
  if (outright(before, ALLOW) && !outright(before, ERRNO)) return [];
  const known = new Set((before ?? []).map(verdictKey));
  return verdicts.filter((entry) => entry.action === ALLOW && !known.has(verdictKey(entry)));
}

// Kills: a shipped profile that allows a call, or a call with arguments, that the baseline does
// not allow a unit without capabilities: the profile may only ever deny more than the default.
test.each(PROFILE_NAMES)("the %s profile allows nothing the baseline refuses", async (name) => {
  const base = await baseline();
  const profile = await shipped(name);
  const loosened: string[] = [];
  for (const arch of architectures([base, profile])) {
    const allowed = resolve(base, arch);
    for (const [syscall, verdicts] of resolve(profile, arch))
      for (const entry of beyond(allowed.get(syscall), verdicts))
        loosened.push(`${arch} ${syscall} ${verdictKey(entry)}`);
  }
  expect(loosened).toEqual([]);
  expect({
    action: profile.defaultAction,
    errno: profile.defaultErrnoRet,
    name: profile.defaultErrno,
    arches: profile.archMap,
  }).toEqual({
    action: base.defaultAction,
    errno: base.defaultErrnoRet,
    name: base.defaultErrno,
    arches: base.archMap,
  });
});

// Kills: an allowed call dropped from a profile without a documented reason (a workload
// regression), a documented denial removed or answered with another errno, new user namespaces
// or the keyring let through, or tracing refused to terminal leases.
test.each(PROFILE_NAMES)(
  "the %s profile is the baseline with exactly the documented denials",
  async (name) => {
    const base = await baseline();
    const profile = await shipped(name);
    for (const arch of architectures([base, profile]))
      expect(lines(resolve(profile, arch))).toEqual(documented(base, name, arch));
  },
);

// Kills: a profile whose outcome depends on rule order: libseccomp keeps the first of two rules
// that match every call of a syscall and lets such a rule discard the conditional ones, so a
// denial listed after an allow would silently not apply.
test.each(PROFILE_NAMES)("the %s profile holds one unambiguous rule set", async (name) => {
  const profile = await shipped(name);
  const ambiguous: string[] = [];
  for (const arch of architectures([profile]))
    for (const [syscall, verdicts] of resolve(profile, arch)) {
      const unconditional = verdicts.filter((entry) => entry.args === "").length;
      if (unconditional > 1 || (unconditional === 1 && verdicts.length > 1))
        ambiguous.push(`${arch} ${syscall}`);
    }
  expect(ambiguous).toEqual([]);
});

// Kills: a rule that loosens when a unit gains a capability. The baseline allows more to a unit
// that holds CAP_SYS_ADMIN and others; a shipped profile is the same for every unit.
test.each(PROFILE_NAMES)("the %s profile has no capability-conditional rule", async (name) => {
  const profile = await shipped(name);
  const conditional = profile.syscalls.filter(
    (rule) => rule.includes.caps !== undefined || rule.excludes.caps !== undefined,
  );
  expect(conditional).toEqual([]);
  expect(profile.syscalls.length).toBeGreaterThan(0);
});

function fromBaseline(rule: SeccompRule, base: SeccompProfile): boolean {
  return base.syscalls.some(
    (known) =>
      verdictKey({ action: known.action, errno: known.errnoRet, args: argsOf(known) }) ===
        verdictKey({ action: rule.action, errno: rule.errnoRet, args: argsOf(rule) }) &&
      rule.names.every((syscall) => known.names.includes(syscall)),
  );
}

function argsOf(rule: SeccompRule): string {
  return JSON.stringify(rule.args ?? []);
}

// Kills: a denial added to a profile with no stated reason. Every rule the baseline does not
// hold must say, in its comment field, why cell adds it.
test.each(PROFILE_NAMES)("every rule the %s profile adds states its reason", async (name) => {
  const base = await baseline();
  const profile = await shipped(name);
  const added = profile.syscalls.filter((rule) => !fromBaseline(rule, base));
  expect(added.flatMap((rule) => rule.names).sort()).toEqual(
    [
      ...KEYRING,
      ...(name === "check-build" ? TRACE : []),
      "clone",
      "clone",
      "clone",
      "clone",
      "clone3",
      "unshare",
      "unshare",
    ].sort(),
  );
  expect(added.filter((rule) => !/^cell: .{40,}/u.test(rule.comment))).toEqual([]);
});
