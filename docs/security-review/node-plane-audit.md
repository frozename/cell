# Node control-plane and data-plane security review

The original review covered request framing, credentials, admission and event delivery at
`61f0cd4bdff7907e6fdeef8918c4b311a21cba8b`. This record tracks the disposition of those observations
against `40f51d50764389b93d80d07ceacecf10f49f0a0c`, the merge of #211, which was the tip of
`origin/main` when this record was refreshed. It is a source review. It does not certify a deployed
transport, an isolation backend or the host gate.

## Resource limits

| ID  | Disposition                                       | Evidence and limits                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| N1  | Fixed in #209                                     | The request header parser bounds nesting while checking for duplicate keys.                                                                                                                                                                                                                                                                                                                                                                        |
| N2  | Fixed in #209                                     | The node bounds exec token length. The header also carries arguments, so its overall size limit serves a separate purpose.                                                                                                                                                                                                                                                                                                                         |
| N3  | Partly confirmed, addressed in #210               | The client share now applies from the first reservation. The adapter checks plan and workspace before reading the body and checks authorization again at execution. A rate floor and a default 60-second deadline already limited slow reads. Configure the client share explicitly for small node budgets as described in [Embedding](../embedding.md).                                                                                           |
| N4  | Fixed in #211                                     | A queued acquire whose client is at its active-lease limit, or whose lease count cannot be read, no longer holds back lower-priority acquires. A queued grant confirms client eligibility with a fresh reading first. Re-evaluations may share a reading per client for at most 100 ms, so a stale reading can delay a grant but not admit one past an eligible higher-priority client. The behaviour is specified in section 3.4 of the contract. |
| N5  | Partly confirmed, addressed in #211               | Queue depth and arrival rate are distinct limits. The node now bounds queued acquires per client (default 64) and per node (default 1024). A request that would have to wait beyond either bound is refused at once as `ConcurrencyCap`. Requests granted or refused without waiting are not counted. The node does not limit arrival rate, so the transport remains responsible for rate limiting.                                                |
| N6  | Partly addressed in #212                          | Refusal history and exec IDs now have bounds. Lifecycle retention remains open in #213.                                                                                                                                                                                                                                                                                                                                                            |
| N7  | Concurrency fixed in #212, duration claim refuted | The node limits concurrent streams per client. Omitting `maxStreamS` does not allow indefinite streaming. Credential expiry still applies, giving at most about 930 seconds including clock skew.                                                                                                                                                                                                                                                  |
| N8  | Partly verified                                   | The output callbacks in `data-plane/result.ts` return synchronously without signalling drain. Buffering and memory use under a slow reader depend on the embedding transport and remain unverified.                                                                                                                                                                                                                                                |

## Other observations

The remaining low-severity observations are review questions. None has a verified deployment impact.

| ID  | Status                         | Review topic                                                     |
| --- | ------------------------------ | ---------------------------------------------------------------- |
| N9  | Unverified impact              | EOF handling for requests without a body and the read deadline   |
| N10 | Unverified impact              | Token scope within a valid lease and per-execution replay checks |
| N11 | Unverified impact              | Key rotation and compatibility with outstanding tokens           |
| N12 | Unverified impact              | Clock adjustments and expiry                                     |
| N13 | Unverified impact              | Client retry semantics after a lost acquire response             |
| N14 | Unverified impact              | Agreement between stderr escaping and marker parsing             |
| N15 | Intentional internal interface | Operator authorization at the boundary that calls preemption     |
| N16 | Unverified impact              | Transport and decoder limits on control credentials              |
| N17 | Unverified impact              | Operator diagnostics for sanitized internal errors               |

## Review boundaries

The review traced credential verification, client scoping, lease state checks, duplicate execution
IDs, request framing, rollback after a failed grant and event cursor scoping. These checks depend
on trusted embedder configuration. In particular, the transport supplies the credential decoder,
signature verifier, operator check and output sinks. The body budget is shared within a process.
Operators should account for the number of processes when sizing the deployment.

The review did not exercise a live transport, measure host resource use under load, or validate
archive handling, backend isolation, database recovery or retention. Those require separate evidence.
