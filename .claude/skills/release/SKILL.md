---
name: release
description: Cut a release of the plugin — changelog, version bump, release PR, and tag. Use when asked to release, publish, or bump the version.
---

# Release

Obsidian and BRAT install from a GitHub release whose tag equals the `manifest.json` version, with no
`v` prefix. Pushing that tag runs `.github/workflows/release.yml`, which builds, verifies, attests and
publishes `main.js`, `manifest.json` and `styles.css`. Never build or attach assets by hand, never run
`gh release create`, and never move or reuse a tag.

## Steps

1. Pick the SemVer bump: breaking UX or config is major, a feature is minor, a fix is patch.
2. On a release branch, move the `## [Unreleased]` entries in `CHANGELOG.md` under
   `## [x.y.z] - YYYY-MM-DD` and leave an empty `## [Unreleased]` above. The workflow takes the
   release notes from that section and fails without it.
3. `npm version <x.y.z> --no-git-tag-version`. This also updates `manifest.json` and adds the version
   to `versions.json`; every released version needs its own entry there.
4. Run `npm run build`, `npm run lint` and `npm run test`, then the `deploy-test` skill.
5. Open a PR titled `Release x.y.z: <summary>` with `CHANGELOG.md`, `package.json`,
   `package-lock.json`, `manifest.json` and `versions.json`. The owner merges it.
6. Tagging publishes to every user, so confirm the version with the user first. Then tag the merged
   commit:
   ```bash
   git switch main && git pull --ff-only && git tag <x.y.z> && git push origin <x.y.z>
   ```
7. Watch the run with `gh run watch`, then confirm the three assets with `gh release view <x.y.z>`.
