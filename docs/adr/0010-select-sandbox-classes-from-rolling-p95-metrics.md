# 0010. Select sandbox classes from rolling p95 metrics on the client

- Status: proposed
- Date: 2026-12-23

## Context

Clients pick `acquire.class` by hand. A class that is too small ends in an OOM kill (rc 137) or a node timeout; a class that is too large holds pool memory and CPU quota a workload never uses. Nothing learns from what a workload actually used. Issue #135 asks for automatic class selection from a rolling p95 of the metrics a workload produced.

The metrics a client has are the RC trailer fields (sandbox-v1 §4.4): `secs`, `cpuS`, `peakRssKiB` and, since ADR 0009, the optional per-phase timings. The contract and `packages/backends/README.md` call all of them diagnostic: they "must not drive security or protocol decisions", and a client "never uses their values for a protocol, retry, placement or security decision". The sandbox can influence `cpuS` and `peakRssKiB` (the Linux backend parses them from a stderr tail) and, by how long it runs, every timing.

Constraints:

- The contract says `acquire.class` names one class and the node grants exactly that class or refuses. A node that substituted another class would change the acquire reply's meaning for every client, which is a contract change.
- Selection must never widen the kind's allowed flavours or network policy (§3.1) and must never reach a class the caller may not request.
- New behaviour ships off.

## Decision

### Where selection runs

Selection is a client-side, opt-in helper in `@cell/sdk`: `createClassSelector`. A caller that wants it records each finished exec and asks the selector which class to put in `acquire.class` before the next acquire. The node, the contract and the acquire reply are unchanged; nothing calls the selector unless the caller does.

### Trust model

