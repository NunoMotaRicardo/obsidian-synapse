# Tooling — obsidian-synapse

## Setup (run in every fresh worktree)

```bash
npm ci
```

## Running things

- Watch build: `npm run dev`
- One test file: `npx vitest run test/<name>.test.ts`
- In the real app: the `deploy-test` skill (needs a running Obsidian and a test vault)
- Required: Node 22 (`.nvmrc`) or 26, npm, `gh`; the `claude` CLI only to run the plugin

## GitHub

- Board: #7 "synapse project" (private), shared with `synapse-project`. If a board call 404s, re-read the IDs with
  `gh project field-list 7 --owner NunoMotaRicardo --format json`.
- Board moves use the owner's `gh` session (scope `project`); role bots cannot edit personal boards.

## Environment

- `SYNAPSE_DEV_VAULT`: overrides the test vault used by `deploy-test`.
