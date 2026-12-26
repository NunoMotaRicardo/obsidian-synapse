# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.11.0] - 2026-12-26

### Added
- Chat: press **Enter** while Claude is working to add a message to the run. Claude reads it at its next step without stopping.
- Telegram bot: `/stop` ends the current run and drops queued messages, and `/status` shows the run, queue, model and agent.
- Telegram bot: optional **Spend cap per message** setting (default 0, no limit).
- A notice when a background conversation finishes or fails, with its cost when known.
- Spend for today and the last 7 days in settings, and a `/cost` command for the Telegram bot, from a local run ledger.

### Changed
- Updated Claude Agent SDK to 0.3.354 and refreshed development dependencies.
- Telegram bot: at most two runs at once across all chats.
- `bulk_summarize` runs at most 3 items at once, each with a 5-minute limit.
- Tool approval prompts may appear more often for edits, because **Allow** now grants only what the prompt lists.
- The `.synapse-debug-checkbox` element was replaced by a button; custom CSS that targets it needs updating.
- The chat dollar budget now stops a run; turn and token limits also apply in the background.

### Fixed
- Saved permission rules in the plugin's `settings.json` now apply to chat turns.
- Editor and image actions no longer write into a different note, or over newer edits; the result is copied to the clipboard instead.
- Changing model, agent or settings on a reopened conversation no longer loses its history before the first message.
- Switching conversations or pressing **Stop** while a message is starting no longer sends it to the wrong place or leaves a run going.
- Returning to a still-running conversation keeps its reasoning and task plan.
- An agent asking for an unknown model no longer runs silently on the CLI default.
- Delegation tools keep working when two queries overlap.
- Telegram bot: disconnecting, `/new` and unloading the plugin cancel queued messages; edited messages no longer run again; replies are retried when rate-limited; failed attachments are reported.
- The chat panel works in its own window: Enter to send, the `/` popup, resizing and the **Sources** popover.
- Right-click → **Delete** on a session asks for confirmation, and cancelling a search clears its status.
- Tabs, search results, the folder picker and chips can be used from the keyboard.
- Pressing **Stop** no longer reports a failed query.
- Text written before a tool call no longer disappears; limits no longer trip early and footer token counts are no longer inflated.

### Security
- Calls to a local model endpoint no longer inherit cloud credentials or custom headers.
- A tool approval applies only to the conversation that asked, never forwards changes the prompt did not show, and saves nothing once cancelled.
- The Telegram bot token is redacted from network errors.
- Permission settings are no longer visible on the Claude CLI's command line (needs Claude CLI 2.1.327 or newer).

## [0.10.2] - 2026-12-08

### Changed
- Updated Claude Agent SDK to 0.3.337 and refreshed project dependencies (Obsidian 1.16.0, ESLint 10.16.0, Vitest 5.1.2, TypeScript-ESLint 8.75.0).

### Security
- Updated `minimatch` override to `^11.0.10` (`11.0.12`) to address GHSA-3924-r96c-gp9w.
- Updated transitive `cross-spawn` to `7.1.2` to address GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh, and GHSA-w3gc-668g-rf8f.

## [0.10.1] - 2026-11-19

### Fixed
- The model and agent dropdowns now open as Obsidian menus, so they work on Linux/Wayland when the window reaches near the bottom of the screen.

## [0.10.0] - 2026-11-11

### Added
- **Set up Synapse** button on the empty chat. It is highlighted until first used, then shown quietly. It runs the setup in the `synapse-config` skill, which now starts with permissions: it finds symlinked vault folders, asks before granting their real locations (so file prompts stop), and offers general web access.
- `synapse-config` can tidy permissions on request: it proposes dropping redundant rules, merging path aliases and replacing per-domain and per-tool rules with general ones, and always shows the before and after.

## [0.9.0] - 2026-11-11

### Changed
- The permissions file `settings.json` now lives in the plugin folder (`.obsidian/plugins/claude-synapse/`) instead of `_synapse/`, so it is per device and no longer synced or shown with your vault content. On startup an existing `_synapse/settings.json` is copied there once; the original is left in place and ignored.
- The `synapse-config` skill is now kept in step with the plugin: it is refreshed to the bundled version on every startup, so updates reach existing vaults without running **Initialize**. Local edits to that skill are overwritten.
- Updated dependencies: Claude Agent SDK 0.3.322, TypeScript 6, ESLint 10, Vitest 5.

## [0.8.0] - 2026-11-11

### Added

- A conversation now remembers its **model** and **agent**, alongside its sources, working folder and context note. Reopening it from the sidebar (or after a plugin reload) restores both instead of keeping whatever the panel last used. If a saved model or agent no longer exists, it falls back to the default model or Auto.

## [0.7.0] - 2026-11-07

### Added

- New **Sources** button next to **Debug** in the chat panel. It switches skills, plugins and MCP servers on or off for the current conversation, with each source's token cost, so a chat only loads the extensions it needs. Changes apply from the next message, are saved with the conversation, and a new conversation starts with everything on.
- The Sources list is available before the first message: opening it asks the Claude CLI what a conversation would load, without sending a prompt or using tokens.

