# 0003. darwin-native runs check and build kinds only in v1

- Status: accepted; superseded in part by 0004
- Date: 2026-12-08

## Context

On macOS, cell offers three flavours: `darwin-native` (a dedicated `_llsbx` user under Seatbelt), `linux-guest` (a Linux VM through Apple `container` or Lima) and, later, `darwin-vm` (a Tart macOS VM). The original design allowed `darwin-native` to serve terminal kinds too, when the command line looked like a check (a test runner, a linter).

Seatbelt confines a process tree by profile, on the host kernel, with the host's toolchain. A terminal or agent kind runs arbitrary, interactive, long-lived commands chosen at run time; deciding that one "looks like a check" from its argv is a heuristic, and a wrong guess runs an open-ended session on the host kernel with the weaker of the two macOS isolations. The Linux guest gives such sessions a separate kernel at a modest start-up cost.

The operator decision for v1 is that terminals and agents on macOS run only in the Linux guest.

## Decision

In contract v1, `darwin-native` serves only the `check` and `build` kinds. Every other kind (terminal, agent, eval, service, scratch) on a macOS host runs in `linux-guest`, or, for macOS UI work, in `darwin-vm` once it lands. A request for another kind on `darwin-native` is refused with a reason; it never falls back to a weaker flavour.

There is no argv-based exception: a terminal kind whose command looks like a check still does not run on `darwin-native`.

## Consequences

- The kind-to-flavour table in `docs/architecture.md` is the enforced policy, and the executor's per-kind policy must refuse other kinds on `darwin-native`, with a test.
- Open obligation: the executor has no per-kind policy yet. The pull request that adds it must include the `darwin-native` refusal for every kind other than check and build, and a test that requests each refused kind on `darwin-native` and asserts the refusal reason.
- Repositories that need macOS for an interactive or agent session wait for `darwin-vm`; they do not get `darwin-native`.
- Widening `darwin-native` later (for example to terminal kinds with a vetted argv allowlist) needs a new ADR that supersedes this one, with the threat model for host-kernel sessions.

## Alternatives considered

- **Allow terminal kinds with check-like argv on `darwin-native`** (the original design): faster start-up, but the classification is a heuristic in front of a security boundary, and a misclassification is silent.
- **No `darwin-native` at all**: every macOS check would pay the guest VM start-up and lose the host toolchain, which macOS-only builds need.
