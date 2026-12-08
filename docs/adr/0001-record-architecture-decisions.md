# 0001. Record architecture decisions

- Status: accepted
- Date: 2026-12-08

## Context

cell is a security-relevant runtime that other projects embed. Decisions about layers, dependency directions, the contract, the threat model and product rules need to survive the people and agents who made them, and be reviewable by those who embed cell.

## Decision

We record each such decision as an architecture decision record in `docs/adr/`, numbered sequentially from `0000-template.md`. An accepted ADR is not edited; a later ADR supersedes it and both say so in their status lines.

## Consequences

- A pull request that changes a layer, a dependency direction, the contract, the threat model or a product rule includes an ADR.
- The ADR index is the directory listing; there is no separate index to keep in sync.

## Alternatives considered

- Dated decision documents without numbers: harder to reference and to order when several land on one day.
- Decisions in pull request descriptions only: not discoverable from the code.