Selection is not a security or protocol decision. Every class it can return is one the caller could already have named by hand: a class the node offers, of the requested kind, with the requested class's network policy, no flavour the requested class lacks, exactly the requested class's usable flavours (the flavours matching the caller's explicit flavour, if any, and `requirements.os`, if any), and, when the caller passes an allow-list, only a listed class or the requested class itself. A candidate also keeps every limit the selector does not measure at or above the requested class's: `pids`, `outputMaxBytes`, `diskGiB`, `inodes`, `maxTtlS` and `idleTtlS` (an absent disk or inode budget or idle TTL counts as unbounded). Failures on those limits are not recorded as failures, so a class smaller on one of them could never be stepped back up from. The usable-flavour rule exists because the node picks the granted flavour from the class's flavours that match the request's flavour and OS, then refuses with `FlavourUnavailable` or `ToolchainMissing` when none matches or none carries `requirements.bun`, and the caller does not substitute on refusal. The offer does not say which flavour carries which Bun version, so a class with a different usable set could be refused where the requested class is granted; with the same set the node picks the same flavour, and so the same toolchain, for either class. The node still checks every acquire against its own policy and the pool's accounting.

So the sandbox influencing its own metrics can do no more than the caller could do directly. Under-reporting memory makes its next class smaller, and the resulting OOM steps it back up. Reporting zero is treated as unavailable data and keeps the requested class. Over-reporting, or exiting 137 on purpose, makes it larger, up to the largest class the caller may request. A workload's samples feed only that workload's window in that caller's process; one client's sandboxes cannot move another client's selection.

This relaxes the diagnostic-only rule exactly that far. `secs`, `cpuS`, `peakRssKiB`, the phase timings, a verified node timeout and an rc of 137 on an exec the caller did not cancel may drive this client-side class choice. They still must not drive a verdict, a retry, placement across nodes, or any node-side or security decision.

### Selection

- **Window.** Per workload key (chosen by the caller, for example kind and repository key) and per explicit flavour, `requirements.os` and `requirements.bun` of the acquire request the exec ran under, the last `window` samples (default 32, at most 1024); the oldest is dropped first. Each sample carries that request, so measurements taken under one OS or toolchain never drive the selection for another. At most `maxWorkloads` keys are kept (default 256, at most 4096); recording a new key past the cap drops the least recently recorded one. Memory is therefore bounded by `window * maxWorkloads` samples.
- **Measurements.** Memory is `peakRssKiB`. Run time is the `run` phase when the trailer carries phases, else `secs`. CPU is `cpuS` over that run time, in percent of one CPU. A `peakRssKiB` or `cpuS` of zero is the contract's "unavailable", so that sample adds no memory or CPU reading; it is never read as tiny use.
- **Cancelled execs.** A sample the caller marks `cancelled` (it signalled or cancelled the exec itself, so its rc, 137 after SIGKILL, and its truncated run say nothing about the class) is checked and then dropped.
- **Insufficient data.** With fewer than `minSamples` samples carrying a memory reading, or fewer carrying a CPU reading, the selector has no p95 and returns the requested class unchanged, unless a failure in the window puts the requested class at or below the step-up floor (below). It also returns the requested class when the requested class is not offered, or when a sample in the window failed on a class the node no longer offers. `minSamples` defaults to 5, or to `window` when that is smaller.
- **Capped readings.** A successful exec's memory and CPU readings are bounded by the class it ran on: the cgroup throttles CPU to `cpuPct`, and `peakRssKiB` is `memory.peak`, which counts page cache and tmpfs and so grows towards `memGiB`. Applying headroom to such a reading would make every saturating workload outgrow its own class each round. So each successful reading times `headroom` is capped at the limit of the class it ran on: the exec succeeded there, so that class is enough on that axis. A workload that really needs more memory OOMs, and one that really needs more CPU runs longer, which the run-time p95 and the timeout step-up catch. Run time is not capped, and failed samples are not capped.
- **Cover.** A class covers the window when its `memGiB`, `cpuPct` and `timeoutS` are each at least the nearest-rank p95 of the matching (capped) need: the measurement times `headroom` (default 1.25, at least 1).
- **Order.** Candidates are ordered by `memGiB`, then `cpuPct`, then `timeoutS`, then class ID, so ties resolve the same way on every run.
- **Step-up.** A recorded sample that ended with a verified node timeout raises the timeout floor to its class's `timeoutS`; one that ended with rc 137 otherwise raises the memory floor to its class's `memGiB`. While such a sample is in the window, only candidates with strictly more memory than the memory floor and a strictly longer timeout than the timeout floor are considered, whether or not the failed class is itself still a candidate. The floor follows the axis that failed rather than the candidate order, because a class later in that order can have the same memory or a shorter timeout. When the sample leaves the window, the floor goes with it.
- **Choice.** The smallest candidate above the floor that covers the window. If none covers it, a candidate no smaller than the requested class on memory, CPU and timeout: the largest such candidate above the floor, else the largest such candidate, which is the requested class itself when no candidate is larger on every axis. A workload is therefore never moved off its requested class to one that is smaller on the axis it actually needs, and never back to or below a class that failed when one above the failure is available. Without a p95 (insufficient data), a requested class at or below the floor is replaced by the smallest candidate above the floor that has no less memory, CPU or timeout than the requested class, so a workload that keeps failing on a backend without memory readings still steps up; a requested class already above the floor is kept.

The selection is a pure function of the window's contents: it reads no clock and does not depend on the order samples were recorded in.

### Contract and backend text

The sandbox-v1 sentence on phase timings and the `packages/backends/README.md` rule on `cpuS` and `peakRssKiB` gain a reference to this ADR's exception. This is an editorial revision of the unpublished draft; no wire byte, schema or exit code changes, so `CONTRACT_VERSION` stays `v1`.

## Consequences

A caller can let a workload settle on the smallest class that fits it and step up after an OOM or timeout, without the node or the contract changing. The cost is one SDK helper and a narrow, written exception to the diagnostic-only rule. A selection is advisory: the node may still refuse the chosen class (for example `ClassUnknown` if the offer changed), and the caller keeps the existing rule not to substitute another ID on refusal. Memory is not measured authoritatively, so a workload whose reported peak is far below its real need may OOM once per window before stepping up; the step-up bounds the cost to that one failure. The contract's rule that a node emits an `oom` event only for a node-confirmed OOM, "not based on rc 137 alone", governs the node; this client-side choice does treat an uncancelled rc 137 as an OOM, because the worst a false positive does is pick a larger class the caller may already request. Because `peakRssKiB` counts page cache, a workload that fills a larger class with cache after a step-up stays on that class: the cap stops it climbing, but it comes back down only if its peak on the larger class leaves room for a smaller one. Reverting is a revert: nothing uses the selector unless a caller opts in.

## Alternatives considered

- **Node-side substitution at admission.** Rejected: the node would grant a class the client did not name, which changes the acquire reply and the §3.1 class rule, and every client would have to learn it. A client-side choice keeps the wire as it is.
- **Selection from the node's metrics snapshot (ADR 0009).** Rejected as the input: the snapshot aggregates every exec on the node into fixed histograms with no workload key, so it cannot tell one repository's needs from another's. It stays the operator's attribution tool.
- **Mean or maximum instead of p95.** The mean undersizes for the tail that causes OOMs; the maximum lets a single outlier pin a workload to a large class for the whole window.
- **A time-decayed window.** Rejected: it would read a clock and make a selection depend on when it was asked, not only on what was recorded.
- **Waiting for trusted memory metrics (#79).** Not required for a choice the caller could make by hand; when trusted metrics land, the selector can take them as its memory input without changing this trust model.