## [0.6.1] - 2026-11-07

### Fixed

- The dotted marker under a conversation's detached note no longer uses `text-decoration`, which the Obsidian plugin review flags as partially supported. It is now a dotted bottom border.

## [0.6.0] - 2026-11-07

### Added

- Local models now work behind a LiteLLM gateway in front of vLLM, as well as Ollama. Set **Endpoint URL** to the gateway and **Endpoint API key** to its master key. A new wiki page, "Local models with vLLM + LiteLLM", covers the tested setup.
- New setting **Load MCP servers for local models** (off by default) in Settings → Claude → Local agent endpoint.

### Changed

- Local-model queries now use a lean built-in toolset (read, write, edit, search, shell and skills) and skip MCP servers from your user settings, `.mcp.json` and plugins by default. Their tool definitions could overflow a local model's context window. Turn on **Load MCP servers for local models** to load them. Claude models are unchanged.
- Background requests from the Claude CLI now use the selected local model instead of a Haiku model name, so gateways that reject unknown model names no longer fail them.
- An endpoint "Authentication Error" now tells you to set the **Endpoint API key** in Settings → Claude.
- The dotted underline on a conversation's detached note now uses longhand CSS properties, which clears an Obsidian plugin review warning.

## [0.5.1] - 2026-11-06

### Fixed

- On Linux, Synapse now finds a Claude CLI installed with mise (for example on Omarchy), or anywhere on your `PATH`, instead of failing with "Claude CLI not found". If auto-detect still misses it, set **Claude CLI location** in Settings → Claude. The "No Claude CLI found" message now says so.

### Changed

- Updated the bundled Claude Agent SDK to 0.3.318, so it matches current Claude CLI releases and the version-mismatch warning in Settings → Claude goes away for up-to-date CLIs.

### Security

