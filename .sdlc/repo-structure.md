# Repo structure — obsidian-synapse

Folder paths live in `sdlc-config.yml` under `folders`. The module table, with one spec per module,
is in [`specs/ARCHITECTURE.md`](../specs/ARCHITECTURE.md); read it first.

| Layer | Path | Responsibility |
|---|---|---|
| Lifecycle | `src/main.ts` | Plugin load/unload and service wiring only |
| UI | `src/synapseView.ts`, `src/view/`, `src/modals/` | Chat and search panel, dialogs |
| Editor | `src/editor/` | Context-menu actions |
| Bots | `src/bots/` | Telegram front end |
| Agent service | `src/agentService.ts` (with `src/session.ts`, `src/permissions.ts`, `src/sdkShims.ts`) | The only way to reach the Claude Agent SDK |
| Vault and settings | `src/configWriter.ts`, `src/vaultPaths.ts`, `src/lockManager.ts`, `src/settings.ts` | Vault writes, paths, locks, settings, secrets |
| Bundled content | `src/starter/` | Agents and skills installed into the user's vault |

Dependency rule: UI, editor and bots call the agent service. Nothing outside the agent service layer
imports the SDK directly; use the re-exports from `src/agentService.ts`.

- Tests: `test/*.test.ts` (Vitest), with the Obsidian API mocked in `test/setup.ts`.
- Entry point: `src/main.ts`, bundled by `esbuild.config.mjs` into `main.js` (never committed).
- Release: `.github/workflows/release.yml`, with its checks in `.github/scripts/`.
