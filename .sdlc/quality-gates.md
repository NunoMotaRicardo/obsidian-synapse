# Quality gates — obsidian-synapse

## Gates

- Commands: `quality_gates.*` in `sdlc-config.yml`. `npm run build` is the type check: it runs `tsc`
  before bundling.
- CI: `.github/workflows/lint.yml` runs build, lint and tests on Node 22 and 26, plus a coverage
  report with no threshold.
- Security scanning: GitHub CodeQL default setup, configured in the repo settings. It has no local command.

## Merge requirements

- The owner approves every PR (`.github/CODEOWNERS` covers all files). Auto-merge is queued with squash. CI is not a required check, so confirm it passed before approving.
- The `main` ruleset needs one approval and resolved threads. It does not require CI, so check that
  CI is green before merging.
- Behavior changes update the matching `specs/<module>.md` in the same PR. User-visible changes
  update `wiki/` or `README.md` and add a `CHANGELOG.md` entry under **Unreleased**.

## What the gates do not cover

Tests mock Obsidian, so they do not prove the plugin works in the app. For UI or SDK changes, say in the
PR whether the `deploy-test` skill was run; if not, list what the owner should check by hand.