- Updated `@hono/node-server` to 2.1.6 ([GHSA-rmxm-3fg6-px4f](https://github.com/advisories/GHSA-rmxm-3fg6-px4f), static-path middleware bypass). It belongs to MCP SDK server code the plugin doesn't bundle, so the practical risk to Synapse was nil.

## [0.5.0] - 2026-10-27

### Changed

- Each conversation now keeps its own context: working directory, note, and scope. A new conversation starts at the vault root with the active note as context. Once you send the first message, switching notes no longer changes it, and reopening the conversation from the session list brings its context back.
- To change a conversation's note, click the note name above the input and choose **Use active note** or **Remove note from context**. When you're viewing a different note than the conversation's, the name is underlined with dots.
- Searches scoped to a folder now tell the model that subfolders are included, so smaller local models no longer stop at the top level and widen the search to the whole vault.

### Removed

- The **Auto-update working directory** setting. The working directory no longer follows the active note; you choose it per conversation.

### Security

- Updated two libraries bundled into the plugin: `zod` to 4.6.7 ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), memory exhaustion when validating very large inputs) and `fast-uri` to 3.1.9 (four URI-parsing advisories, including [GHSA-w74x-v6f9-j3xg](https://github.com/advisories/GHSA-w74x-v6f9-j3xg)). The practical risk to Synapse was low.
- Updated `hono`, `body-parser`, `ip-address`, `vite`, and `vitest` to clear the remaining advisories. None of them is part of the installed plugin: the first three belong to MCP SDK server code the plugin doesn't bundle, and the last two are only used for testing.

## [0.4.2] - 2026-10-15

### Changed

- The chat welcome screen now suggests asking Synapse to set itself up: the **synapse-config** skill builds your writing styles, agents and skills from a conversation.

### Fixed

- When a search comes back as a written answer instead of a list of notes (common for questions like "do I already have…?"), the Search tab now shows it as formatted text, with tables and links, instead of raw Markdown in faint italics.

## [0.4.1] - 2026-10-08

### Security

- Updated the Claude Agent SDK to 0.3.287, which brings in fixed versions of the MCP SDK (1.32.1, [GHSA-6qxp-vccf-f47h](https://github.com/advisories/GHSA-6qxp-vccf-f47h)) and `proxy-addr` (2.0.8, [GHSA-jqcg-44mw-7w3h](https://github.com/advisories/GHSA-jqcg-44mw-7w3h)). Synapse doesn't run the affected server code, so the practical risk was low.

## [0.4.0] - 2026-10-08

### Added

- Right-clicking in the editor now shows a single item: **Edit with Synapse** when text is selected, or **Insert with Synapse** when it isn't. Both open a box where you describe what you want. Synapse reads the whole note for context and applies the result directly; press Ctrl+Z to undo. If the note changes while Synapse is working, the result is copied to your clipboard instead.
- Your instructions can name a skill, for example "rewrite this using my writing-style skill", to rewrite text in your own writing style. Synapse can load skills and read files here, but never changes files itself.
- A new **Edit or insert with Synapse** command in the command palette.

### Changed

- When the API's safety filter blocks a request, the notice now explains why, names the model, and lists what to try, instead of showing the raw error.
- Right-clicking a note in the file explorer now shows only **Chat with Claude Synapse**.

### Removed

- The Synapse editor submenu (Edit, Rewrite, Proofread, Use synonyms, Minor/Major revise, Describe, Answer, Explain, Expand, Summarize) and the multi-choice Edit dialog, replaced by **Edit with Synapse**.
- The commands **Edit selection**, **Edit the note**, **Structure and refine**, and the per-action commands (Rewrite, Proofread, …). If you had hotkeys on them, assign one to **Edit or insert with Synapse**.

## [0.3.1] - 2026-10-05

### Fixed

- The local agent endpoint **Test** button now lists the endpoint's models and reports how many are available, instead of failing with a "model not found" error when a specific model isn't installed.
- The **Replace** button in the Initialize confirmation dialog uses Obsidian's current destructive button style.

## [0.3.0] - 2026-10-05

### Added

- A **Search** agent in the starter kit now carries the vault-search instructions and is the default agent for Semantic search. Run **Initialize** to install it; if another agent runs a search, the instructions are added to the prompt so results still render.
- **Initialize** is now shown on both the Feature Map & Agents and Capabilities settings pages. It can reset the Writer and Search agents and the `obsidian` and `synapse-config` skills to their bundled versions, asking for confirmation on each one separately. Your own agents and skills, `writing-style`, `think`, and `settings.json` are never overwritten.

### Changed

- The Basic/Advanced search toggle tooltips now explain what each mode does and what clicking switches to.

### Fixed

- The search prompt uses the vault's configured config folder instead of a hardcoded `.obsidian`.

## [0.2.4] - 2026-10-03

### Fixed

- Search no longer fails when Claude narrates before or after its answer; the JSON result is now extracted from the reply.
- Search now matches file names as well as file contents.
- Dependency advisories for `moment` and `yaml` are resolved.

## [0.2.3] - 2026-10-02

### Added

- `/model` now runs inside Synapse. With no argument it shows the current model and the concrete model each alias (Default, Sonnet, Opus, …) resolves to; `/model <name>` switches the model picker.

### Fixed

- Slash commands and skills typed in the chat (such as `/model`) failed with `Model '…' not found` because Synapse appended the attached note, cursor position and workspace context to them. They are now sent exactly as typed, and their errors show as short messages.

### Changed

- Updated the Claude Agent SDK and other dependencies.

## [0.2.2] - 2026-09-29

### Added

- Synapse now creates a default `_synapse/settings.json` allowing `Read`, so a new vault can read files without prompting. An existing file is never overwritten.
- The `synapse-config` skill documents the `_synapse/settings.json` permission format, so asking Claude to change permissions edits that file instead of `.claude/settings.json`.
- A link to the companion Claude Synapse theme in settings, the README and the wiki.

### Fixed

- **Always allow** could fail to save a rule when `_synapse/settings.json` existed on disk but Obsidian had not indexed it yet. It now saves, and shows a notice confirming where.

## [0.2.1] - 2026-09-25

### Fixed

- Fixed the settings page layout. Each settings page now shows only its own section, stacked at full width, instead of a duplicate tab bar beside the content that overflowed the dialog. Explanatory text lines up with the setting rows.

## [0.2.0] - 2026-09-25

### Added

- The chat thinking box now shows Claude's reasoning text, in a smaller, compact sans-serif style.
- Debug logging when a vault-local `_synapse/` plugin fails to load.

### Changed

- Upgraded the Claude Agent SDK to 0.3.281. On Claude CLI 2.1.261+, vault plugins are sent during initialization, including on the first message after startup.
- The tool approval modal honors the SDK's `suppressAlwaysAllowRule` and `defaultToNo` hints.
- The cost budget now applies per run on Claude CLI 2.1.277+.

### Fixed

- Restored the plan panel on Opus 5 and Sonnet 5 models.
- Resuming a conversation from the sidebar no longer reports the whole conversation's cost as the cost of the next run.
- Runs that finish while their conversation is in the background now save their cost total.

## [0.1.4] - 2026-09-16

### Changed

- Added GitHub build-provenance attestations for the verified release installer assets.
- Addressed community-directory audit findings in the manifest, settings search, SDK timer compatibility, and scoped UI styles.
- Stopped forwarding username and hostname variables in the filtered CLI environment and documented required desktop-agent capabilities.

## [0.1.3] - 2026-09-16

### Changed

- Includes the Claude Synapse identity migration and verified release pipeline prepared for 0.1.2.

### Removed

- Removed the ineffective **Infinite sessions** chat-menu toggle. Conversation compaction is managed by the Claude Agent SDK and Claude CLI.

## [0.1.2] - 2026-09-14

### Changed

- Renamed the public plugin identity to **Claude Synapse** (`claude-synapse`), with a secure migration path from `synapse`.
- Hardened the release workflow with deterministic source, version, generated-asset, and uploaded-asset verification before publication.

## [0.1.1] - 2026-09-14

### Changed

- Maintenance release.

## [0.1.0] - 2026-09-13

Initial release.
