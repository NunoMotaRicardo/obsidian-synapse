# agent-service

Source: `src/agentService.ts` — class `AgentService`. The single place the plugin touches
`@anthropic-ai/claude-agent-sdk`. Every other module goes through this wrapper.

> **Module naming:** The spec filename is `agent-service.md`. The live class and all code references use `AgentService`.

## Module layout

The SDK surface is split across focused files behind an unchanged re-export surface (audit §1,
issue #236) — the architecture rule is about the *SDK import surface*, not one physical file:

| File | Owns |
|---|---|
| `src/agentService.ts` | `AgentService` class, the model layer (`ModelInfo`, `mapSdkModel`, `matchModelTiers`, `FALLBACK_CLAUDE_MODELS`, `INLINE_CHAT_PROFILES`), the delegation MCP server, and the re-export block |
| `src/sdkShims.ts` | The Electron compatibility shims — the top-level `setMaxListeners` wrapper and refcounted `setTimeout` shim (both installed at module load; `agentService.ts` imports this module statically so load order is unchanged). The timer shim covers view disposal that can precede `Plugin.onunload()` as well as direct Agent SDK query-controller aborts; `Plugin.onunload()` releases its lifecycle reference after the SDK process-cleanup grace window. |
| `src/permissions.ts` | `sessionScopePermissions`, `permissionRuleToString`, `extractAllowRuleStrings`, `buildInMemoryPermissionSettings`, `mergeVaultSettingsLayer` |
| `src/session.ts` | The `Session` class and `SessionEvents`/`SessionEvent`, `QueryMetadataCache` + `refreshQueryMetadataCache`, `resolveResumeSessionId`, `sendAndWaitWithAbort`, `autoApproveReadOnlyTools` (+ `READ_ONLY_TOOL_NAMES`), `computeRunCostDelta`, `upsertSessionCostBaseline` (+ `MAX_SESSION_COST_BASELINES`) |
| `src/taskPlanTracker.ts` | `TodoItem`, `TaskPlan`, the four plan-parse functions, and the `TaskPlanTracker` class — see `chat-view.md` for the tracker's consumers |

All of these are re-exported from `agentService.ts`, so consumers (and tests) keep importing
from `../agentService` — no consumer file changed its import specifier. The split-out modules
import SDK types only as `import type` (erased at runtime) or via `agentService`'s re-exports;
`session.ts` imports `AgentService` **type-only** — the runtime import direction is
`agentService.ts` importing `Session` for `createSession()`, so there is no circular runtime
import.

## Responsibilities

- Build query options (`pathToClaudeCodeExecutable`, `env`, `model`, `plugins`, `skills`, etc.)
  and invoke `query()` from the Agent SDK.
- Manage session list/delete/rename via `listSessions()`, `deleteSession()`, `renameSession()`.
- One-shot helpers: `chat()` (ephemeral, no session) and `inlineChat()` (persisted session)
  used by editor actions, search, and bots.
  - `chat()` defaults to a pure text transform (`maxTurns: 1`, `tools: []`, `permissionMode:
    'plan'`).
  - `inlineChat()` defaults to **agentic** behavior: `maxTurns` falls back to
    `DEFAULT_AGENTIC_MAX_TURNS` (50) so multi-step tool use (Read/Glob/Grep loops) can finish.
    Callers name a recurring call shape with the `profile:` option instead of spelling raw
    defaults — see "Named `inlineChat()` profiles" below.
- Re-export all SDK types consumed elsewhere so the SDK import surface stays in one file.
- Track own `ConnectionState` (`'disconnected' | 'connecting' | 'connected' | 'error'`) around
  resolution and first query attempt.

## Agent SDK model

The Claude Agent SDK spawns the `claude` CLI **per query** — there is no persistent connection.
`query()` is the primary entry point and returns an `AsyncGenerator<SDKMessage>`. The plugin
wraps it in `sendAndWaitWithAbort()` for timeout + cancellation.

Key query option fields used:

| Option | Source |
|---|---|
| `pathToClaudeCodeExecutable` | `resolveCliPath()` → `runtimeManager.resolveDefaultCliPath()` |
| `env` | `buildEnv()` — allowlisted env via `cleanEnv()`, plus `ANTHROPIC_API_KEY` for API-key auth |
| `model` | toolbar / agent frontmatter / settings |
| `effort` | Non-empty `settings.reasoningEffort`, passed by chat and Telegram configuration; chat toolbar validates supported levels |
| `thinking` | Chat panel only: `{type: 'adaptive', display: 'summarized'}` unless effort is `none` or the model reports `supportsAdaptiveThinking: false`. Newer models default display to `omitted` (empty thinking text), which would leave the reasoning block blank |
| `systemPrompt` | `{type: 'preset', preset: 'claude_code', append: ...}` for agentic sessions (chat, search, bots); plain strings only for pure text transforms. A plain string **replaces** Claude Code's entire default system prompt, and the model stops using tools — never pass one where tool use is expected. |
| `plugins` | `_synapse/` vault folder registered as local SDK plugin (`{type: 'local', path: ...}`) |
| `skills` | enabled skill names array from toolbar |
| `canUseTool` | tool-approval modal or `approveAll` |
| `onElicitation` | elicitation modal |
| `mcpServers` | delegation MCP server when local backend is available |

## CLI resolution

`AgentService.resolveCliPath()` returns a `ResolvedCliPath`:

1. If `claudeLocation` is non-empty after trimming, use the trimmed path (`source: 'settings'`).
2. Otherwise, call `resolveDefaultCliPath()` from `runtimeManager.ts` which walks the chain:
   global npm → OS links (WinGet, `~/.claude/bin/`) → SDK fallback.

`ensureConnected()` checks API-key presence and `fs.access(resolved.path)` before marking the
service connected. Subsequent calls return immediately while connected; this is not a binary
existence check on every query or a provider-authentication probe. `createQuery()` assumes
readiness was established by its caller (normally `createSession()`).

During that readiness check, `getCliVersion(resolved.path)` is kicked off and, on the very first
`ensureConnected()` call only, awaited with a short cap (see "The first plugin-bearing query still
gets `'initialize'`" under "Plugin delivery" below) rather than left purely fire-and-forget — it
still can't block startup indefinitely (`withTimeout()` guarantees that), just gets a bounded
chance to finish before the first query goes out. On success, the `onVersionInfo` constructor
callback (`VersionInfoCallback`) is fired with `{version, path}`. `main.ts` wires this to a
debug-only trace; the settings UI reads `getVersionInfo()` to display the resolved binary path,
source, and version.

## Plugin delivery (issue #265)

`@anthropic-ai/claude-agent-sdk` is pinned to `0.3.281`. That release adds
`Options.pluginDelivery?: 'argv' | 'initialize'`, controlling how the `plugins` list (the
`_synapse/` vault folder registered as a local SDK plugin) reaches the `claude` CLI process:

- `'argv'` (the SDK default, used when the option is omitted): one `--plugin-dir` flag per
  plugin on the spawned process's command line. Works with any CLI version, but the command
  line grows with the plugin count and Windows refuses to start a process whose command line
  exceeds 32,767 characters.
- `'initialize'`: the plugin list is sent over stdin in the initialize request instead, and the
  CLI is started with `--await-initialize`, so the command line no longer depends on the plugin
  count. Requires Claude Code **2.1.261 or newer** — an older CLI exits at startup with an
  unknown-option error if given this option at all.

`routeQueryOptions()` (the single choke point every real SDK query passes through — `chat()`,
`inlineChat()`, and `createQuery()`/`Session.send()` all route through it) sets
`pluginDelivery: 'initialize'` only when both hold:

1. the outgoing options carry a non-empty `plugins` array, and
2. `isCliVersionAtLeast(this.cachedCliVersion, '2.1.261')` is `true`.

`cachedCliVersion` can be `undefined` early in a session's life (before `ensureConnected()`'s
version check has resolved) — `isCliVersionAtLeast()` returns `undefined` in that case (and for
any unparseable version), which this gate treats the same as "known to be older": the option is
simply omitted, keeping the safe `'argv'` default. The gate lives in `routeQueryOptions()` rather
than at each of the several `query()` call sites so there is exactly one place that knows the
minimum version.

**The first plugin-bearing query still gets `'initialize'` (issue #266 follow-up).**
`ensureConnected()` used to kick off `getCliVersion()` purely fire-and-forget and return
immediately, so `cachedCliVersion` was reliably still `undefined` when the very first
`routeQueryOptions()` call of the plugin's life ran — that first query (often the first message
of the first chat session after startup) always fell back to `'argv'` even on a CLI new enough for
`'initialize'`. `ensureConnected()` now awaits that same version-check promise, capped at
`CLI_VERSION_CHECK_TIMEOUT_MS` (1.5s) via the pure `withTimeout()` helper (`runtimeManager.ts`,
unit-tested in `test/runtimeManager.test.ts` — never rejects; a timeout or an inner rejection both
resolve to `undefined`, and the `.then()`/`.catch()` side effects that populate `resolved.version`
and fire `onVersionInfo` still run whenever the check eventually settles, win or lose the race).
This only affects the very first `ensureConnected()` call in the plugin's life: every later call
short-circuits at the top of the method (`if (this.state === 'connected') return;`) before reaching
the version check at all, so no per-query latency is added past that first one. `createQuery()`
stays fully synchronous — the least invasive fix, since `Session.send()` calls it directly inside
an already-`async` callback and making `createQuery()` itself `async` would ripple into every
caller's control flow for no benefit, given `ensureConnected()` is already awaited before any
`Session` is constructed (`createSession()`) or any one-shot `chat()`/`inlineChat()` query runs.

**Settings delivery.** Inline `settings` (the plugin-folder `settings.json` layer) can hold
credentials in `env`, and on the command line other users of the machine can read them. When a query
carries `settings`, `routeQueryOptions()` sets `settingsDelivery: 'initialize'` (stdin) on a CLI known
to be **2.1.327 or newer**. Otherwise, including an unknown version, it sets `'argv'` explicitly: an
older CLI exits at startup on `'initialize'`, which a future SDK release makes the default.

**Plugin load diagnostics (issue #269 AC-3).** `pluginDelivery: 'initialize'` moves plugin loading
off the command line, but a plugin the CLI silently fails to load under that mode would otherwise
show up to the user only as missing skills/agents with no error and no clue why. `createQuery()` —
the only call site that both routes through this gate and hands its raw `Query` handle back to a
caller (the chat panel, via `Session.send()`) — checks for that failure once the query has
started: when `routedOptions.pluginDelivery === 'initialize'`, it calls the returned `Query`'s
`initializationResult()` and, if `plugins_applied === false`, logs it through `debugTrace()`. This
is fire-and-forget (`void stream.initializationResult().then(...).catch(...)`, never awaited) so it
cannot block or slow the stream the caller is about to consume; any rejection (an older CLI, a
query that closed before the check resolved, etc.) is swallowed the same way, logging through
`debugTrace()` rather than throwing.

`chat()` and `inlineChat()` route through the same `routeQueryOptions()` gate but don't expose
their raw `Query`/stream handle to their own caller the way `createQuery()` does — adding the same
check there would mean plumbing a new return value or callback through both methods' public
signatures for a condition neither currently triggers (neither passes a non-empty `plugins` array
today, since neither is used to run a vault-scoped `_synapse/` plugin). The check is therefore
scoped to `createQuery()` only; if either helper ever gains a `plugins`-passing caller, this is the
first place to revisit.

**Decisions not adopted (issue #265 AC-4):**

- **`verbatimPrompts`**: not adopted. It also strips CLAUDE.md, rules, skill and tool listings
  from the prompt, which would weaken the Telegram bot in particular — its `/start`, `/new`, and
  `/help` commands are handled before the SDK ever sees the message, and its safety control is
  the numeric user allowlist (`telegramBot.ts`), not prompt content. Losing tool/skill listings
  for every other caller (chat panel, editor actions) is not worth it for a feature none of them
  need.
- **`permissionPrompts: 'none'`**: not adopted. The bot and other unattended runs already use
  `bypassPermissions` (`unattendedBypass`), so there are no prompts left for this option to deny
  in the first place — it would be a no-op for the paths that need it and an unnecessary behavior
  change for attended ones.
- **Plan-mode `canUseTool` change (0.3.269: writes always go through `canUseTool` in plan mode)**:
  no effect on this plugin. All plan-mode calls here pass `tools: []`, so there are no write tools
  in scope for the new behavior to intercept.

## Auth model

Dual auth via `buildEnv()`:

- **Subscription (OAuth):** The plugin does not inject a settings API key. `cleanEnv()` still
  inherits allowlisted environment variables, including `ANTHROPIC_` and `CLAUDE_` prefixes, so
  existing process credentials or endpoint variables are not explicitly cleared (local-model
  calls are the exception — see the `buildEnv(modelId?)` bullet below). The CLI
  manages its own OAuth login.
- **API key:** `ANTHROPIC_API_KEY` is injected into the subprocess env from `auth.apiKey`.

## Session-scoped permission updates

`sessionScopePermissions(suggestions: PermissionUpdate[]): PermissionUpdate[]` maps each CLI-
suggested `PermissionUpdate` to `{...u, destination: 'session'}`. Every variant of the SDK's
`PermissionUpdate` union carries `destination` (`'userSettings' | 'projectSettings' |
'localSettings' | 'session' | 'cliArg'`), so the spread is type-safe with no per-variant switch.

The CLI's `canUseTool` suggestions are not safe to echo back unfiltered: for directory-shaped
grants (e.g. approving a read on an out-of-vault attached folder) the CLI suggests
`'localSettings'`, which the SDK writes to `<cwd>/.claude/settings.local.json` — inside the vault,
for chat sessions — including blanket, drive-wide grants such as `Read(//d//**)`. Forcing
`'session'` keeps the approval in effect only for the rest of the current conversation (so the
user isn't re-prompted for the same path) without ever persisting a rule to disk.

`ToolApprovalModal`'s **Allow** and **Always allow** buttons (`src/modals/toolApprovalModal.ts`)
are the sole callers — both reach `sessionScopePermissions()` and the `PermissionUpdate` type through this module's
re-exports rather than importing the SDK directly. See `chat-view.md`'s "Tool approval never
persists to disk" section for how `SynapseView.buildSessionConfig()`'s `permissionHandler` uses
this (and why its auto-allow branch sends no `updatedPermissions` at all instead). A deliberate
*persistent* grant is a separate mechanism: the modal's **Always allow**
button calls `persistToolApprovalRules()` (`src/configWriter.ts`), which writes the same rule
string(s) `permissionRuleToString()`/`extractAllowRuleStrings()` (below) derive directly into
the plugin folder's `settings.json` `permissions.allow` — the settings layer described below.
The vault settings layer (below) reads and merges that file; nothing in `agentService.ts` ever writes to it.

**`suppressAlwaysAllowRule` overrides all of the above (issue #268).** SDK 0.3.268's `CanUseTool`
options carry two risk hints the CLI attaches to individual asks: `defaultToNo` (must not be
approvable by a single stray keystroke) and `suppressAlwaysAllowRule` (the rule this ask's
suggestions would produce grants more than the ask's own action — e.g. a dangerous-`rm` check).
Both are re-exported unchanged as part of `PermissionHandler`'s options (no new type needed here —
`CanUseTool`'s own fields already carry them through this module's re-export). When
`suppressAlwaysAllowRule` is set, `ToolApprovalModal` neither shows **Always allow** nor attaches
`updatedPermissions` to a plain **Allow** — see `resolveToolApprovalPresentation()`'s doc comment
in `toolApprovalModal.ts` for the full hint → presentation mapping (the modal forwards only
`addRules`/`'allow'` suggestions in `updatedPermissions`), unit-tested in
`test/toolApprovalModal.test.ts`. `SynapseView.buildSessionConfig()`'s `permissionHandler` also
skips the in-memory `sessionToolGrants` accumulation described below for the same ask, so nothing
downstream re-derives a broader rule than the CLI itself ruled unsafe to persist.

### In-memory tool-approval grants across the per-`send()` respawn

`destination: 'session'` above only covers the **current CLI process**. The Agent SDK spawns a
fresh `claude` process on every `Session.send()` call (resuming by session id, not by keeping a
process alive) — see "Agent SDK model" below. That respawn does not inherit the previous
process's session-scoped grant, so in **ask** mode a user approving an out-of-vault read was
re-prompted for the identical path on every subsequent turn of the same conversation.

The fix carries approved grants **in memory**, for the life of the conversation, and re-injects
them into every query rather than relying on the CLI's own process-local state:

- `extractAllowRuleStrings(suggestions: PermissionUpdate[]): string[]` converts only `addRules`
  updates with `behavior: 'allow'` into rule strings (`permissionRuleToString()`: `toolName`
  alone, or `toolName(ruleContent)` — the same syntax the CLI itself writes to
  `settings.local.json`). Every other update type (`replaceRules`, `removeRules`, `setMode`,
  `addDirectories`, `removeDirectories`) and any non-`'allow'` behavior is skipped — there is no
  faithful way to represent "replace" or "remove" semantics against a purely additive in-memory
  accumulator.
- `buildInMemoryPermissionSettings(grants, existing?): Options['settings']` builds the inline
  `{permissions: {allow: [...]}}` object the SDK loads into its highest-priority user-controlled
  "flag settings" layer (`Options.settings`, equivalent to the CLI's `--settings` flag) — merging
  with a pre-existing object `settings` value rather than clobbering it (no caller sets one today,
  but a future one might). A pre-existing *string* `settings` (a file path) is left untouched,
  since folding an in-memory list into a file on disk would mean writing to it — exactly what this
  feature must never do.
- `Session.applyToolGrants(grants)` merges the grants into the live `Session`'s config in place
  (via `buildInMemoryPermissionSettings()`, against that session's own `settings` — the merge lives
  here because `config` is private, so a caller could only pass a grants-only object and would drop
  anything else the session was built with), so a grant added
  mid-conversation reaches the *next* `send()` on the same (un-rebuilt) `Session` object — `send()`
  always reads `this.config` fresh on each call.

The accumulator itself (`SynapseView.sessionToolGrants`) and the call sites that populate/consume
it live in the view layer — see `chat-view.md`'s "In-memory tool-approval grants" for where the
set lives, how it survives a `configDirty` `Session` rebuild, and when it's cleared. Nothing here
is ever written to disk; the grants die with the conversation. The vault settings layer (below)
merges *underneath* whatever this produces — rather than
adding a second, separate merge point.

## Vault settings layer

The plugin folder's `settings.json` (`<configDir>/plugins/claude-synapse/settings.json`) is the plugin's own settings layer — **per device** (it is not in the synced, user-visible `_synapse/` folder) and independent of a session's `cwd`. It is applied inside `AgentService`; the plugin writes it only for **Always allow**, the first-run default, and the one-time migration from the legacy `_synapse/settings.json` (`config-writer.md`).

**Applied at a single choke point, not threaded through every caller.** All three real query
paths — `chat()`, `inlineChat()`, and `Session.send()` (via `AgentService.createQuery()`) — funnel
through the private `routeQueryOptions(options, app?)`, which already resolves the bound model and
merges the delegation MCP server. The vault settings layer is merged there too, so none of the ~7
call sites that build `Options` (`chat-view.md`'s `buildSessionConfig()`,
`editorMenu.ts`, `editModal.ts`, `searchPanel.ts` x2, `telegramBot.ts`) needed to change their own
settings-building logic — they only needed to pass the `App` handle they already have (see
"Caller wiring" below).

**Read as a parsed object, never the path-string form.** `Options.settings` accepts `string |
Settings`; `AgentService` always resolves to the object form. This is deliberate, not incidental:
`buildInMemoryPermissionSettings(grants, existing)` (above) treats a *string*
`existing` as an untouched passthrough — folding an in-memory grant list into an arbitrary file
path would mean writing to it, which that feature must never do. Passing the vault layer as a
path string would silently defeat that merge (session grants would vanish into the ignored-string
branch) the moment a caller's `settings` became a path. Reading and parsing the file plugin-side
keeps everything on the object-merge branch.

- **`getSynapseSettingsPath(app): string`** (`vaultPaths.ts`) derives `<basePath>/<configDir>/plugins/claude-synapse/settings.json`
  — pure path derivation, no fs access, matching `getSynapsePluginConfig()`'s existing pattern.
  `vaultPaths.ts` stays dependency-free (no `node:fs`, no internal imports) per its own spec.
- **`AgentService.loadVaultSettings(app): Settings | undefined`** does the actual read: a
  synchronous `fs.statSync`/`fs.readFileSync`/`JSON.parse` (desktop-only plugin, tiny file — a
  sync read keeps `routeQueryOptions()`, which every query passes through, synchronous). Cached
  per-instance by `{path, mtimeMs}` (`vaultSettingsCache`) so an edit to the file is picked up on
  the very next query (AC-5) without re-parsing an unchanged file on every turn. `fs` is imported
  statically (`import * as fs from 'node:fs'`) rather than through the lazy `window.require` gate
  used elsewhere in this file for `node:fs/promises` — that gate exists for a one-time async
  fallback off the hot path (`ensureConnected()`); this method runs on every query build and must
  stay synchronous, and a static import also works in the test environment where
  `window.require` is unavailable.
  - **Absent file → `undefined`, silently** (AC-2): a missing settings file is
    silently ignored. (The plugin only seeds it on first run — `seedDefaultVaultSettings()`.)
  - **Malformed JSON → `undefined`, with exactly one `[synapse]`-prefixed `Notice` + `debugTrace`**
    (AC-4): the query proceeds without the layer rather than crashing. A second `Map` keyed by
    path (`malformedSettingsWarnedAt: Map<string, number>`) tracks the mtime of the last warning,
    so repeated queries against the same broken file warn once, not once per turn; a new mtime
    (the user edited the file, whether fixed or re-broken) clears the dedup and allows one more.
- **`mergeVaultSettingsLayer(vaultSettings, existing?): Options['settings']`** (exported, pure)
  merges the vault object underneath whatever `Options.settings` the caller/session already
  carries. `vaultSettings` is always the base; `existing` is layered on top:
  - `permissions.allow`/`deny`/`ask` are **unioned**, not one side replacing the other — this is
    what makes AC-3 hold: a session's in-memory tool-approval grant
    (`Session.applyToolGrants()` -> `buildInMemoryPermissionSettings()`, folded into
    `this.config.settings` before `send()` ever reaches `routeQueryOptions()`) only ever *adds*
    to `permissions.allow`, so unioning both sides means the vault's own `deny`/`ask` rules
    survive that merge instead of being dropped by it.
  - Every other top-level key prefers `existing`'s value when both sides set it (plain object
    spread, `existing` last) — a caller's/session's explicit setting wins on conflict, per the
    issue's decision.
  - If `existing` is a settings *file path* rather than an object, it's returned unchanged — same
    defensive convention as `buildInMemoryPermissionSettings()`'s `existing` handling, for the
    same reason (no way to fold an object into an arbitrary path without writing to it). No
    caller in this codebase sets a string `Options.settings` today.

**Caller wiring.** `routeQueryOptions(options, app?)` only applies the layer when `app` is
present — `AgentService` holds no `App` reference of its own (architecture rule: SDK/session
plumbing stays UI-agnostic), so every caller passes its own handle:

- `chat()` has an `app?: App` option — unused for anything else (no vault tools offered by this one-shot helper).
- `inlineChat()`/`Session.send()` have `app?: App`. `SynapseView` passes
  `app: this.app` unconditionally on every `Session.send()` call, and `searchPanel.ts`'s two
  `inlineChat()` calls pass `app: this.app` — no change needed for the chat
  panel or search. `editorMenu.ts` (9 call sites), `editModal.ts`, and
  `telegramBot.ts` pass `app` to
  `inlineChat()` purely to make the vault path derivable — none of
  their own settings-building logic changed.
- Passing `app` alone does not by itself grant tool access — a caller must also supply
  `canUseTool` (see "Wiring `inlineChat()`'s callers" under "Local models" below); every site
  that passes `app` for vault-path derivation still omits `canUseTool`, so no new tool access
  opens up as a side effect.

**`settingSources` default.** `routeQueryOptions()` also defaults
`Options.settingSources` to `['user', 'project']` when a caller hasn't set one, dropping the Agent
SDK's own default of `['user', 'project', 'local']`:

- **`'local'` is dropped.** It maps to `<cwd>/.claude/settings.local.json` — a file the plugin no
  longer writes but that can still exist and silently apply if `cwd` happens to contain one
  (including stale drive-wide grants). Dropping it closes
  that leak without adding a settings toggle: the plugin never reads or writes
  `.claude/settings.local.json` itself, so there is nothing for a user to configure.
- **`'project'` is kept** so a vault-root `.claude/settings.json` and any vault `CLAUDE.md` still
  load — the Agent SDK requires `'project'` in `settingSources` for `CLAUDE.md` to be picked up at
  all. Nothing in `src/` depends on this today, but a vault owner may have one.
- **`'user'` is kept** so the user's global `~/.claude/settings.json` keeps applying exactly as it
  does today.
- **A caller-set `settingSources` always wins** — the default only fills in when `options.settingSources`
  is unset, same "caller's explicit value wins" convention as the rest of `routeQueryOptions()`.
- This is orthogonal to the vault-settings layer above: the plugin settings file is read and merged
  by the plugin directly into `Options.settings` (the higher-priority flag-settings layer, per the
  SDK's own precedence), never through `settingSources`/`SettingSource` — so this default has no
  effect on whether the plugin settings file applies.

## Named Agent Model Binding & Routing

Named agents parsed from `_synapse/agents/*.md` (`configWriter.ts`'s `scanAgents()`, into
`AgentConfig[]`) carry an optional `model` binding (Claude model alias or local backend model ID).

This resolution does not happen inside `AgentService`. `resolveModelForAgent(agent, models,
fallback)` (`view/sessionConfig.ts`) matches the agent's `model` string against the available
`ModelInfo[]` and falls back to the caller-supplied default when nothing matches. The tier
search itself — exact id/name/`resolvedModel` match, then substring, then a `haiku`/`sonnet`/
`opus`/`flash`/`pro` keyword fallback — is **one shared function owned by this module**
(the Default row's empty id is ignored by the substring step, so it cannot absorb every name):
`matchModelTiers(target, models)` (`agentService.ts`, audit rec 4), which
`AgentService#resolveValidModel` delegates to as well (see "Model list mapping" above);
`resolveModelForAgent` is a thin wrapper keeping only its own `!agent?.model` → `fallback`
precondition and `?? fallback` semantics.

`resolveValidModel()` adds two rules of its own. With a local agent endpoint configured, the
endpoint's rows are not candidates, so a Claude id never drifts onto a local model. An unmatched
name resolves to `undefined` (the CLI picks its default), except that before the model list is
fetched a `claude-*` id or family alias is passed through unchanged.

Callers resolve the model this way *before* building `Options` — `configToolbar.ts`,
`synapseView.ts`, `searchPanel.ts`, and `telegramBot.ts` all call it directly — so by the time
`AgentService.routeQueryOptions(options, app?)` (private; see "Vault settings layer" above) runs,
`options.model` is already the resolved id. `routeQueryOptions()` takes no `agentDef` parameter.

## Dynamic Delegation via MCP Tool

Tier-1 Claude sessions can dynamically delegate sub-work to a cheap/local-backed agent using
an in-process MCP server (`delegation`), implemented with `createSdkMcpServer()` + `tool()`.

- **Gating:** Gated on `isLocalAgentEndpointConfigured()`. If no local agent endpoint
  is configured, the delegation server is omitted from query options.
- **Tools exposed:** `cheap_generate` (single prompts/sub-tasks) and `bulk_summarize`
  (multi-item summaries). `bulk_summarize` runs at most three sub-queries at once (each is a
  separate CLI process), returns results in item order, limits each item to five minutes, and
  forwards the tool call's abort signal: once cancelled, running items are aborted and no more
  are started. A failed or cancelled item is reported as `Item failed: …` without affecting the
  others.
- **Routing:** the tool handler resolves the endpoint's default model
  (`resolveEndpointDefaultModel()`, the first entry of `fetchEndpointModels()`'s catalogue) and
  delegates via `chat()` — the same real-Agent-SDK path a direct local-model chat query takes.
- **Caching:** the resolved default model ID is cached per base URL; call
  `clearDelegationCache()` when the endpoint config changes. The server itself is **not**
  cached: the SDK connects the instance to each query's transport and an instance accepts only
  one, so sharing it would leave an overlapping query without the tools.

`routeQueryOptions()` automatically merges the delegation MCP server into `mcpServers` whenever
the local agent endpoint is configured.

## Messages sent during a run

`Session.send()` runs each query with a streaming input (`src/runInput.ts`) instead of a string
prompt, so `Session.steer()` can write more messages with `priority: 'next'`. The CLI folds one
into the running turn at its next step, or answers it in a following turn of the same process.

- The CLI's `command_lifecycle` `started` message (not in the SDK's message union) marks when a
  message is read: `user.message_delivered` is dispatched and the answer text restarts.
  `user_message_uuids` on the result is the fallback.
- The input closes at a result that leaves no steered message unread, or that is an error, follows a
  stop, or lacks `user_message_uuids`.
- Unread messages are dispatched as `user.messages_dropped`. `abort()` does so at once and
  interrupts with `cancelQueued`; if the CLI still lists queued messages, the process is aborted.
- One run can therefore end in several results: `assistant.run_result` reports the run's totals, and
  the run ledger records one entry with summed tokens and turns.

## Cancellation and timeouts

Both `chat()` and `inlineChat()` use `sendAndWaitWithAbort(fn, options)`:

- Wraps execution with an `AbortController`.
- Optional `timeoutMs` — sets a timer that aborts through `abortWithSetTimeoutShim()` on expiry.
  This is cooperative cancellation, not a `Promise.race` that forcibly ends arbitrary work.
- Optional external `signal` — forwarded to the controller.
- On any error (timeout, connection, CLI failure), the controller is shim-aborted before
  rethrowing. A `timedOut` flag distinguishes timeout aborts from user-initiated ones.

`Session.abort()` is used by `synapseView.ts` to cancel in-flight work when a `session.error`
event is received, and also by the interactive loop turn/token guardrails (see below). It prefers
a graceful `Query.interrupt()` control request over hard-aborting the `AbortController`, falling
back to the latter only when there's no in-flight query or `interrupt()` fails — see "Electron
`.unref()` compatibility" below for why.

## Run cost reporting

`Session.convertToSessionEvent()` dispatches a new `assistant.run_result` event
(`{totalCostUsd, numTurns, costUnknown?, limit?}`) whenever an SDK `result` message carries a numeric
`total_cost_usd` — for both success and error results, since an aborted/failed run can still
have accrued cost. Dispatched in addition to (not instead of) the existing `session.error`
mapping for error results.

**Cost limit.** The SDK only reports `total_cost_usd` on the terminal `result` message, so the
plugin cannot cancel on cost itself. Instead `Session.send({maxBudgetUsd})` passes a positive
value as `Options.maxBudgetUsd` for that call, and the CLI stops the run (it can overshoot by the
step in progress). Queries routed to the local endpoint never carry it, and report `costUnknown`: the
CLI's dollar figure for them is not what they cost. The turn and token thresholds (`chat-view.md`) stay plugin-side, fed by
`assistant.turn_start` and `assistant.usage`.

A run ended by `abort()` dispatches `session.idle` with `stopped: true` and no `session.error`, even
though the CLI answers the interrupt with an `error_during_execution` result.

A result of subtype `error_max_budget_usd` or `error_max_turns` dispatches `session.error` with
`limit: 'budget' | 'turns'` and a complete message to show as is. If the SDK then also throws,
`send()` resolves without a second `session.error`.

`costUnknown` is set when the per-run figure cannot be derived: the call resumed a conversation,
no earlier total is known, and the CLI reports cumulative totals or its version is unknown
(`isRunCostKnown()`).

**Cumulative vs. per-run `total_cost_usd` (issue #264):** `Session.send()` spawns a fresh CLI
process per call, resuming the prior conversation via `resume`. Through CLI 2.1.276,
`total_cost_usd` on a resumed/forked session's `result` message was itself per-run — each call
reported only that run's own cost, matching `loopCostThresholdUsd`'s "per single run" contract
(`settings.ts`). CLI 2.1.277 fixed a bug that made it start at zero on a resume/fork, which as a
side effect turned it into the *whole conversation's* cumulative cost — every `send()` on an
already-resumed session now reports the running total, not that call's own cost. Left
unhandled, this made the "over budget" notice (`synapseView.ts`'s `assistant.run_result`
handler) fire on every turn once a conversation, rather than any single run, crossed the
threshold.

`Session` tracks `lastCumulativeCostUsd` (the last `total_cost_usd` it has seen) and reports
`computeRunCostDelta(total, lastCumulativeCostUsd, cliVersion)` instead of the raw value,
gated on the resolved CLI's version rather than a value-shape heuristic (round 2 review of
issue #264 — an earlier version compared `total` against the previous baseline and treated it
as cumulative whenever it hadn't dropped, which misread an old CLI's next run as cumulative
whenever that run happened to cost more than or equal to the previous one, e.g. run 1 = $0.10,
run 2 = $0.15 understated as a $0.05 delta instead of the real $0.15):

- `runtimeManager.ts` exports `isCliVersionAtLeast(version, minVersion)`, a small pure
  dotted-version comparison (missing trailing components treated as `0`) returning `true`,
  `false`, or `undefined` when either string can't be parsed (e.g. `'unknown'`).
- `AgentService.cachedCliVersion` is a synchronous getter over the version `ensureConnected()`'s
  fire-and-forget `getCliVersion()` check has already resolved (or `undefined` before that
  completes) — reading it never triggers a version check or blocks `send()`, satisfying "don't
  do a blocking check on every send."
- `computeRunCostDelta(total, prevCumulativeUsd, cliVersion)`: `prevCumulativeUsd === undefined`
  (this `Session`'s first result) always returns `total` as-is, regardless of version — nothing
  to diff against yet either way. Otherwise `isCliVersionAtLeast(cliVersion, '2.1.277')` decides
  directly: `true` -> `Math.max(0, total - prevCumulativeUsd)` (cumulative, clamped so a
  same-process rounding blip can't go negative); `false` -> `total` unchanged (known-old CLI,
  genuinely per-run); `undefined` (version not yet known, or unparseable) -> falls back to the
  old "total >= previous" heuristic, since there's no better signal available in that case.

`lastCumulativeCostUsd` is always advanced to `total` afterward, whichever branch fired, so the
next result has the right baseline regardless of CLI version.

**Surviving a `configDirty` rebuild (AC-4):** `ensureSession()` (`synapseView.ts`) tears down and
rebuilds the live `Session` on a config change (model/agent/reasoning/etc.), the same rebuild
that seeds `resume` via `resolveResumeSessionId()`. Without carrying the cost baseline across
that rebuild too, the freshly constructed `Session`'s `lastCumulativeCostUsd` would start
`undefined`, and its first result — on a CLI new enough to report cumulative totals — would be
read as this run's own cost when it's actually the whole resumed conversation's cost so far.
`Session` exposes its current baseline via the `cumulativeCostUsd` getter; `ensureSession()`
reads it from the outgoing session before tearing it down and passes it to
`AgentService.createSession()`'s optional `initialCumulativeCostUsd` parameter, which seeds the
new `Session`'s constructor.

**Cold resume from the sidebar (issue #269 AC-1):** `sessionSidebar.ts`'s cold resume path
(picking an old conversation from the sidebar that isn't already a live `activeSessions` entry)
has no live `Session` object to read a baseline from — only a session id and transcript on disk.
Rather than parsing the transcript's own accumulated cost (not cheap: it means walking the whole
JSONL history), the baseline is persisted separately, per session id, every time it's known:

- `SynapseView`'s `assistant.run_result` handler (`handleSessionEvent()`) calls
  `saveSessionCostBaseline(sessionId, cumulativeCostUsd)` after every run of the *foreground*
  session, using `Session.cumulativeCostUsd` (the raw last-seen `total_cost_usd`, not the
  per-run delta already reported in that event's own payload). This keeps `session.ts` itself
  free of any storage concern — `Session` only exposes the value via its existing
  `cumulativeCostUsd` getter (see "Surviving a `configDirty` rebuild" above); the view layer
  decides when and where to persist it.
- `saveSessionCostBaseline()` writes into `SynapseSettings.sessionCostBaselines` (`settings.ts`)
  — plain plugin data, not a secret, so it follows the `sessionNames` persistence pattern
  (`data.json`, not `SECURE_FIELDS`'s local-storage path) rather than the auth/token fields.
  `upsertSessionCostBaseline(baselines, sessionId, cost, maxEntries?)` (`session.ts`, re-exported
  from `agentService.ts`) is the pure map-update: it re-inserts the touched session id at the end
  (insertion order tracks recency) and evicts the least-recently-touched entries once the map
  exceeds `MAX_SESSION_COST_BASELINES` (50), so the settings file doesn't grow unbounded across a
  long-lived vault's session history. Deleting a session from the sidebar
  (`SessionSidebarController.deleteSessionById()`) also drops its entry, since a deleted session
  id can never be cold-resumed again.
- `sessionSidebar.ts`'s cold-resume `createSession()` call reads
  `plugin.settings.sessionCostBaselines?.[sessionId]` and passes it as `initialCumulativeCostUsd`.
  `undefined` when the session has never reported a result before (a session that was cold-resumed
  without ever being sent a message in *this* process, or whose entry aged out of the bounded
  map) — in that case the first `assistant.run_result` after the resume still reports the whole
  conversation's cumulative cost as if it were the new run's own cost (CLI >= 2.1.277 only), same
  as before this fix; every result after that is a correct per-run delta once `lastCumulativeCostUsd`
  has a baseline from within the same `Session` instance.

**A session still running in the background (issue #271 follow-up):** `BackgroundSession.attach()`
(`view/backgroundSession.ts`) does subscribe to `assistant.run_result`, but only to persist the
baseline — it never renders the "over budget" notice or any other cost UI while hidden, since it
owns no DOM (see "Background-session state ownership" in `chat-view.md`). On that event it reads
`Session.cumulativeCostUsd` (the same raw last-seen `total_cost_usd` the foreground path uses,
not the per-run delta already in the event payload) and, if it's known, calls
`BackgroundSessionCallbacks.onRunResult(cumulativeCostUsd)`. `SessionSidebarController` supplies
that callback when it attaches a backgrounded session, forwarding straight to
`SynapseView.saveSessionCostBaseline(bg.sessionId, cumulativeCostUsd)` — the same persistence
path (and the same `upsertSessionCostBaseline()` map update) the foreground `assistant.run_result`
handler uses. This keeps `BackgroundSession` itself free of any settings/storage concern (it only
calls a callback, same pattern as `onIdle`/`onError`) while ensuring a run that finishes hidden
still updates the baseline before a plugin reload, rather than overstating the next cold resume.

## Run ledger

Every query `AgentService` starts is wrapped by `recordRun()` (`runRecorder.ts`), which appends
one entry to `RunLedger` (`runLedger.ts`) when the query reports its `result`, or when it ends
without one after having answered (stopped or broken off). This is the only capture point, so no
surface records twice. Recording is not awaited and its failures are swallowed (`debugTrace`).

**File.** `<configDir>/plugins/claude-synapse/run-ledger.jsonl`, one JSON object per line, next to
`data.json` and outside the vault's notes. Appends are serialized; once a day the file is rewritten
without entries older than 90 days and without unreadable lines.

| Field | Content |
|---|---|
| `ts` | When the run ended (ISO 8601) |
| `surface` | `chat`, `background` (a chat hidden when it ended), `telegram`, `editor` or `search`; delegation sub-queries count as `chat` |
| `status` | `success`, `error`, `max_turns`, `max_budget` or `stopped` |
| `model`, `sessionId` | When known |
| `costUsd` | This run only; absent when unknown |
| `sessionTotalUsd` | The session total the CLI reported, used to derive the next run's cost |
| `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens` | Main conversation only (`result.usage`) |
| `turns` | `result.num_turns` |

It never holds prompts, replies, note names or paths, and nothing is sent anywhere.

**Cost.** A new session records `total_cost_usd`. A resumed one records the difference from the
latest known total for that session (ledger, or the baseline `Session` holds). `costUsd` is left
out when that cannot be derived (unknown CLI version or earlier total, or a total that went
backwards), when there is no result, when a failed result reports zero, and for local endpoint
models, whose CLI dollar estimate is not what they cost.

`RunLedger.summary()` sums the local calendar day and the last 7 calendar days including today.

## Compaction event mapping

`Session.convertToSessionEvent()` converts SDK `compact_boundary` system messages
(`SDKCompactBoundaryMessage`) into `session.compaction_complete` events carrying:
- `preCompactionTokens: compact_metadata.pre_tokens`
- `postCompactionTokens: compact_metadata.post_tokens` (optional in the SDK)
- `durationMs: compact_metadata.duration_ms` (optional in the SDK)
- `trigger: compact_metadata.trigger` (`'manual' | 'auto'`)

The SDK emits `compact_boundary` only upon reaching the compaction boundary; there is no
corresponding "compaction starting" signal from the SDK, so `session.compaction_start` is not
dispatched. There is also no failure payload: the SDK only ever emits this message on success,
so the event carries no success/failure flag. If a failure signal is ever added to the SDK, the
event should gain a field for it then rather than carrying a permanently-true one now.

## Attachment delivery

`query()`'s `Options` has no top-level `attachments` field (`prompt` is
`string | AsyncIterable<SDKUserMessage>`), so `AgentService`/`Session` do not accept or forward
any `attachments` parameter. Callers (the chat
view, editor image actions, the Telegram bot) instead inline attachment paths directly into the
prompt string — see `chat-view.md`'s "Attachment delivery" section for the chat-view mechanism
(`buildPrompt()`, `materializeBlobAttachments()`, `computeAdditionalDirectories()` in
`sessionConfig.ts`).

`Session.send({prompt, additionalDirectories?, timeoutMs?})` accepts an optional
`additionalDirectories` list for a single send() call, merged (deduped) with the session's own
`config.additionalDirectories` from `Options` before being passed to `query()` — this grants the
SDK read access to attachment paths that fall outside the session's `cwd` (out-of-vault absolute
paths, OneDrive-synced folders, or clipboard-blob temp files under `os.tmpdir()`) without
widening what's readable when no such attachment is present in a given turn.

There is no `images` parameter: every
model, Claude or local, reads image attachments via the agentic `Read` tool on an inlined path,
same as the rest of `chat-view.md`'s "Attachment delivery" mechanism above.

### Adaptive indexing/search timeouts

`getAdaptiveTimeout(app, scopePath, configuredTimeoutSec)` (`view/sessionConfig.ts`, not
`agentService.ts`) calculates the client-side timeout dynamically based on the number of files in
scope:

- Formula: `Math.max(120_000, Math.min(600_000, 30_000 + fileCount * 200))` (floor 120s, cap 10m)
- The result is compared against `providerRequestTimeout` (settings, seconds → ms) and the
  larger value is used.

## Session event map

`Session.dispatch()`/`Session.on()`, and `AgentService.createSession()`'s `onEvent` callback, are
generic over `SessionEvents` — a `Record`-like interface mapping each dispatched event name (the
exact string literals `Session.convertToSessionEvent()` and `Session.send()` use) to its payload
type:

```ts
dispatch<K extends keyof SessionEvents>(type: K, data: SessionEvents[K]): void;
on<K extends keyof SessionEvents>(type: K, handler: (data: SessionEvents[K]) => void): () => void;
```

An event name not in `SessionEvents`, or a payload that doesn't match the declared shape for that
name, is a **compile error** at both the dispatch site and every `on()` call site. Each payload
type was derived from what the producer actually sends and
what the consumer(s) actually read, not from what might be useful later; see `SessionEvents`'
doc comment in `agentService.ts` for the full list.

`SessionEvents` does not include `assistant.reasoning` (nothing dispatches it —
`assistant.reasoning_delta` is the live reasoning event) or a `reasoningText` field on
`assistant.message` (no producer in `agentService.ts` sets it; the dispatch is always `{content}`).

**Partial registration is intentional, not a gap to close.** `SessionEvents` describes every
event a `Session` can dispatch; a given `session.on(...)` call site is free to subscribe to a
subset (`BackgroundSession.attach()` deliberately omits `session.init`, `session.compaction_complete`,
and `session.metadata` — see "Query metadata cache" below for how `session.metadata`'s omission
there is compensated. It does subscribe to `assistant.run_result`, but only to persist the cost
baseline via `BackgroundSessionCallbacks.onRunResult()` — see "Run cost reporting" above — not to
drive any hidden-session UI). `on()` is not exhaustiveness-checked against `SessionEvents`, and
should not become so.

The wrapped `{type, data}` shape (still exported as `SessionEvent`, now a discriminated union
over `SessionEvents`) survives only where a single callback must handle every event
type-erased — `AgentService.createSession()`'s `onEvent` parameter, and the early-event buffer /
`handleSessionEvent()` dispatcher in `synapseView.ts` that both the buffer replay and the typed
`session.on(...)` registrations feed into via a small per-key `forward()` wrapper. A handler
registered directly via `Session.on()` never sees the wrapper — it gets `data` alone, typed to
that one event's payload, with no cast at the call site.

## Session management

`AgentService` wraps `listSessions()`, `deleteSession()`, `renameSession()` from the SDK for
the session sidebar. Session history replay (cold-loading a session's backlog) uses
`AgentService.getSessionMessages(sessionId)`, which wraps the SDK's `getSessionMessages()` — it
parses the JSONL transcript and returns `SessionMessage[]` (`{type, uuid, session_id, message,
parent_tool_use_id}`) in chronological order. Callers narrow `message` (an Anthropic API message)
and walk its content blocks; `tool_use`/`tool_result` replay is out of scope. The `dir` option is
deliberately **not** passed by the sidebar caller: `listSessions()` (used to populate the
sidebar) is called unscoped across all project directories, and a session's original working
directory can differ from the view's current one (the user can change it mid-conversation) — passing a mismatched `dir` makes the SDK search only that one project and return `[]`.

A new `Session`'s id is unknown until the first `send()` streams a message. When the wrapper
first captures a `session_id` (also when it changes on resume), it dispatches a
`session.init` event (`{sessionId}`) before any other event of that turn, so the view can adopt
the real id, name the session, and add it to the sidebar. Do not read `Session.sessionId`
right after `createSession()` for a new session — it is `''` at that point.

### Carrying a conversation across a rebuilt Session

The SDK has no long-lived `Query` to mutate mid-conversation — `Session.send()` creates a fresh
`query()` per turn (with `resume: <sessionId>` when known) and clears its `Query` handle in a
`finally` once the turn ends. Because of that, model/permission-mode/reasoning-effort changes
already take effect on the next turn simply by living in `this.config`; there is nothing to call
mid-session (no `Query.setModel()`/`setPermissionMode()` — there's no live `Query` between turns
for those to act on).

That also means a brand-new `Session` object always starts with `_sessionId = ''` and has no
seeding path other than its config — `sessionId` is a read-only getter. `synapseView.ts`'s
`ensureSession()` tears down and rebuilds the `Session` whenever `configDirty` is set (any
toolbar config change); without carrying the outgoing session's id forward, the rebuilt
`Session`'s first `send()` would omit `resume` and silently start a brand-new CLI conversation.

`ensureSession()` fixes this by reading `currentSession.resumeSessionId` **before** tearing the
old session down (not `sessionId`, which stays `''` until a first send, so a resumed conversation
that has not sent yet would lose its history), then passing it as `buildSessionConfig(opts.resume)` into the rebuilt
`SessionConfig`. `Session.send()` resolves the effective `resume` id via
`resolveResumeSessionId(sessionId, configResume)`: the session's own captured `_sessionId` wins
once it has one (set from the first message of *this* `Session` object); otherwise the
config-seeded id — the prior `Session`'s id, carried across the rebuild — is used. Exported and
unit-tested (`test/sessionResume.test.ts`) since it requires no live CLI to verify.

## Extension inventory probe

`probeExtensionInventory({cwd, plugins, app})` returns a `getContextUsage({detail: 'summary'})` snapshot
(skills, plugin agents, MCP tools) without a conversation turn, for the chat panel's Sources popover.
It runs a streaming-input `query()` whose prompt iterable never yields: the CLI initializes and answers
control requests but makes no model call and writes no transcript (verified against the live CLI). MCP
servers connect after init, so it polls `mcpServerStatus()` until none is `pending` (cap `mcpWaitMs`,
default 15 s) before reading usage. The query is always closed; any failure returns `undefined`. It goes
through `routeQueryOptions()` like other queries and is intentionally unfiltered by the per-conversation
source toggles.

## Model list mapping

`fetchModels()` maps the CLI's `initializationResult().models` to the plugin `ModelInfo` shape via
`mapSdkModel()`. `ModelInfo.id` is `sdk.value` verbatim (`'sonnet'`, `'sonnet[1m]'`, `'opus'`,
`'claude-fable-5[1m]'`, …) with `'default'` mapped to `''` (= let the CLI pick). Never derive
ids from `displayName` — labels like "Sonnet (1M context)" or "Fable" do not round-trip to
valid model identifiers.

`mapSdkModel()` only carries over fields the SDK's `ModelInfo` actually publishes — `resolvedModel`,
`description`, `supportsAdaptiveThinking`, `supportsFastMode`, `supportsAutoMode`, plus
`capabilities.supports.reasoningEffort`/`capabilities.supportedReasoningEfforts` derived from
`supportsEffort`/`supportedEffortLevels`.
`mapSdkModel()` does not stamp hardcoded `limits` or blanket `vision`/`tools` flags — absent beats
wrong. Consumers that read `supportsTools` treat absence as
"assume supported", so Claude models
keep working. `ModelInfo.capabilities.limits` stays typed as an open
`Record<string, unknown>` bag (not currently populated for Claude models) rather than removed
outright, because `synapseView.ts` reads a `limits['vision'].max_prompt_images` shape that some
future provider mapping may populate.
`isVision`/`supportsTools`/`capabilities.supports.vision`/`capabilities.supports.tools` remain part
of the `ModelInfo` shape but neither `mapSdkModel()` nor endpoint discovery sets them.
`providerModels.ts` maps only catalogue `id` and `name`; there is no `/api/show` capability probe.

`resolvedModel` (the canonical wire id an alias row resolves to, e.g. `'sonnet'` ->
`'claude-sonnet-5'`) is used as an additional exact-match tier in `matchModelTiers()`
(`agentService.ts`) — the one shared tier search both `AgentService#resolveValidModel` and
`resolveModelForAgent` (`view/sessionConfig.ts`) delegate to — ahead of the existing
substring/keyword heuristics: a persisted explicit/canonical id now matches its alias row
deterministically instead of only via the substring fallback (`target.includes(m.id)`) that
already coincidentally caught most such cases. The substring and keyword-list
(`haiku`/`sonnet`/`opus`/`flash`/`pro`) tiers stay, unchanged, because `resolvedModel` is only
ever set on SDK-sourced (Claude) rows — local-provider rows from `customModels` never have it,
and the keyword tier still does useful work for non-Claude/partial-name matches.

The chat view's native `/model` command (see `chat-view.md`, "Slash commands in the send path")
reads this list: `resolvedModel` is how it shows what an alias row (`sonnet`, `opus`, the
`''` Default row) currently resolves to, and `/model <name>` selects through `matchModelTiers()`
(excluding the `''` Default row, whose empty id would substring-match any input).

## Tool execution events

`Session.convertToSessionEvent()` dispatches `tool.execution_start` from `tool_use` content
blocks on `assistant` messages, and `tool.execution_complete` from `tool_result` content blocks
on `user` messages (tool results are delivered as synthetic `user` messages by the SDK, not a
separate event type). A `pendingToolCalls` map (`toolCallId -> toolName`) populated on
`tool.execution_start` lets the matching `tool.execution_complete` event report which tool
produced the result, since `tool_result` blocks only carry `tool_use_id`. `tool.execution_complete`
data: `{toolCallId, toolName, success, result: {content}, error?: {message}}` — `success` is
`!tool_result.is_error`, and `error` is included only when `is_error` is true. `synapseView.ts`
consumes this to render tool-call outcome details and (for Write/Edit/NotebookEdit failures)
surface a friendlier chat message — see `chat-view.md`.

## Partial message streaming

The interactive chat panel's `SessionConfig` (`SynapseView.buildSessionConfig()`) sets
`includePartialMessages: true`. Only the chat panel does this — `chat()`, `inlineChat()`, and
every unattended caller that goes through them (search, editor text actions, the
Telegram bot) collect full text via `collectText()`/their own accumulation loop and
never read `includePartialMessages`, so they get no extra `stream_event` volume.

When enabled, the CLI additionally emits `SDKPartialAssistantMessage` (`type: 'stream_event'`)
messages carrying one Anthropic Messages API `BetaRawMessageStreamEvent` each
(`message_start`/`content_block_start`/`content_block_delta`/`content_block_stop`/`message_delta`/
`message_stop`) *before* the turn's complete `assistant` message arrives. `BetaRawMessageStreamEvent`
is re-exported from `agentService.ts` as `SDKPartialAssistantMessage['event']` (not imported
directly from `@anthropic-ai/sdk`) so this module stays the sole point of contact with SDK package
internals.

**One `assistant` message per content block.** The CLI emits them sharing `message.id`, with
non-final usage, and marks subagent messages with `parent_tool_use_id`. `Session` therefore:

- dispatches `assistant.turn_start` once per main-loop `message.id`;
- dispatches `assistant.usage` as increments over the highest figures seen for that id (including
  the final counts from the `message_delta` stream event), so summing them counts each message once;
- accumulates the text of all main-loop text blocks of the run, separated by a blank line, and
  sends that whole text in `assistant.message`;
- takes only tool calls and usage from subagent messages (empty `model`), and ignores their stream
  events.

`Session.convertToSessionEvent()`'s `'stream_event'` case takes text from `content_block_delta`:
`text_delta` → `assistant.message_delta`, `thinking_delta` → `assistant.reasoning_delta`, both with
`{content, deltaContent}` equal to just that chunk's text — these are genuine incremental deltas,
unlike the old behavior described below. `ttft_ms` (present only on the turn's first non-ping
stream event) rides along as an optional `ttftMs` field on whichever delta carries it, rather than
getting a dedicated event type for one optional number.

**No double-render:** the turn's complete `assistant` SDKMessage still arrives after the deltas
(same as before partial streaming existed). `Session` tracks `partialMessagesEnabled` (from
`config.includePartialMessages`) and the `'assistant'` case's per-block loop skips the
`assistant.message_delta`/`assistant.reasoning_delta` redispatch from `text`/`thinking` content
blocks when it's true — those blocks' text already streamed incrementally via `'stream_event'`.
`tool_use` handling (`tool.execution_start`), `assistant.usage`, and the whole-message
`assistant.message` reconciliation dispatch (only for messages with text) are unaffected; `assistant.message`
is a no-op on the view side unless the accumulated streamed text actually differs from the
run's accumulated text (`chat-view.md`'s streaming section), so it never re-renders a second
copy of a turn that streamed correctly.

**Without** `includePartialMessages` (every non-chat-panel caller), the `'assistant'` case's
per-block loop is the *only* source of `assistant.message_delta`/`assistant.reasoning_delta` —
each dispatched once, with the whole finished block's text. This is
still called `_delta` even though it isn't incremental in that mode; `chat-view.md`'s renderer
handles both cases identically (`appendDelta`/`appendReasoningDelta` just accumulate whatever
arrives), so this asymmetry is invisible to consumers.

**Electron `.unref()` compatibility:** the Agent SDK's `ProcessTransport.close()`
(`sdk.mjs`) schedules a SIGTERM→SIGKILL escalation timer whenever `close()` runs while the CLI
subprocess is still alive, and calls `.unref()` on it unconditionally. Electron's renderer keeps
the browser/Chromium `setTimeout`, which returns a plain number with no `.unref()` — this throws
`TypeError: setTimeout(...).unref is not a function`.

**Ordinary query completion never reaches the broken branch** —
`ProcessTransport.readMessages()` always `await`s `waitForExit()` before its generator finishes,
so by the time the SDK's own cleanup calls `transport.close()` the subprocess has already exited
and the escalation branch is skipped. This holds regardless of `includePartialMessages`.

The branch **is** reached when a query is aborted mid-stream: `Session.send()`'s
`AbortController.abort()` synchronously fires an `abort` listener the SDK registers directly on
the controller's signal, which calls `transport.close()` immediately — outside the SDK's own
try/catch — typically while the subprocess is still running. This can throw the `TypeError` twice
per abort: once synchronously (the outer escalation timer), and again roughly 2s later on win32
if the process still hasn't exited by then (a nested SIGKILL timer scheduled from inside that same
callback).

`Session.abort()` now:

1. Prefers `Query.interrupt()` — the SDK's graceful control-protocol stop, which asks the CLI to
   end the current turn and exit through its own normal completion path (the one confirmed safe
   above). No shim involved; this handles the common "user clicked stop" case cleanly.
2. Falls back to hard-aborting `AbortController` only if there is no in-flight query to interrupt,
   or `interrupt()` itself throws (older CLI, unresponsive process). This path forces the kill
   while the subprocess may still be alive, so `Session.abort()` uses
   `abortWithSetTimeoutShim()` from `sdkShims.ts`. The shim is installed for the plugin lifetime
   because view disposal can precede `Plugin.onunload()`; the helper adds a refcounted 8-second
   grace window for each hard abort. It wraps numeric timer ids in `Number` objects with no-op
   `unref`/`ref`, while preserving `clearTimeout()` coercion via `valueOf()`. The 8-second window
   exceeds the SDK's ~7-second worst-case escalation sequence. `sendAndWaitWithAbort()` uses the
   same helper for timeout, external-signal, and error cleanup aborts; its shared state and timer
   replacement live on `window`, so Electron renderer reloads share the refcount while popout-window
   selection cannot redirect an SDK process-cleanup timer. Telegram session
   reset/disconnect also uses it. `Plugin.onunload()` releases the lifecycle reference after its
   cleanup grace window, while a global refcount preserves the shim across rapid plugin reloads
   and prevents overlapping aborts from restoring early.

Both paths were verified with the Obsidian dev console: zero `TypeError` on repeated
partial-message sends, zero `TypeError` on mid-stream interrupts via the graceful path, and zero
`TypeError` with `globalThis.setTimeout` confirmed patched-then-restored when `interrupt()` is
forced to fail (exercising the fallback).

**Per-run state:** each `send()` owns its `AbortController`, `Query` handle and `cancelled` flag,
and clears only its own on exit. `abort()` marks the current run cancelled first. This matters
because a graceful `Query.interrupt()` doesn't guarantee the interrupted turn ends silently: the
CLI can end it with a thrown "error result" (`Claude Code returned an error result`) instead, and a
cancelled run treats that like `AbortError` — an expected stop, not a `session.error` to dispatch
or rethrow. A cancelled run still draining after a newer `send()` has started dispatches no
`session.idle`, `session.error` or stream events (only its cost result).

## Plan/task tracking — `TodoWrite` and `TaskCreate`/`TaskUpdate`

Claude Code surfaces its running plan through a tool call rather than a dedicated SDK event —
but the *tool name and payload shape used depend on the CLI version/session*: the SDK's own
`sdk-tools.d.ts` declares both a legacy `TodoWriteInput` (one call carries the entire plan) and a
newer `TaskCreateInput`/`TaskUpdateInput`/`TaskGetInput`/`TaskListInput` family (a task graph
built incrementally, one call per task/patch, with dependency tracking via
`addBlocks`/`addBlockedBy`). Both are supported; `TodoWrite` support is kept for forward/backward
CLI compatibility per the SDK's declared type. Rather than adding a new
`SessionEvent` variant for either, the view branches on `toolName` in the existing
`tool.execution_start`/`tool.execution_complete` handlers; `AgentService` stays the sole
SDK-access point by owning the *parsing*, not a new event type.

**Enabling the tools themselves (issue #264):** none of this parsing gets a tool call to work
with unless the CLI actually offers `TodoWrite`/`TaskCreate`/`TaskGet`/`TaskUpdate`/`TaskList`
to the model in the first place. CLI 2.1.268 changed these into default tools only on Claude
3.x, Opus 4.0-4.7, Sonnet 4.0-4.6 and Haiku 4.5; on every other model (Opus 5.x, Sonnet 5, …)
they're absent from the `system/init` tool list entirely — verified against CLI 2.1.270/2.1.281
with `--model claude-sonnet-5`: the plain init tool list contains only `Task`/`TaskOutput`/
`TaskStop`, no `TodoWrite`/`TaskCreate`/`TaskGet`/`TaskUpdate`/`TaskList` — unless they're listed
in `tools` or `allowedTools`.

`agentService.ts` exports `PLAN_TRACKING_TOOLS` (the five tool names above).
`SynapseView.buildSessionConfig()` sets `allowedTools: [...PLAN_TRACKING_TOOLS]` — used by both
a live chat session and `sessionSidebar.ts`'s cold resume path, since both go through
`buildSessionConfig()`. `allowedTools` was chosen over `tools` deliberately: per the SDK's own
doc comment, `tools` replaces the base toolset entirely (`[]` disables all built-in tools),
while `allowedTools` only auto-allows/enables tools without narrowing anything else — confirmed
empirically (CLI 2.1.281, `--allowedTools TodoWrite,TaskCreate,TaskGet,TaskUpdate,TaskList`):
the full default toolset (`Bash`, `Edit`, `Read`, …) is still present in `init` alongside the
four task tools that actually registered (`TodoWrite` itself didn't appear in this
environment's tool list either way — it's the SDK's own registration, unrelated to this fix).
This is the only `allowedTools` source at this call site today, so no merge helper is needed —
a future second source can `[...a, ...b]` or dedupe inline if one is ever added.

The Telegram bot (`telegramBot.ts`'s `buildBotSessionConfig()`) does **not** get this treatment:
it has no plan-tracking UI at all — `taskPlanTracker.ts`/`TaskPlanTracker` is only constructed
and consumed by `synapseView.ts`, and `telegramBot.ts` only ever renders plain-text replies —
so there is nothing for the extra tools to feed and adding them would just be dead allowance.

**Does enabling these tools bypass a vault agent's own `tools:` restriction (AC-2)?** No —
verified empirically (CLI 2.1.281): a subagent-style agent defined with `tools: Read, Grep`
selected via `--agent <name>` reports `"tools":["Read","Grep"]` in `init` even when
`--allowedTools TodoWrite,TaskCreate,TaskGet,TaskUpdate,TaskList` is also passed. This matches
the SDK's own doc comment for `Options.agent` ("the agent's system prompt, tool restrictions,
and model will be applied to the main conversation") — the named agent's tool list is applied on
top of whatever the session's base toolset would otherwise be, not merged with it, so
`allowedTools` additions never leak through a narrower agent's restriction.

**`TodoWrite`** — `parseTodoWritePayload(input: unknown): TodoItem[] | null` (exported alongside
the `TodoItem` type) normalizes an `input` value into a todo list:

- Returns `null` when `input` doesn't look like a `TodoWrite` payload at all (not an object, or
  no `todos` array) — callers fall back to generic tool-call rendering for that case.
- Returns `[]` for a valid-shaped but empty todo list (a legitimate "plan cleared" state).
- Parsed defensively, not schema-validated: the exact `{todos: [{content, status, activeForm?}]}`
  shape mirrors the SDK's `TodoWriteInput` type but isn't re-validated against it (a hand-rolled
  mirror can still drift across CLI versions). Each todo entry needs a non-empty string
  `content`; `status` falls back to `'pending'` for any missing/unrecognized value (only
  `'in_progress'` and `'completed'` are recognized otherwise); `activeForm` (the present-tense
  form shown while a task is in progress, e.g. "Running tests") is included only when present as
  a non-empty string. Non-object entries in `todos` are skipped.

**`TaskCreate`/`TaskUpdate`** — no single call carries the full plan, so the plan state is
accumulated in a `TaskPlan` (`Map<string, TodoItem>`, keyed by the server-assigned task id)
across calls in a turn. Since issue #236 the accumulation lives on the DOM-free
`TaskPlanTracker` (`src/taskPlanTracker.ts`, imported directly by its consumers; see
`chat-view.md` for how the foreground and background paths delegate to it) — "the tracker"
below:

- `parseTaskCreateInput(input): {subject, activeForm?} | null` parses the fields available at
  call time — the id isn't known yet (it's server-assigned and only appears in the result), so
  the tracker stashes the parsed fields keyed by `toolCallId` (a `pendingTaskCreates` map) until the
  matching `tool.execution_complete` arrives.
- `parseTaskCreateResultId(resultText): string | null` extracts the id from the `TaskCreate`
  result's flattened text content. The CLI's `TaskCreateOutput` type is structured
  (`{task: {id, subject}}`), but `tool_result` content already arrives at the view as plain text
  (`convertToSessionEvent()` flattens it) — observed format:
  `"Task #<id> created successfully: <subject>"`. On a successful `TaskCreate` completion with a
  parseable id, the tracker adds `{content: subject, status: 'pending', activeForm}` to `TaskPlan`.
- `parseTaskUpdateInput(input): {taskId, status?, subject?, activeForm?} | null` parses a patch;
  `status` additionally recognizes `'deleted'` (not a valid `TodoItem` status — the tracker removes
  the entry from `TaskPlan` instead of rendering a fourth status). Dependency fields
  (`addBlocks`/`addBlockedBy`) aren't part of the return value — the panel tracks status, not the
  dependency graph. The tracker only applies an update if `taskId` already exists in `TaskPlan`
  (ignores updates to unknown/untracked ids rather than fabricating a placeholder entry).

## Local models

Local models — Ollama or another Anthropic Messages-API-speaking endpoint — run through the
**same real Agent SDK/CLI as Claude models**, not a separate execution path. There is no
provider preset, no OpenAI-compatible `/v1/chat/completions` loop, and no local-model-only
branch in `chat()`/`inlineChat()`/`Session.send()`.

- **`AgentService.isLocalAgentEndpointConfigured(): boolean`** — true when a non-empty
  `LocalAgentEndpointConfig.baseUrl` was supplied to the constructor (settings:
  `Claude → Local agent endpoint`). Independent of `AuthConfig`/`authType` (used only for Claude
  models).
- **`isLocalModel(modelId?: string): boolean`** decides per-model whether a query routes through
  the endpoint. Checked in order: an id `sdkModels` reports as SDK-known → `false`; a
  `/^claude-/i`-shaped id → `false` (protects a genuine Claude id even before a `fetchModels()`
  call has populated `sdkModels`). SDK aliases such as `sonnet` are protected by SDK
  catalogue membership after discovery, not by the prefix guard; `customModels`
  membership (populated from `fetchEndpointModels()`'s `/v1/models` catalogue,
  `setCustomModels()`) → `true`; otherwise, when the endpoint is configured, an unknown id also
  → `true` (the CLI surfaces a bad id as a query error) — `false` when no endpoint is configured
  (nothing local exists to serve it). The SDK-known/Claude-shaped checks run first so an
  endpoint's catalogue can never misroute a genuine Claude id away from its real auth, regardless
  of what that catalogue happens to contain (e.g. an aggregator echoing `claude-*`-shaped ids).
- **`buildEnv(modelId?)`**: when `modelId` is classified local (`isLocalModel()`) *and* the
  endpoint is configured, sets `ANTHROPIC_BASE_URL` to the endpoint's base URL and
  `ANTHROPIC_API_KEY` to its configured key (falling back to the literal `'ollama'` when blank,
  per Ollama's own docs) for that call only. It also pins `ANTHROPIC_SMALL_FAST_MODEL` and
  `ANTHROPIC_DEFAULT_HAIKU_MODEL` to the selected local model (unless already set) so the CLI's
  background Haiku-named requests don't hit a gateway such as LiteLLM that rejects unknown
  model names.

  Because the endpoint is a third party, the local-model branch also deletes inherited cloud
  credentials and provider switches (`removeCloudProviderVars()` in `runtimeManager.ts`:
  `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_CUSTOM_HEADERS`, `CLAUDE_CODE_OAUTH_TOKEN`, the
  `CLAUDE_CODE_USE_*` provider switches and related variables), and sets
  `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1` so the CLI ignores provider, endpoint and credential
  variables coming from settings files. Claude-model calls keep the inherited environment.

  A gateway auth failure ("Authentication Error") is rewritten by
  `friendlyEndpointAuthError()` (`toolErrors.ts`) to point at the endpoint API key setting.
  Local-endpoint behaviour is additive to, not a replacement of, the to, not a replacement of, the
  subscription/API-key auth branches, which run unchanged for every Claude-model call and for
  local-model calls when no endpoint is configured. Every call site that builds `env` threads its
  own `model`/`queryOptions.model` through to `buildEnv()` for this reason (`chat()`,
  `inlineChat()`, `createQuery()`).
- **Lean toolset for local models**: when a query's model is local and the endpoint is configured,
  `routeQueryOptions()` defaults an unset `tools` to `LOCAL_MODEL_TOOLS`
  (`Read, Write, Edit, Glob, Grep, Bash, Skill`) instead of the CLI's full default set, drops the
  `TaskCreate/Get/Update/List` entries from `allowedTools` (keeping `TodoWrite`), defaults
  `strictMcpConfig: true` unless the **Load MCP servers for local models** setting
  (`localAgentEndpointAllowMcp`, default off, passed as `LocalAgentEndpointConfig.allowMcp`) is on (MCP servers from user settings, `.mcp.json` and plugins are not loaded —
  measured at ~86k chars of schemas in one setup, which overflowed a 32k-token context — only
  explicitly passed `mcpServers` are), and skips the
  `delegation` MCP server (cheap-model delegation is meaningless for a local model). Fewer tool
  schemas means fewer prompt tokens and better tool selection on small models. A caller's explicit
  `tools` (e.g. an inline profile's) always wins. Claude-model queries are unchanged.
- **`routeQueryOptions()`** preserves a local model's requested id (rather than clearing it, the
  way an unresolvable Claude id would be) so it reaches the endpoint as the CLI's `model` request
  field.
- **Model discovery**: `fetchEndpointModels({baseUrl, apiKey})` (`providerModels.ts`) — ONE
  `requestUrl` GET to `<baseUrl>/v1/models`, mapping the OpenAI-shaped `{data: [{id, ...}]}`
  catalogue to `ModelInfo[]`. `main.ts#initAgentService()` calls it whenever
  `localAgentEndpointUrl` is set, backing `setCustomModels()`/the model picker. There is no
  per-model capability catalogue — an unknown model defaults tool-capable (unknown≠unsupported;
  the SDK path never gated on it).
- **Delegation tools** (`cheap_generate`/`bulk_summarize`, "Dynamic Delegation via MCP Tool"
  above): resolve their default model from `fetchEndpointModels()`'s first catalogue entry
  (`resolveEndpointDefaultModel()`, cached per `baseUrl` and invalidated by
  `clearDelegationCache()`) and run through `AgentService.chat()`, same as everything else —
  there is no separate local-provider execution path for them to fall back to.
- **Settings-side verification**: the settings section has a **Test** button that lists
  `<baseUrl>/v1/models` with `fetchEndpointModels()` (`providerModels.ts`) — no CLI spawn — and
  reports how many models are available; see [settings.md](settings.md)'s "Local agent endpoint
  Test button".
- **Continuity and images**: since every model runs through the CLI with `resume` and the
  agentic `Read` tool, the Agent SDK path alone owns conversation continuity and image delivery
  for all models.
- **Tool approval**: a local-model query is gated by the exact same `canUseTool` machinery as a
  Claude-model query (see "Session-scoped permission updates" above).
  `autoApproveReadOnlyTools`'s `READ_ONLY_TOOL_NAMES` is `Read`/`Glob`/`Grep` only;
  see "Wiring `inlineChat()`'s callers" below.
- **Security note (settings UI copy, per the repo's network-access convention)**: a
  user-supplied endpoint URL redirects the *entire* agent loop for that query, including tool
  calls, to whatever is listening there — the settings UI explicitly says so and recommends only
  pointing it at a trusted endpoint (loopback Ollama by default).

### Wiring `inlineChat()`'s callers

`inlineChat()` passes caller/profile tool options through to the SDK. Search exposes only
`Read`/`Glob`/`Grep` (20 turns basic, 40 advanced); image reads expose `Read`; Mermaid
conversion and Telegram retain the default toolset. Text transforms expose no tools.
There is no generic `app`/`canUseTool` check that strips tools from a query when the callback
is absent; safety depends on the caller's explicit tool and permission options.

**Named profiles (issue #230, audit rec 5):** the recurring call shapes are named presets in
`INLINE_CHAT_PROFILES` (`agentService.ts`), passed via `inlineChat()`'s options-bag-only
`profile?: InlineChatProfileName` field (not part of `SessionConfig`, not part of the SDK's
`Options`). Tools, turn count, and permission mode use nullish fallback to the profile.
`allowDangerouslySkipPermissions` is combined with logical OR, so an explicit `false` cannot
override a profile's `true`. Other explicit values win (same convention as `routeQueryOptions()`), so e.g. the editor's
`permissionMode: toolApproval === 'allow' ? 'bypassPermissions' : 'default'` keeps overriding
its profile:

| Profile | Presets | Used by |
|---|---|---|
| `textTransform` | `tools: []`, `maxTurns: 1` | new note/canvas/summary |
| `skillAware` | `tools: ['Skill', 'Read']`, `maxTurns: 6` | edit/insert with Synapse (caller adds a Skill/Read-only `canUseTool`) |
| `readOnly` | `tools: ['Read']`, `maxTurns: 10` | `askAboutImage`, `extractImageContent` |
| `attended` | `maxTurns: 10` (full default toolset, including Write/Edit — "attended" means a human is present to answer its approval prompts, **not** that the tools are restricted) | `convertToMermaidBelow` |
| `unattendedBypass` | `permissionMode: 'bypassPermissions'`, `allowDangerouslySkipPermissions: true` | Telegram bot |

`searchPanel.ts` stays fully explicit (its `SEARCH_TOOLS` + `maxTurns: 20/40` +
`canUseTool: autoApproveReadOnlyTools` wiring is asserted by wiring tests) — it does not use
`profile`.

**Resolution: `autoApproveReadOnlyTools`, a dedicated read-only-only `CanUseTool`** — not a new
"attended-but-automated" permission concept:

- `autoApproveReadOnlyTools`
  is attended (a human clicked "Search"), and every call site wiring it in restricts `tools` to
  the read-only set — unlike a hypothetical unattended, write-capable runner, which would need
  to fail closed on `'ask'` ("no human to ask, so deny") because those runs may request
  write-capable tools. The two contexts differ on both axes (attended vs. unattended, read-only
  vs. write-capable) and are kept as separate mechanisms rather than unified.
- A verified spike against the live CLI showed the Agent SDK path *never invokes* `canUseTool`
  for `Read`/`Glob`/`Grep` at all — the CLI auto-approves them before the callback would even
  fire — while a write tool (`Write`) still goes through `canUseTool` and is denied when there's
  no attended handler. `autoApproveReadOnlyTools` reproduces the CLI's own shipped behavior for
  these tools rather than inventing a laxer policy next to it.
- `autoApproveReadOnlyTools` (`agentService.ts`, exported) is a `CanUseTool` that allows a tool
  only if its name is in `READ_ONLY_TOOL_NAMES` (`Read`/`Glob`/`Grep`) and **denies anything
  else**. The check is in the handler rather than left to the caller on purpose: `inlineChat()`
  forwards the same `canUseTool` to the raw `query()` call too (it is a single option, not two),
  so an unconditional always-allow handler would silently grant writes at any future call site
  that wired it in alongside a write-capable tool.
- Wired into `searchPanel.ts`'s `handleBasicSearch()`/`handleAdvancedSearch()`: both pass
  `app: this.app, canUseTool: autoApproveReadOnlyTools` alongside their existing
  `tools: SEARCH_TOOLS`.

**`editorMenu.ts`'s two `tools: ['Read']` sites (`askAboutImage()`, `extractImageContent()`) are
deliberately left unwired.** Both send an absolute OS path to an *image* file and rely on
Claude's native multimodal `Read` tool to view it — `inlineChat()` has no `images` parameter at
all (unlike `Session.send()`, which does — see "Attachment delivery" above), so no image data
reaches any non-Claude model from these two call sites by any means today.

## Query metadata cache

Capture-and-cache, not a persistent query.

`Session` holds a `QueryMetadataCache` (`{contextUsage?, commands?, agents?}`) refreshed by
`refreshQueryMetadataCache(query, prev, onDebug?)` — an exported, independently-testable
function (`test/queryMetadataCache.test.ts`) that calls `Query.getContextUsage({detail:
'summary'})`, `Query.supportedCommands()`, and `Query.supportedAgents()` together via
`Promise.all`, and either returns a fresh cache (all three succeeded) or the **unchanged**
`prev` cache (any one rejected) — never throws, always emits one `debugTrace()` line on
failure via the optional `onDebug` callback.

**Timing, not incidental.** These are control requests, only answerable while the turn's
`Query` handle's underlying CLI process is still alive. For this codebase's single-turn
(string-`prompt`) `query()` model, that window closes at the terminal `SDKResultMessage` —
calling any of the three control requests at or after that message always rejects (`Query
closed before response received` / `ProcessTransport is not ready for writing`), confirmed
empirically. `Session.send()` therefore calls `refreshQueryMetadataCache()` once per
non-partial `assistant` SDKMessage in the `for await` loop — there can be more than one per
turn in a tool-loop conversation — with each call overwriting the previous, so the cache ends
up holding whatever was captured at the *last* `assistant` message of the turn. A turn with no
`assistant` messages at all (e.g. an immediate error) leaves the cache untouched.

`'detail': 'summary'` is used deliberately (not `'full'`, the SDK default) — it answers from
the last response's usage and local estimates, without the per-category token-count API calls
`'full'` makes, keeping this cheap enough to call once per `assistant` message.

**Public surface**, all on `Session`:

- `get cachedContextUsage(): SDKControlGetContextUsageResponse | undefined` — `totalTokens`,
  `maxTokens`, `percentage`, model, and a per-category breakdown (`sdk.d.ts:3586`).
  `undefined` before the first successful capture.
- `get cachedSupportedCommands(): SlashCommand[] | undefined` — the CLI's actual loaded
  slash-command/skill list.
- `get cachedSupportedAgents(): AgentInfo[] | undefined` — the CLI's actual loaded subagent
  list.
- A `session.metadata` `SessionEvent` (`data` is a shallow copy of the current
  `QueryMetadataCache`) dispatched once per capture *attempt* (successful or not, so the view
  can re-render on a no-op refresh too) — `synapseView.ts` reacts by re-reading the getters
  above rather than trusting the event payload as authoritative, since `Session` is the single
  owner of the cache.

Populated the same way for a local-agent-endpoint model as for Claude — every model's
query goes through a real `Query` handle. See `chat-view.md`'s "Context-window gauge and live command/agent lists" for how the
view consumes this cache (including the directory-scan fallback for a session that hasn't sent a
turn yet).

## Connection error handling

When `chat()` or `inlineChat()` fails with a connection/network error, the service fires its
`onConnectionError` callback. Detection uses `isConnectionError()` which matches:
`ECONNREFUSED`, `ENOTFOUND`, `ETIMEDOUT`, `ECONNRESET`, `EHOSTUNREACH`, `fetch failed`,
`network`, `socket hang up`. Bare `connect` is intentionally excluded to avoid false-positives
on CLI spawn errors.

`main.ts` wires this to an Obsidian `Notice` (8 seconds) pointing the user to check their
local model server or network. The `onConnectionError` callback pattern keeps `AgentService`
free of `obsidian` imports.

## Public API surface

The `localAgentEndpoint` field is private and supplies environment routing, model
classification, and delegation catalogue discovery. Callers query
`isLocalAgentEndpointConfigured()`; chat session configuration does not receive a separate
endpoint object from `main.ts`.

`stop()` resets connection state to `disconnected`. It does not own a query registry or abort
in-flight work; query owners must cancel/disconnect their own sessions.

## Invariants

- No other module imports `@anthropic-ai/claude-agent-sdk` directly (modals import types only
  — keep type-only imports acceptable, but even those should come via `AgentService` re-exports).
- `AgentService` constructor never throws — errors surface on first query attempt.
- `chat()`, `inlineChat()`, `fetchModels()`, and `createSession()` establish readiness through
  `ensureConnected()`. `createQuery()` is a synchronous low-level path that assumes readiness.
- `chat()`, `inlineChat()`, and `Session.send()` use `sendAndWaitWithAbort()`. Model discovery
  uses `startup()` and closes its query handle separately. Direct `createQuery()` callers
  are responsible for consuming and cancelling the stream.
- No fabricated cost estimates: dollar cost is only ever reported when the SDK itself provides
  `total_cost_usd` (the terminal `result` message). No per-turn/per-token cost approximation is
  computed or displayed anywhere in the plugin.
