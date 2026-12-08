# cell: agent notes

- Bun 1.4.3, TypeScript strict. `bun run typecheck` and `bun run test` must pass.
- Test first. Every test names the production mutation it kills in a comment.
- The contract in `docs/contracts/` is versioned: any change to it needs a version bump and updated fixtures.
- Never put credentials into a sandbox, fixture or log line.
- Commits and PRs carry no attribution or Co-Authored-By lines.
