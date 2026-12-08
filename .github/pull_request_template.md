## Change

<!-- What changes and why, in neutral technical terms. One concern per pull request. -->

## Tests

<!-- The failing tests written first, and the mutation each one kills. -->

## Checklist

- [ ] `bun run check:ci` is green locally.
- [ ] No gate was relaxed (limits, tsconfig flags, eslint config, audit ignores, gitleaks allowlists, skipped tests).
- [ ] Contract change: version bumped, `docs/contracts/` and fixtures updated, conformance suite green. Or: no contract change.
- [ ] Architecture change (layer, dependency direction, threat model, product rule): ADR added. Or: none.
- [ ] No credentials, host names, user names or internal paths in code, fixtures, logs or text.
