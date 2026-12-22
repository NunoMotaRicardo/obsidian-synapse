# chat-view

Source: `src/synapseView.ts` (panel shell, session orchestration, `ViewContext`
implementation), `src/toolErrors.ts` (friendly write/edit tool error formatting), plus
`src/view/*`:

| File | Role |
|---|---|
| `configToolbar.ts` | `ConfigToolbarController` — agent / model / reasoning-effort / tools / working-dir / debug controls, context-window gauge |
| `inputArea.ts` | `InputAreaController` — message input, slash-command skill popup, attachments, vault scope button |
| `chatRenderer.ts` | `ChatRendererController` — Markdown rendering of messages, reasoning blocks, tool-call details, task/plan tracking panel |
| `sessionSidebar.ts` | `SessionSidebarController` — session list, restore (cold resume replays transcript via `AgentService.getSessionMessages()`), rename/delete, background sessions |
| `backgroundSession.ts` | `BackgroundSession` — owns the state of one chat session kept running while another is foreground (see "Background-session state ownership" below) |
| `searchPanel.ts` | `SearchPanelController` — AI vault search tab (basic/advanced) |
| `sessionConfig.ts` | Pure prompt/context/model/working-directory helpers and attachment materialization/cleanup; session options are assembled in `SynapseView.buildSessionConfig()` |

Modals (`src/modals/*`): tool approval, elicitation forms, user input (ask_user), ask-user-question
(`AskUserQuestion` tool), edit modal, vault scope, folder tree.

## View composition

Each `src/view/*` feature file (except `sessionConfig.ts`/`utils.ts`/`types.ts`, which are
plain helpers) exports a single **controller class** — `SearchPanelController`,
`ConfigToolbarController`, `ChatRendererController`, `InputAreaController`,
`SessionSidebarController` — constructed once by `SynapseView` as a `readonly` field
(`this.search`, `this.configToolbar`, `this.renderer`, `this.inputArea`, `this.sidebar`)
and built in `buildUI()` via `controller.build(parent)`.

- **Wiring is compiler-checked.** A call to `this.renderer.renderTaskPanel(...)` that doesn't
  exist, or is spelled wrong, is a compile error — the old pattern's two silent gaps (a
  `declare module` method with no `proto.<name> =` assignment; an `installX()` export never
  called from `synapseView.ts`) are structurally impossible now. The source-parsing
  `test/viewInjectionWiring.test.ts` that used to guard those gaps was deleted with the
  pattern.
- **`ViewContext`** (`src/view/types.ts`) is the narrow bridge each controller receives
  instead of the whole `SynapseView`: `app`, `plugin`, `chatContainer`, `view` (the owning
  view — shared state still lives there), `isStreaming`, `getVaultBasePath()`,
  `getWorkingDirectory()`, `scrollToBottom()`, `configDirty`. Controllers reach cross-module
  behavior through the view's controller fields (`this.view.view.renderer.…`) and shared
  state through `this.view.view.<field>`.
- **State ownership (interim):** module-only state and DOM (search composer, toolbar selects,
  skill popup, sidebar DOM, state line, splitter) lives privately on its controller; shared
  streaming/session lifecycle state (`messages`, `sessionToolGrants`, `streaming*`,
  `activeSessions`, …) still lives on `SynapseView` by design — that migration is a
  separate step. Fields another module reads but one module creates (`inputEl`, `cwdBtnEl`,
  `sendBtn`, `agentSelect`, `modelSelect`, `splitterEl`) stay view-owned and are assigned by
  the creating controller's `build()`.
- **External callers are insulated.** `editorMenu.ts`/`editModal.ts`/`main.ts` still call
  `view.setPromptText(...)` etc.; `SynapseView` keeps thin delegates that forward to the
  owning controller (`this.inputArea.setPromptText(...)`), so no file outside `src/view/`
  changed.
- **Lifecycle:** controller constructors only store the view (no DOM access — they run as
  field initializers before `buildUI()`); `inputArea.destroy()` (selection-poll timer) is
  called from `onClose()`, and `search.disconnect()` clears its legacy session slots. Search
  requests are one-shot `inlineChat()` calls controlled by `searchAbortController`, not
  those session slots.

## Behavior contracts

- **Keyboard reachability.** Clickable controls are real `<button>` elements: the Chat/Search
  masthead tabs, the Debug toggle (`aria-pressed`), search result names, the working-directory
  picker's expand/collapse toggles (`aria-expanded`, focus kept across the tree rebuild) and folder
  rows, and the chip remove "x". `styles.css` resets Obsidian's button styling so they look like
  text or rows, with a visible focus outline.

- **Popout windows.** The view can be moved into another window, so DOM listeners, focus checks,
  floating elements and drag state use the document and window of the element involved
  (`el.doc` / `el.win`, resolved at event time), never the globals. The composer's Enter/skill-popup
  key listener sits on the window, so it is re-registered through `onWindowMigrated`.

- **Session event wiring is compiler-checked:** `registerSessionEvents()`
  (`synapseView.ts`) and `BackgroundSession.attach()` (`src/view/backgroundSession.ts`) both register against
  `AgentService`'s `SessionEvents` map — an unknown event name or a handler expecting the wrong
  payload shape is a build error, not a runtime silent-drop. `registerSessionEvents()`'s handlers
  wrap `Session.on()`'s bare, per-event-typed `data` back into the `{type, data}` shape
  `handleSessionEvent()` switches on (shared with the early-event-buffer replay); this is the only
  place `SessionEvent` (the wrapped union) still appears on the view side.
  See "Session event map" in `agent-service.md`.
- **View wiring is compiler-checked** (see "View composition" above): the former
  prototype-injection pattern and its source-parsing guard test are gone; every cross-module
  call goes through a typed controller reference.
- **Slash-command skill invocation:** the Claude Agent SDK natively recognizes and
  invokes registered skills whenever a literal `/skillname` appears anywhere in the prompt text
  (mid-sentence or not), for every skill loaded into the session — no plugin-side parsing,
  stripping, or invocation routing is involved; the prompt text is sent to the SDK unmodified. All
  discovered vault skills (`_synapse/skills/*/SKILL.md`, scanned by `scanSkills()` in
  `configWriter.ts`) are always loaded for every session (`buildSessionConfig()` in
  `synapseView.ts` passes `skills: Array.from(this.enabledSkills)`, and `enabledSkills` defaults to
  every discovered skill name). The only thing that narrows the loaded set is an explicit
  `skills:` restriction in the selected agent's frontmatter (`AgentConfig.skills` — `undefined` =
  all, `[]` = none, `[...]` = only those listed; applied by `applyAgentToolsAndSkills()` in
  `configToolbar.ts`, whenever the agent selection changes). There is no manual per-session
  toggle — invoking a skill via `/name` never marks `configDirty` or forces a new session.
  - **Discovery popup** (`inputArea.ts`): typing `/` in the chat textarea, when preceded by
    start-of-message or whitespace (so `and/or`, `3/4`, `path/to/x` never trigger it), opens a
    small inline dropdown anchored above the textarea (`.synapse-skill-popup`, a plain absolutely
    positioned div, not a modal) listing vault skills whose name prefix-matches everything typed
    since the `/` (case-insensitive). Up/Down arrows move the highlighted row; Tab or Enter
    completes the highlighted skill's name into the textarea (inserting `/name ` and closing the
    popup) without sending the message — the normal Enter-to-send handling is suppressed while the
    popup is open. Escape closes the popup outright; Space closes it too but is not consumed (it's
    still typed normally), since a trailing space after the name is the natural way to end a
    `/name` mention. Selecting a match only ever inserts text — it never sends the message and
    never strips the `/name` token afterward, since the SDK needs to see the literal text to
    invoke the skill.
  - **Search tab:** `searchPanel.ts` mirrors the same always-loaded model —
    `buildSearchSessionConfig()` passes `skills: Array.from(this.searchEnabledSkills)`, and
    `searchEnabledSkills` defaults to every discovered skill name, narrowed only by the selected
    search agent's `skills:` frontmatter restriction via `applySearchAgentToolsAndSkills()` (same
    `undefined`/`[]`/`[...]` semantics as `applyAgentToolsAndSkills()`). There is no manual
    per-skill toggle in the search toolbar. Search is a one-shot `inlineChat()` per query rather
    than a persistent multi-turn session, so there is no `configDirty`/session-continuity
    motivation for keeping a toggle.
- Streaming: `buildSessionConfig()` sets `includePartialMessages: true`, so the chat
  panel — and only the chat panel; search/Telegram stay one-shot — gets
  genuine token-level `assistant.message_delta`/`assistant.reasoning_delta` events as the model
  generates, not one lump per turn. The renderer doesn't care which mode produced a given delta:
  `appendDelta()`/`appendReasoningDelta()` just accumulate whatever arrives into
  `streamingContent`/`streamingReasoning` (see "Turn/session-switch lifecycle" below), and the
  final `assistant.message` event only overwrites `streamingContent` if it differs from what
  streamed — a no-op when the accumulated deltas already equal the complete text, so a turn is
  never rendered twice. See `agent-service.md`'s "Partial message streaming" for the
  `Session.convertToSessionEvent()` mapping and why the double-render can't happen.
- **Waiting/thinking indicator:** the `.synapse-thinking` dot-animation (built by the
  shared `createThinkingIndicator()` helper in `chatRenderer.ts`) is honest about what state the
  turn is actually in — it never claims "Thinking" unless a reasoning block is actually
  streaming. Partial-message streaming makes this signal more accurate, not less: the
  first `assistant.reasoning_delta` now arrives from a real `thinking_delta` stream chunk as
  reasoning is actually being generated, rather than from a `thinking` block that had already
  finished generating by the time the complete `assistant` message showed up.
  - `addAssistantPlaceholder()` paints it with "Waiting for response…" immediately after send,
    before any content (reasoning or answer) has arrived.
  - The first `assistant.reasoning_delta` (`appendReasoningDelta` → `startReasoningBlock`) removes
    that placeholder and inserts the `<details class="synapse-reasoning">` block instead, whose own
    summary reads "Thinking…" while reasoning streams — that is the only place "Thinking" copy
    appears, and only while reasoning is actually streaming. Empty deltas (thinking with
    `display: 'omitted'`) are ignored so they never open an empty block.
  - `showProcessingIndicator()` reuses the same helper with "Processing" while tool calls run
    mid-turn; `appendDelta()` removes it once answer text starts streaming.
  - `finalizeReasoning()` (called once a reasoning block completes) re-shows the "Waiting for
    response…" indicator in the answer body if no answer text has arrived yet — never "Thinking",
    since reasoning is done at that point.
  - `startReasoningBlock()`'s guard (`streamingWrapperEl`/`streamingBodyEl` missing, e.g. the turn
    was already finalized/torn down when a stray reasoning delta arrives) still returns early
    without rendering, but now emits a `debugTrace` so silently-dropped reasoning is diagnosable
    instead of just accumulating invisibly in `streamingReasoning`.
- The reasoning menu offers effort levels when the selected model reports
  `capabilities.supports.reasoningEffort` and a non-empty `supportedReasoningEfforts`; an
  unsupported persisted level resets to `''`.
  - Effort levels are iterated from `supportedReasoningEfforts` and stored as a free string
    (`settings.reasoningEffort`), because models report values beyond the SDK's
    `ReasoningEffort` union (e.g. `max`, `none`). `none` is labelled "Off"; `''` = model
    default. Re-selecting the active level toggles back to `''`.
  - Conversation compaction is managed by the Claude Agent SDK and Claude CLI. The plugin has
    no compaction toggle or plugin-enforced compaction percentage.
- **Task/plan tracking panel:** Claude Code surfaces its running plan via a tool
  call rather than a dedicated event — either the legacy `TodoWrite` (one call, full plan) or the
  newer `TaskCreate`/`TaskUpdate` (incremental task graph); see `agent-service.md` for why both
  are supported. The whole plan-state machine lives in the DOM-free `TaskPlanTracker`
  (`src/taskPlanTracker.ts`, audit §3 — issue #236), which owns `currentTodos`, `taskPlan`, and
  `pendingTaskCreates` and exposes `onToolStart(toolName, toolCallId, input)` /
  `onToolComplete(toolCallId, toolName, result, error)` returning `{handled, renderTodos}`, plus
  `reset()` and `snapshot()`/`restore()` for the background save/restore path. The parse
  functions it uses (`parseTodoWritePayload()`, `parseTaskCreateInput()`,
  `parseTaskCreateResultId()`, `parseTaskUpdateInput()`) are re-exported from `agentService.ts`.
  Both the foreground and background paths delegate to the same tracker class; their
  copy-pasted branches are gone:
  - `SynapseView` holds one `taskPlanTracker` instance; `handleSessionEvent()`'s
    `tool.execution_start`/`tool.execution_complete` cases call it and render `renderTodos` via
    `renderTaskPanel(...)` when non-null. `turnToolsUsed.push(toolName)` and the generic
    `addToolCallBlock()` fallthrough stay in the view.
  - `renderTaskPanel(todos)` (chatRenderer.ts) records the rendered plan on the view's tracker
    (`taskPlanTracker.currentTodos = todos`) — a `TodoWrite` render IS the current full plan —
    and `clearTaskPanelState()` clears via `taskPlanTracker.reset()`.
  - Background sessions (`src/view/backgroundSession.ts`'s `BackgroundSession` class) own a live
    tracker instance directly and feed their `tool.execution_start`/`complete`
    handlers through it, ignoring `renderTodos` (no DOM while hidden) — see "Background-session
    state ownership" below for how it's copied to/from the foreground tracker on save/restore.
  Semantics (unchanged by the extraction, now asserted in one place by `test/taskPlanTracker.test.ts`):
  - `TodoWrite`: parses `data.input` with `parseTodoWritePayload()` (a standalone function
    exported from `agentService.ts`, imported directly — not an `AgentService` method) and, when
    it returns a non-null list, calls `renderTaskPanel(todos)` directly (the call is authoritative
    — it fully replaces prior plan state).
  - `TaskCreate`: `tool.execution_start` parses the input with `parseTaskCreateInput()` and
    stashes `{subject, activeForm}` in a `pendingTaskCreates` map keyed by `toolCallId` (the task
    id isn't known until the result arrives). `tool.execution_complete` extracts the id with
    `parseTaskCreateResultId()`, adds a `{status: 'pending'}` entry to the view's `taskPlan` map
    (`Map<taskId, TodoItem>`), and calls `renderTaskPanel([...taskPlan.values()])`.
  - `TaskUpdate`: `tool.execution_start` parses the input with `parseTaskUpdateInput()` and, if
    `taskId` is already tracked in `taskPlan`, patches that entry (`status: 'deleted'` removes it
    instead) and re-renders — but only when the parsed update actually carries a displayable field
    (`status`/`subject`/`activeForm`). The CLI also emits `TaskUpdate` calls that only touch
    untracked fields (e.g. dependencies); those are absorbed without a map mutation or panel
    rebuild, since nothing shown in the panel would change.
  - A malformed/unrecognized payload for any of these three tool names, or a `TaskUpdate` for an
    untracked `taskId`, falls back to the generic `addToolCallBlock()` rendering rather than being
    silently dropped.
  - `renderTaskPanel(todos)` **replaces** the panel contents on every call — the caller always
    passes the full current plan state (either `TodoWrite`'s payload directly, or the
    view-maintained `taskPlan` map's values for the `TaskCreate`/`TaskUpdate` family) — so there is
    exactly one live `.synapse-task-panel` element per turn (created lazily on the first
    plan-related call, kept as the first child of `toolCallsContainer` so the plan reads above
    per-tool detail blocks). Its container receives `.synapse-tool-calls-has-task-panel` when the
    panel is created, which lets the debug-hide rule preserve completed plan containers without a
    relational CSS selector. Each task row shows a text status (`TODO`, `ACTIVE`, `DONE`) and
    its label (the in-progress task shows `activeForm` when present, e.g. "Running tests", instead
    of the imperative `content`). Active rows have an accent dot and bold styling; completed
    rows are struck through.
  - The panel header shows a live elapsed-runtime label reusing the existing per-turn
    `turnStartTime` (`chatRenderer.ts` — the same clock the message-metadata footer's clock badge
    reads). A `window.setInterval` (registered via `registerInterval()`, ticking every second)
    refreshes the label while a panel is visible; `finalizeStreamingMessage()` freezes the label
    at its final value and stops the interval (`clearTaskPanelState()`) without removing the
    panel's DOM, so a completed turn's task panel stays visible in history at its last state.
  - No plan for a turn (no `TodoWrite`/`TaskCreate`/`TaskUpdate` call) → `toolCallsContainer`
    never gets a `.synapse-task-panel` child, so nothing renders (the container itself is hidden
    when empty via existing `:empty` CSS).
  - Turn/session-switch lifecycle: `newConversation()` and `finalizeStreamingMessage()` call
    `clearTaskPanelState()` (clears the tracker via `reset()`, nulls `taskPanelEl`, stops the
    timer). A `BackgroundSession` owns its own live `taskPlanTracker` instance (copied to/from the
    foreground tracker via `snapshot()`/`restore()` on save/restore — see "Background-session
    state ownership" below); `session.idle`/`session.error` in the background call the
    background tracker's own `reset()` for the next turn.
  - **Message metadata footer (`renderMessageMetadata`):** rendered below completed assistant
  messages with chips for elapsed time (`turnStartTime`), token usage (`turnUsage`), and unique tools used
  (`turnToolsUsed`). Early-returns when none of the three are present.
- **Compaction events in debug view:** when the debug toggle is on,
  the `session.compaction_complete` event renders an inline debug block in the chat
  (same visibility gating as tool calls via `.synapse-hide-debug`). It always renders as
  "Compaction complete" and displays pre-compaction tokens, post-compaction tokens,
  tokens removed, duration, and trigger type sourced from SDK `compact_metadata`. Handled in
  `handleSessionEvent()`.
- Session restore: resume by id with the full current session config, replay history from
  `AgentService.getSessionMessages()` (wraps the
  SDK's `getSessionMessages()`, called with no `dir` filter so it searches all project
  directories — sessions are listed unscoped (`loadSessions()` → `listSessions()`), and a
  session's original working directory can differ from the current one (the user can change it
  mid-conversation, and pre-existing sessions predate saved contexts); scoping to the current `dir` would make
  the lookup miss the session and reproduce an empty backlog). Replay walks each transcript
  message's content blocks for `text` (user/assistant) and `thinking` (assistant); `tool_use`/
  `tool_result` blocks are skipped — tool-call replay is a separate follow-up. An unreadable or
  missing transcript degrades to the welcome screen rather than throwing.
- **Conversation context (working directory, context note, scope) belongs to the conversation.**
  `SynapseView` holds it as `workingDir` (vault-relative, `''` = vault root), `contextNotePath`
  (the note attached as context) and `scopePaths`, separate from `activeNotePath` (the
  workspace's live active note).
  - **New conversation:** `newConversation()` resets the working directory to the vault root,
    clears the scope, and sets the context note to the active note. Until the conversation
    starts (`isConversationStarted()` — a session id exists or a message was sent),
    `updateActiveNote()` (`inputArea.ts`) keeps `contextNotePath` following the active note.
  - **After the conversation starts, nothing changes the context automatically.** Switching
    notes only updates `activeNotePath`; the working directory never follows the active note
    (the former `autoUpdateWorkingDirectory` setting and its deferral logic are gone). The user
    changes context explicitly: the working-directory picker or a folder drop
    (`setWorkingDir()`), the scope controls (`openScopeModal()`, `setScope()`, the scope chip's
    remove button), and the state-line note menu (`openContextNoteMenu()` → `setContextNote()`),
    which offers **Use active note: <name>** when the active note differs from the context note,
    and **Remove note from context**. While they differ, the state-line note gets
    `.is-detached` (dotted underline) and its tooltip names both notes. The live editor
    selection still replaces the note for the turn it's sent with — selecting text is itself a
    user action. While the chat has focus, the selection is read from the most recently used
    editor (main area or popout window), not from whichever Markdown view comes first.
  - **Persistence:** every user change, and `session.init` (the first moment a new
    conversation has an id), calls `saveConversationContext()`, which writes
    `{workingDir, notePath, scopePaths, disabledSources?, model?, agent?}` to `settings.sessionContexts[sessionId]` via
    `upsertSessionContext()` (`sessionConfig.ts`; insertion-order LRU capped at
    `MAX_SESSION_CONTEXTS` = 200). Deleting a session from the sidebar drops its entry; renaming a
    note rewrites matching `notePath`s (`handleNoteRenamed()`, a `vault.on('rename')` handler).
  - **Extension sources (per conversation).** The **Sources** button in the lower toolbar (next to
    **Debug**, `configToolbar.ts`) opens a popover that switches skills, plugins and MCP servers
    on or off for the foreground conversation. `SynapseView.disabledSources` is a deny-list of
    keys (`skills:<source>`, `plugin:<id>`, `mcp:<server>`; empty = everything on, so new
    extensions default to on). The source list comes from the last `getContextUsage()` snapshot
    from `AgentService.probeExtensionInventory()` (`agent-service.md`): when the popover opens, the view
    starts a prompt-less CLI query (`refreshSourceProbe()` — no message, no model call, no transcript;
    waits until no MCP server is `pending`; reused for a minute per cwd) and re-renders the list when it
    answers. The probe is unfiltered, so disabled sources keep their cost and can be switched back on;
    `lastContextUsage` (only captured while nothing is disabled) is the fallback if the probe fails;
    sources already disabled always keep a row. `buildSessionConfig()` turns
    the set into SDK options via `buildSourceFilter()` (`view/sourceFilter.ts`): a disabled
    marketplace plugin → `settings.enabledPlugins[id] = false`; a disabled vault `_synapse/` plugin
    is dropped from `plugins`; a disabled MCP server → `disallowedTools: ['mcp__<server>']`; a
    disabled skill source narrows `skills` (intersected with the agent's `enabledSkills`). Toggling
    sets `configDirty`, so the change applies from the next message (rebuild + `resume`). The set
    is persisted in `ConversationContext.disabledSources` (omitted when empty), restored with the
    rest of the context and reset by `newConversation()`.
  - **Model and agent (per conversation).** `ConversationContext.model` (`''` = default model) and
    `.agent` (`''` = Auto) are saved with the context and re-saved by `ConfigToolbar.setModel()` /
    `selectAgent()`. `applyConversationContext()` restores them through the toolbar, agent first so
    the agent's preferred-model auto-switch can't override the saved model, with
    `restoringContext` suppressing saves mid-restore. `resolveSavedSelection()` (`sessionConfig.ts`)
    validates them against the loaded agents/models: a vanished value falls back to Auto/default,
    and an empty list ("not loaded yet") keeps the saved value. Contexts saved before this carry
    neither field (left untouched), and the agent then falls back to the session-name parse in
    `restoreAgentFromSessionName()`. Reasoning effort stays global.
  - **Restore:** `selectSession()` (`sessionSidebar.ts`) applies
    `resolveConversationContext()` before building any session config — for both the background
    and cold-resume paths — so a cold resume runs in the cwd the conversation was left in.
    Sessions with no saved context (created before this existed) fall back to the SDK's recorded
    `SDKSessionInfo.cwd` mapped back to a vault-relative folder (vault root if outside the vault
    or missing), with no note and no scope.
  - `handleSend()` attaches `contextNotePath` (not the live active note) and uses it for
    note-image auto-include and the per-turn `Active note:` line; a context note that no
    longer exists is skipped.
  - **Every `configDirty` rebuild carries the conversation forward:** the toolbar-toggle pattern
    (agent/model/reasoning/tools) still marks `configDirty` and lets `ensureSession()` rebuild
    the `Session` — that part is unchanged, and deliberately so (see `agent-service.md`'s
    "Carrying a conversation across a rebuilt Session" for why there's no live query to mutate
    instead). `ensureSession()` reads the outgoing `Session`'s `resumeSessionId` (its own id, or
    the one it was seeded with and has not used yet) before tearing it down and seeds the rebuilt `SessionConfig` with it (`buildSessionConfig({..., resume})`),
    so the new `Session`'s first `send()` still resumes the prior conversation even though the
    `Session` object itself is new.
  To anchor path resolution, the session is configured with standard system instructions containing
  the absolute vault root, active note path, and working directory, preventing the LLM from constructing
  incorrect absolute paths (e.g., nesting file paths under attached image subfolders).
  All of these blocks are delivered as either part of
  `systemPrompt: {type: 'preset', preset: 'claude_code', append: ...}` — appended to Claude
  Code's default system prompt, never replacing it — or, for volatile content, inlined into the
  per-turn user message instead (see the stable-vs-volatile split below). (A plain-string
  `systemPrompt` replaces the whole default prompt and the model stops using tools/reading
  files; this applies to chat, advanced search, and the Telegram bot alike.)
  **Stable vs. volatile split:** the system prompt sits at the front of every
  request, so any change to `systemPrompt.append` invalidates the SDK's cached prefix *and*
  all conversation history behind it — measured at ~50K tokens re-written at cache-write price
  on a turn that changed nothing but the appended block's volatile fields. `buildSessionConfig()`
  (`synapseView.ts`) only ever puts session-stable content in `systemPrompt.append`: the vault
  root, `buildResilienceHint()`, and the static body of `buildSelfImproveHint()` (no longer
  parameterized by agent name). Everything that can change between turns of the same resumed
  conversation — active note, working directory, the `[Vault Structure]` block, and the current
  agent name — is instead built by `buildTurnContextBlock()` (`sessionConfig.ts`) and appended
  to the *user message* on every send (`handleSend()`, after the conversation-history injection),
  where a change only costs that turn's own tokens instead of the whole cached prefix. The
  search and Telegram paths apply the same split (`buildCurrentAgentLine()` inlined into the
  search prompt / Telegram message text) even though their own volatile fields happen to be
  effectively constant in practice — advanced search starts a fresh session per query, and the
  Telegram bot has no active-note concept — so the split costs nothing there but keeps the
  three call sites consistent.
  A compact `[Vault Structure]` block, part of the per-turn context above, lists top-level
  vault folder *names only* — no `(N items)` counts — excluding system folders (`.obsidian`,
  `.trash`, the synapse folder, and any dot-prefixed folder). This gives agents awareness of
  the vault's organization without reading note contents. The scan is performed by
  `scanVaultStructure()` in `configWriter.ts` (its return shape, including `fileCount`, is
  unchanged — only the formatter stopped emitting it); the formatter `buildVaultContextBlock()`
  lives in `sessionConfig.ts`.
  A compact `[Self-Improve]` detection block is appended to every session's system prompt
  (chat, search, and Telegram bot) via `buildSelfImproveHint()` in `sessionConfig.ts`.
  It teaches the active agent to recognize when the user expresses a customization preference
  and propose creating or modifying a Synapse artifact (agent or skill), pointing it at the
  starter-kit `synapse-config` skill for formats and the setup workflow, always asking
  permission before writing. The current agent name is delivered separately, per-turn, by
  `buildCurrentAgentLine()` (see the stable-vs-volatile split above).
  A compact `[Resilience]` block is appended to every session's system prompt (chat, search,
  and Telegram bot) via `buildResilienceHint()` in `sessionConfig.ts` — retry-once-then-ask
  guidance for failed writes/edits and confirm-before-acting guidance for referenced
  attachments; see "Write/edit tool error guidance" below. This matters most for
  the Telegram bot, which runs unattended with `permissionMode: 'bypassPermissions'` and no UI
  to catch a silent failure — `buildResilienceHint()` stays session-stable and is never moved
  out of `systemPrompt.append`, so this guidance can't be silently dropped by the stable/
  volatile split.
  When `settings.autoIncludeNoteImages` is enabled (default),
  `handleSend()` reads the active note content, scans for image embeds (`![[image.png]]` and
  `![alt](path.png)` syntaxes), resolves them to vault files via `resolveNoteImageEmbeds()`
  (`sessionConfig.ts`), deduplicates against manual attachments, and auto-attaches the first N
  images (capped at `min(settings.maxNoteImages, model.capabilities.limits.vision.max_prompt_images)`)
  as `{type: 'image'}` `ChatAttachment` items. Images beyond the cap are silently skipped.
  The shared `IMAGE_EXTS` constant (`src/types.ts`, not `src/view/types.ts`) defines the supported image extensions
  (`png, jpg, jpeg, gif, webp, bmp, svg`). Non-vision models are unaffected (the SDK/model
  handles or ignores image attachments gracefully).
- **Tool approval never persists to disk.** `buildSessionConfig()`'s `permissionHandler`
  (the `CanUseTool` passed as `canUseTool`) has two branches, and neither writes a
  `.claude/settings.local.json` into the vault or anywhere else:
  - `settings.toolApproval === 'allow'` (auto-allow) returns `{behavior: 'allow', updatedInput:
    input}` with **no** `updatedPermissions` at all — every call is allowed anyway, so echoing the
    CLI's suggested permission updates back would only persist rules that buy nothing.
  - Otherwise, `ToolApprovalModal` opens. Its **Allow** button forwards as `updatedPermissions`
    only what the modal lists as granted: the CLI's `addRules`/`'allow'` suggestions. `setMode`,
    `addDirectories` and every other update type are dropped, so one click never switches the
    permission mode or widens the directories unseen. With no such rule, `updatedPermissions` is
    omitted and only the call in front of the user is approved. The forwarded rules go through
    `sessionScopePermissions()` (`agentService.ts`), forcing every update's `destination` to
    `'session'` regardless of what the CLI suggested (directory-shaped grants, e.g. an out-of-vault folder attachment, come back
    suggesting `'localSettings'`, which the SDK would otherwise write to `<cwd>/.claude/settings.local.json`
    inside the vault — including drive-wide grants like `Read(//d//**)`). Session scope still keeps
    the approval in effect for the rest of that conversation (no re-prompt loop for the same path)
    without touching disk. See `agent-service.md`'s "Session-scoped permission updates" for the
    helper.
- **Deliberate permanent grants via Always allow.** `ToolApprovalModal` offers a third
  action, **Always allow**, alongside **Allow** and **Deny**:
  - **Allow** — conversation-scoped, writes nothing. When rules are suggested, the modal lists
    them and says **Allow** grants them for the current conversation.
  - **Always allow** returns the same `{behavior: 'allow', ...}` `PermissionResult` as **Allow**
    (so the current conversation is granted immediately) but the modal additionally resolves a
    `persistRules: string[]` alongside it — the rule string(s) (`permissionRuleToString()`'s
    syntax) derived from `extractAllowRuleStrings(request.suggestions)`, or, if the CLI sent no
    `addRules` suggestion to derive one from, a bare `toolName` rule so the button is never a
    no-op. **The modal shows these exact rule strings above the buttons before they can be
    clicked** — the literal text that will be written, not a paraphrase — specifically so a
    drive-wide suggestion like `Read(//d//**)` is visible before the user makes it permanent.
  - The modal itself never writes to disk (it only returns `persistRules`); `buildSessionConfig()`'s
    `permissionHandler` is the one call site that does, via `configWriter.persistToolApprovalRules()`
    (see `config-writer.md`) — matching the `configWriter.ts` file-writing rule in `CLAUDE.md`. A
    write failure (e.g. malformed existing plugin settings file) surfaces as a `Notice` but does
    not revoke the in-memory grant already returned to the SDK for the current conversation.
  - There is no in-app UI to remove a persisted grant — `wiki/Customization.md` documents
    editing the plugin folder's `settings.json` `permissions.allow` list directly.
- **Cancelled and background asks.** The handler passes `options.signal` to the modal. On abort
  the modal closes with a deny (it does not open if already aborted), and nothing is granted or
  persisted from an ask whose signal has aborted, whatever was clicked. When the asking
  conversation is not the one on screen, the modal says so and names it.
- **Risk hints suppress Always allow and default-approve (issue #268).** SDK 0.3.268 attaches two
  hints to `canUseTool`'s options for asks the CLI itself flags as unsafe to hand a blanket rule
  or a careless keystroke — `defaultToNo` and `suppressAlwaysAllowRule` (e.g. a dangerous-`rm`
  check). `buildSessionConfig()`'s `permissionHandler` forwards both straight through to
  `ToolApprovalModal`, which maps them to presentation via the pure, DOM-free
  `resolveToolApprovalPresentation()` (unit-tested in `test/toolApprovalModal.test.ts`, no live
  CLI or Obsidian needed):
  - `suppressAlwaysAllowRule` hides the **Always allow** button and its rule-preview block
    entirely (replaced with a one-line note) and stops a plain **Allow** click from attaching
    `updatedPermissions` — the ask is approved for this one call only, nothing wider is offered.
    The permission handler also skips the `sessionToolGrants` in-memory accumulation (below) for
    the same ask, so no other code path re-derives a broader rule the CLI already ruled unsafe.
  - `defaultToNo` opens the modal with **Deny** focused instead of **Allow**, and **Allow** does
    not get the `mod-cta` default-button styling — a stray Enter/Space right after the modal
    opens denies rather than approves.
  - With neither hint set the modal behaves exactly as before (#193/#197): **Allow** focused and
    styled as the default action, **Always allow** shown with its rule preview.
- **In-memory tool-approval grants.** `SynapseView.sessionToolGrants` (a `Set<string>` of CLI
  rule strings, e.g. `Read(C:\path\**)`) accumulates approved grants for the life of the
  conversation and re-injects them into every query via `Options.settings` — see
  `agent-service.md`'s "In-memory tool-approval grants" for the
  `extractAllowRuleStrings()`/`buildInMemoryPermissionSettings()`/`Session.applyToolGrants()`
  mechanism. Nothing is written to disk; the set lives only in memory.
  - Each conversation has its own `Set` object. `buildSessionConfig()` captures it, so the
    handler acts for the conversation that asked, not the one in front when the user clicks. On an
    `'allow'` result with `addRules`/`'allow'` suggestions it adds the rule strings to that set and
    calls `applyToolGrants(...)` on that conversation's latest `Session` (recorded by
    `registerSessionEvents()`), so the *next* `send()` on the same, un-rebuilt `Session` already
    carries the grant — a session that only picked it up on the next `configDirty` rebuild would
    still re-prompt for every turn in between.
  - `buildSessionConfig()` also seeds a freshly (re)built `Session`'s initial `settings` from
    whatever `sessionToolGrants` already holds, the same way `resume` carries the conversation's
    session id across a rebuild — so a rebuild triggered by e.g. a model change never drops an
    already-approved grant.
  - **A new conversation gets a new set.** `newConversation()` assigns one rather than clearing
    the old, which a background conversation may still hold. The set survives a `configDirty`
    rebuild and moves to `BackgroundSession` and back as the same object; `selectSession()`
    (`sessionSidebar.ts`) assigns an empty one before either restoring a background conversation's
    set or cold-loading one this view has no grants for.
  - The settings layer (plugin folder's `settings.json`) is merged *underneath* whatever
    `sessionToolGrants` produces here, inside `AgentService.routeQueryOptions()` — not a second
    merge point in the view layer. A vault-level `permissions.deny` rule still applies even after
    a grant is added mid-conversation, because the merge happens fresh on every query build; see
    `agent-service.md`'s "Vault settings layer".
- **`AskUserQuestion` gets a dedicated question UI, not the approval gate.**
  `buildSessionConfig()`'s `permissionHandler` checks `toolName === 'AskUserQuestion'` **before**
  the `settings.toolApproval === 'allow'` auto-allow short-circuit and before `ToolApprovalModal`
  — `canUseTool` fires for this tool on the Agent SDK path, and allowing it with **no** `answers`
  (which is what auto-allow's `updatedInput: input` passthrough would do) leaves the call
  unanswered, causing the model to fall back to prose instead of a structured question.
  (A bare `AskUserQuestion` entry in `allowedTools` would shadow the `canUseTool` callback
  entirely — the SDK warns `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED` — so none is added.)

  - `AskUserQuestionModal` (`src/modals/askUserQuestionModal.ts`, mirroring `ElicitationModal`'s
    promise-resolving structure) renders every question (1-4) with its `header` chip, the question
    text, and each option (2-4) as a selectable card (label + description); `multiSelect: true`
    allows several cards selected at once, `false` allows exactly one. Every question also offers
    an **Other** free-text card — the tool description tells the model the harness supplies one,
    so the model never sends one itself. Submit stays disabled until every question has an answer
    (a selected option or non-empty Other text). The Other field claims the answer on **typed
    text, not on focus** — on a single-select question claiming it clears the selected option, so
    focusing alone would silently drop the user's pick and leave Submit disabled with nothing
    typed to replace it.
  - **The option cards carry their own keyboard semantics.** They are `div`s (so a card can lay out
    a label, description and preview) rather than native inputs, so the modal sets the roles and
    key handling by hand: the options container is a `radiogroup` (single-select) or `group`
    (multi-select) labelled by the question text, each card is a `radio`/`checkbox` with
    `tabindex="0"` and a maintained `aria-checked`, Enter/Space toggles it (both default-prevented
    — Space would scroll, Enter would submit), and the arrow keys move focus within the question's
    cards. The Other option's control is the text input itself, natively focusable, so it takes an
    `aria-label` instead of a role. This is not cosmetic: the modal blocks the agent's turn until
    it is answered or dismissed, so click-only cards would strand a keyboard-driven user.
  - On submit, the pure `buildAskUserQuestionAnswers()` helper (exported standalone, no DOM/Obsidian
    dependency, so it's unit-tested in `test/askUserQuestionModal.test.ts` without a live CLI or
    vault) maps the per-question selection state to the `answers`/`annotations` shape the CLI
    expects: `answers` is keyed by the **question text**, valued by the selected option's
    **label** — for `multiSelect`, the selected labels joined with `", "` (e.g.
    `"Alpha, Gamma"`, in option order); an "Other" answer is the typed string as-is, appended
    **after** the selected labels since it is not one of the listed options.
    `annotations[question].preview` is populated only for a single-select answer whose one
    selected (non-Other) option carries a `preview` — a joined multi-select answer or a free-text
    Other answer has no single option's preview to attach, so annotations are omitted for those.
  - **Selection state is positional, not keyed by question text.** Nothing in the tool's schema
    forbids two questions carrying identical `question` text, so `states` is an array parallel to
    `input.questions` — keying it by text would make both questions share one selection and mirror
    each other in the UI. The CLI's `answers` map *is* keyed by that text and therefore has a
    single slot for both, so on emit their answers merge into it (deduplicated, first annotation
    wins) rather than the later question silently discarding the earlier one's answer.
    The modal resolves `{behavior: 'allow', updatedInput: {...input, answers, annotations}}` (SDK
    result type: `PermissionResult`'s `updatedInput?: Record<string, unknown>`).
  - Dismissing the modal (Esc/close/Cancel button) resolves `{behavior: 'deny', message: 'Denied
    by user'}` rather than hanging or submitting empty answers.
  - This is a question UI, not an approval gate: unlike `ToolApprovalModal`, there is no
    `suggestions`/`persistRules`/`sessionToolGrants` handling for this branch.
  - **Unattended paths still deny it**, with a message explaining no one is available to answer
    rather than the generic wording: `autoApproveReadOnlyTools`
    (`agentService.ts`, used by search/local-model call sites) special-cases `toolName ===
    'AskUserQuestion'` before its normal fallback-deny message.
- **Attachment delivery:** the input area supports drag/drop (OS and vault files),
  clipboard paste (screenshot to blob), and the paperclip attachment button. The Agent SDK's
  `query()` `Options` has no top-level `attachments` field — `prompt` is
  `string | AsyncIterable<SDKUserMessage>` — so attachments are delivered by **inlining an
  absolute path into the prompt text**, the same "the transport strips extra fields" pattern
  already used for `selection`/`clipboard` content. `buildPrompt()` (`sessionConfig.ts`) inlines
  `file`/`image`/`directory` attachment paths (resolved to absolute OS paths via
  `vaultBasePath`), vault scope paths, clipboard text, and selection text. This gives the model
  a real path it reads itself with its own `Read` tool (which already supports image files).
  `type: 'blob'` attachments (clipboard-pasted images — base64 data, no path) are first written
  to a temp file by `materializeBlobAttachments()` under
  `<os.tmpdir>/obsidian-synapse-attachments/`, then inlined the same way as file attachments;
  temp files are tracked per-view (`SynapseView.attachmentTempFiles`) and deleted via
  `cleanupAttachmentTempFiles()` in `onClose()` (view unload). For any attachment path that
  falls outside the session's actual `cwd` (`SynapseView.getWorkingDirectory()` — the vault
  root, or a narrower subfolder when the user scopes the working directory) — e.g. out-of-vault files, OneDrive-synced folders, blob temp
  files, or vault-relative attachments outside a scoped working directory —
  `computeAdditionalDirectories()` computes the parent directory and it's passed as
  `Session.send({additionalDirectories})`, merged with the session's own
  `config.additionalDirectories` (see agent-service.md) so the SDK grants read access beyond
  the session `cwd`. Containment is checked with a path-boundary-aware helper (`path.relative`
  based, not raw string prefix matching) so a sibling folder that merely shares a string
  prefix with the boundary (e.g. `vault-backup/` vs `vault/`) isn't miscounted as "inside".
  Attachment tag icons correctly distinguish image types: `type: 'blob'`
  (clipboard paste) and `type: 'file'` with an image extension both display the image icon,
  matching the existing `type: 'image'` path.
  Every model — Claude or local (`AgentService.isLocalModel()`) — runs through the same Agent
  SDK/CLI path, with `resume` and the agentic `Read` tool, so the SDK path alone owns image
  delivery and conversation continuity for all models. There is no separate local-model send
  path in `handleSend()`.

- Sessions are auto-named `<Agent>: <first message>`; search sessions are tagged.
  A new session's id is unknown until the first send streams a message: `handleSend()` stores
  the first-prompt snippet in `pendingSessionLabel`, and the `session.init` event (dispatched
  by the `Session` wrapper when the SDK delivers the id — see agent-service.md) adopts the id
  into `currentSessionId`, writes the `[chat] <Agent>: <snippet>` name, and adds the sidebar
  entry. Never write a session-name entry keyed by an empty id: `registerInlineSession` (view
  method; the shared free-function registrar used by the editor menu and the edit modal is
  exported from `synapseView.ts` and delegates to it), and advanced search all no-op when
  `sessionId` is
  empty (aborted queries), and `onOpen()` deletes any legacy `''`-keyed entry left by older
  builds.

## Switching conversations or stopping while a turn is starting

The conversation's grant set object (see "In-memory tool-approval grants") also identifies the
conversation to code that resumes after an `await`.

- **The prompt stays with its conversation.** `handleSend()` reads the composer state it needs
  before its first slow step and sends on the `Session` it got from `ensureSession()`. If the user
  moved on before that `Session` existed, or it was disconnected by leaving, nothing is sent: the
  text returns to an empty composer with a notice. If the conversation merely moved to the
  background, the prompt is still sent there.
- **Failures stay with their conversation.** When a send fails and its conversation is no longer
  in front, there is no chat message and no retry (a background session records its own errors).
- **`ensureSession()`** returns `null` and adopts nothing if the user moved on while it was
  building. One build runs per conversation at a time, so a resend during a rebuild still resumes
  the history. Each build buffers only its own session's early events.
- **No id yet.** A session without an id cannot be kept in the background, so **New
  conversation** and opening another conversation unsubscribe and disconnect it.
- **Stop** also cancels a send that has not reached the CLI (session setup, attachment writing).

## Background-session state ownership

`BackgroundSession` (`src/view/backgroundSession.ts`) is a chat session kept running while the
user is looking at a different session — no longer a struct the foreground view fills and
drains (audit §4, issue #237: the previous `view/types.ts#BackgroundSession` was a ~30-field
1:1 mirror of `SynapseView`'s mutable state, including a `savedDom: DocumentFragment` that
physically moved live DOM nodes out of the chat container and back in).

- **It owns its own state, no DOM refs.** Fields: `sessionId`, `session` (the SDK `Session`),
  `messages`, `sessionToolGrants`, `isStreaming`, `streamingContent`, `streamingReasoning`,
  `reasoningComplete`, `turnStartTime`, `turnToolsUsed`, `turnUsage`, and a `taskPlanTracker`
  (a live `TaskPlanTracker` instance — see "Task/plan tracking panel" above). It holds **no**
  `activeToolCalls`/`streamingComponent`/`streamingBodyEl`/`streamingWrapperEl`/
  `toolCallsContainer`/`reasoningEl`/`reasoningBodyEl`/`taskPanelEl`/`savedDom` — those are
  transient DOM concerns that belong only to whichever session is currently foreground.
- **`attach(callbacks)`/`detach()`** replace the old free function `registerBackgroundEvents()`.
  `attach()` registers typed `Session.on()` handlers (same `SessionEvents` map the foreground
  `registerSessionEvents()` uses — an unlisted event is still a compile error) that mutate the
  model's own fields directly (no `bg.` struct indirection) and call back into
  `BackgroundSessionCallbacks.onIdle()`/`onError()` so the sidebar can refresh its list without
  the model needing to know about sidebar DOM. `detach()` unsubscribes; both are idempotent.
  A third callback, `onRunResult(cumulativeCostUsd)`, fires on `assistant.run_result` — issue
  #271 follow-up: a run that finishes while its session is hidden previously left the persisted
  cost baseline (`SynapseSettings.sessionCostBaselines`, see "Run cost reporting" in
  `agent-service.md`) stale until the session was brought back to the foreground, so a plugin
  reload in between overstated the next cold resume. `BackgroundSession` reads
  `Session.cumulativeCostUsd` itself and only calls back with the raw value; it does not touch
  settings directly. `SessionSidebarController.saveCurrentToBackground()` wires that callback to
  `SynapseView.saveSessionCostBaseline(bg.sessionId, cumulativeCostUsd)` — the same persistence
  path the foreground handler uses. No cost-threshold notice or other UI runs while hidden;
  this is persistence only.
- **`SessionSidebarController.saveCurrentToBackground()`** empties `chatContainer` (no more
  fragment capture), constructs a `new BackgroundSession({...})` from the view's current
  plain-data state, copies the foreground `taskPlanTracker`'s `snapshot()` into the new
  instance's own tracker via `restore()`, and calls `attach()` only if the session is still
  streaming. Eviction of the oldest idle background session (`MAX_BACKGROUND_SESSIONS = 8`)
  calls `evicted.detach()` instead of iterating a raw `unsubscribers` array.
- **`restoreFromBackground()` reconstructs the DOM by re-rendering from state, always** — it no
  longer branches on a saved DOM fragment. It clears the view's reasoning and task-plan state
  before copying the background one in, since clearing afterwards would erase it. Finalized history renders via
  `renderer.renderMessageBubble()` for each message (the same path a cold, SDK-transcript
  restore already used). If the session is still streaming, it then calls
  `renderer.addAssistantPlaceholder()` for a fresh placeholder and populates it from
  `streamingReasoning` (`syncReasoningContent()` + `finalizeReasoning()` if already complete) and
  `streamingContent` (`updateStreamingRender()`), and renders the task panel if the restored
  tracker has a plan. The one accepted simplification: a tool-call block still `is-live` when
  the session went to the background is not restorable in full visual detail — only its
  plain-text/reasoning/task-plan effects survive. This is not a new gap: a session that
  *finishes* in the background has always re-rendered from `messages` and dropped that same
  per-turn tool-call/metadata DOM; this just makes the still-streaming path consistent with it
  instead of special-casing it with a DOM fragment.
- **No listener-gap window during restore (reviewer-flagged HIGH fix).** `bg` stays `attach()`ed
  — still routing SDK events into its own model — through every `await` in the history-render
  path above; only once history is fully rendered (including catching up on any message(s) a
  live `session.idle`/`session.error` pushed to `bg.messages` *while* that render was in
  flight — a `while` loop re-checks `bg.messages.length` after each render) does
  `restoreFromBackground()` call `bg.detach()`, immediately followed — with **zero** `await` in
  between — by copying `bg`'s then-current fields onto the view and calling
  `registerSessionEvents()`. An earlier version detached `bg` first and only registered
  foreground handlers after awaiting the render, so any event arriving in that window (a final
  delta, a `tool.execution_complete`, or the terminal `session.idle`/`session.error`) had no
  listener at all and was silently dropped. `test/backgroundSessionRestoreOrdering.test.ts`
  guards the ordering at the source level.
- **Monotonic selection token guards concurrent session switching:** `selectSession()` increments a
  monotonically increasing `selectionToken` before initiating restore or cold load.
  `restoreFromBackground()` and `selectSession()` verify token freshness before and between async
  renders, and immediately before adopting background state. If superseded by a newer selection
  (or `newConversation()`), the earlier operation aborts cleanly without calling `bg.detach()` or
  mutating foreground state, ensuring the superseded session remains safely attached in
  `activeSessions` and the latest user selection always wins foreground ownership.
- **Active-stream switching stays correct:** `unsubscribeEvents()`/`registerSessionEvents()`
  still gate whether events reach the foreground `handleSessionEvent()` switch vs. a
  `BackgroundSession`'s own `attach()`ed handlers — exactly one of the two is ever listening for
  a given `Session` at a time, so a switch never double-delivers or drops an event.

## Context-window gauge and live command/agent lists

`Session` (not the view) owns the cache; `synapseView.ts` only reads it via three getters and
reacts to a `session.metadata` `SessionEvent`. See `agent-service.md`'s "Query metadata cache"
for the `Session`-side mechanism and its one-turn-stale/timing caveats.

- **The gauge** (`.synapse-context-indicator`, built in `configToolbar.ts`'s
  `buildConfigToolbar()`, before the debug-toggle spacer): an editorial hairline meter
  (`.synapse-gauge-track` with accent `.synapse-gauge-fill` and a tabular mono percentage
  `.synapse-gauge-value`) with a tooltip giving the raw token counts (`~totalTokens / maxTokens`)
  and a note that the figure is one turn stale. `updateContextIndicator()` reads
  `this.currentSession?.cachedContextUsage` and:
  - **Renders nothing** (`is-hidden`, empty text) when it's `undefined` — before any session has
    captured a value. Never a placeholder `0%`.

  - Adds `is-context-warning` at ≥75% and `is-context-critical` at ≥90% (percentage from the
    SDK's own `SDKControlGetContextUsageResponse.percentage`, `sdk.d.ts:3586` — not recomputed
    or estimated here).
  - Called from `handleSessionEvent()`'s `'session.metadata'` case (after every capture
    attempt, successful or not), and from every point `currentSession` identity changes —
    `ensureSession()` (a `configDirty` rebuild starts a new `Session` with an empty cache),
    `disconnectSession()`, `newConversation()`, and the sidebar's `restoreFromBackground()`/
    `selectSession()` cold-resume path (`sessionSidebar.ts`) — so the gauge never shows a stale
    session's numbers under a different session's tab.
- **Slash-command popup and agent picker** merge the live cache with the directory scan:
  `getEffectiveSkills()`/`getEffectiveAgents()` (`configToolbar.ts`) return
  `mergeLiveSkills(session.cachedSupportedCommands, this.skills)`/
  `mergeLiveAgents(session.cachedSupportedAgents, this.agents)` (`sessionConfig.ts`) when the
  current session has captured a value, else the unchanged directory-scan result (`this.skills`
  from `scanSkills()`, `this.agents` from `scanAgents()`). A session that has never sent a turn
  has an empty cache, so this transparently falls through to the scan.
  - **The merge rule is: the CLI decides membership, the scan supplies config.** An agent the
    CLI did not load is dropped (the CLI is authoritative about what actually loaded); an agent
    present in both keeps its scanned `AgentConfig`. This matters because `AgentInfo` has no
    `tools`/`skills` and `applyAgentToolsAndSkills()` reads `skills: undefined` as "enable all"
    — replacing a scanned config outright would silently widen a vault agent that had
    deliberately restricted itself. Same rule for skills, so a vault skill keeps its
    `folderPath`.
  - `inputArea.ts`'s slash popup (`updateSkillPopup()`) filters `getEffectiveSkills()` (not
    `this.skills` directly) by `enabledSkills`.
  - `configToolbar.ts`'s `selectAgent()` looks up the chosen name in `getEffectiveAgents()`
    (not `this.agents` directly); `updateConfigUI()` populates the `<select>` from the same.
  - `applyAgentToolsAndSkills()` — the agent-declared `skills:` restriction filter — filters
    `getEffectiveSkills()`, so a CLI-sourced skill list is restricted the same way a
    scan-sourced one is.
  - **Only the gauge refreshes on `session.metadata`.** That event fires once per `assistant`
    message, i.e. repeatedly mid-turn, and `updateConfigUI()` mutates session configuration
    (rebuilds the `<select>`, can reset `selectedAgent`, rewrites `enabledSkills`). The
    agent/skill lists therefore refresh on `session.idle` instead, which is also when a
    one-turn-stale cache is meaningful.
  - The mapping is lossy in one direction: `AgentInfo` (CLI) carries no `skills`/`tools`
    restriction or markdown body, so a CLI-sourced `AgentConfig` entry always has
    `skills: undefined`/`tools: undefined` (= "all enabled", the same default the scan path
    uses for an agent that declares no restriction) and `instructions` falls back to
    `description`. `SlashCommand` (CLI) has no vault folder, so a CLI-sourced `SkillInfo`
    entry's `folderPath` is `''` — never read for those entries, since nothing in the popup or
    picker resolves a folder path for display.

## Welcome screen and setup button

`ChatRendererController.renderWelcome()` (empty chat) shows the intro and a **Set up Synapse** button.
Clicking it sends `SETUP_PROMPT` through `handleSend()`, which makes the `synapse-config` skill run its
setup (permissions first, then writing styles), and sets `settings.setupStarted = true`. Until then the
button is highlighted (`mod-cta`); afterwards it is shown quietly (same button, no accent), so setup
stays one click away. The flag lives in `data.json` (a UI preference, not a secret).

## Slash commands in the send path

`handleSend()` (`synapseView.ts`) classifies the trimmed input with `isSlashCommandInput(input,
names)` (`view/sessionConfig.ts`): the first token must match `^/\S+` and its name must be
`model`, a `lastSupportedCommands` name, or a `skills` name (case-insensitive) — so
`/tmp/foo is broken` is a normal message. For a slash command the CLI parses everything after the
name as its argument, so the prompt is sent **verbatim**: no auto-attached active note/selection,
no note-embedded images, no cursor-position line, no `buildTurnContextBlock()` output. Rule for
explicit input: manual attachments and vault scope are not sent with a slash command (and not
shown on its user bubble); they stay staged for the next normal message. Non-slash messages are
unchanged.

`/model` is handled natively before any session work (no CLI round-trip, no streaming):
`parseModelCommand()` extracts the argument. No argument → info message from `formatModelStatus()`
(current selection, `Auto (default)` when `''`, plus alias rows' `resolvedModel` from the SDK list;
a clear "not loaded yet" message when `models` is empty). `/model <name>` →
`resolveModelCommandArg()` (`default`/`auto` → `''`, else the shared `matchModelTiers()`, ignoring
the `''` Default row) → `configToolbar.setModel()` + `configDirty = true` + confirmation; an
unknown name shows a short error. All slash-command feedback uses `renderer.addInfoMessage()`;
the raw prompt/context is never echoed.

## Loop turn/cost thresholds

Opt-in, settings-backed guardrails for interactive Tier-1 chat runs — distinct from the SDK's
raw `maxTurns` cap (which fails silently with "Reached maximum number of turns (N)"): these are
plugin-side limits that auto-cancel the in-flight run via the existing `Session.abort()` path
(`agent-service.md` "Cancellation and timeouts") and show a clear, specific chat message stating
why, via `addInfoMessage()` (not a generic error). All three thresholds default to `0` (off) —
`0` means "no limit" for each independently, so a normal short chat is unaffected by default.

- **Settings** (`src/settings.ts`, Capabilities tab, "Chat run guardrails"): `loopTurnThreshold`
  (max agent turns), `loopTokenThreshold` (max cumulative tokens: input + output only — see
  **Token threshold** below), `loopCostThresholdUsd` (max dollar cost). Free numeric inputs, not
  a free-text budget prompt — these are always-on session defaults, not a per-run prompt, so a
  plain number field fits better than parsing `$5`/`5 tokens` strings. Parsed with `Number()` +
  `Number.isInteger()` (not `parseInt()`, which would truncate scientific notation like `1e2` at
  the `e` and silently floor fractional input) — non-integer or out-of-range input is rejected
  outright rather than saving a value that doesn't match what the user typed.

- **Run-level counters** (`SynapseView`): `runTurnCount` and `runUsage.totalTokens` are
  distinct from the existing per-*message* `turnStartTime`/`turnUsage` (reset in
  `finalizeStreamingMessage()` after each rendered assistant message). A single `handleSend()`
  call can span several `assistant.turn_start` events (tool-use loops) before `session.idle`, so
  the run-level counters are reset once per `handleSend()` call (before `ensureSession()`), not
  per rendered message. `runAutoCancelled` gates `checkLoopThresholds()` to fire (and call
  `Session.abort()`) at most once per run, and also suppresses the generic error message that
  the abort's consequences would otherwise add on **both** paths that can report it: the
  `session.error` event, and `handleSend()`'s own `catch` block (the pending `send()` call's
  promise rejects once the abort takes effect, and that rejection can surface through either
  path depending on timing). The guardrail's specific reason has already been shown via
  `checkLoopThresholds()`; neither path re-reports it as a second, generic failure.
- **Turn threshold:** checked in `handleSessionEvent()`'s `assistant.turn_start` case, against
  `runTurnCount` (incremented on every turn start for the run) with a strict `>` comparison —
  by the time turn N is observed the model has already completed N turns of work, so `>` lets a
  run finish up to `turnLimit` turns before cancelling on the attempt to start turn `turnLimit +
  1`. (`>=` would cancel immediately on the very first turn for a limit of 1, allowing zero turns
  of actual work — not the intended "allow up to N" semantics.)
- **Token threshold:** checked in the `assistant.usage` case, against `runUsage.totalTokens`
  (accumulated from every `assistant.usage` event's `inputTokens`/`outputTokens` for the run) —
  real-time, since `assistant.usage` streams mid-run, one event per turn. **Input + output only:**
  `assistant.usage` (dispatched in `agentService.ts`) never carries cache-token fields — those are
  only available on the terminal `result` message alongside `total_cost_usd` (see **Dollar
  threshold** below) — so a threshold based on cache usage isn't achievable in real time without
  the same "cost only known after the run" limitation. The counter and the settings copy both
  reflect input+output only rather than implying cache tokens are tracked.
- **Dollar threshold — informational only, not real-time cancellation:** the Agent SDK only
  reports `total_cost_usd` on the terminal `result` message of a `send()` call (see
  `agent-service.md` "Run cost reporting"), i.e. after every turn of that run has already
  executed — there is nothing left to abort by the time the cost is known. Rather than fake a
  per-turn cost estimate, `loopCostThresholdUsd` is checked in the new `assistant.run_result`
  event handler: if the run's actual cost meets or exceeds the threshold, an info message
  reports the cost and explains it couldn't be stopped in-flight, pointing at the turn/token
  limits for real-time enforcement. This is a deliberate, documented limitation, not a bug —
  see `agent-service.md`'s invariant against fabricated cost estimates.

## Search panel

The exploration (Glob/Grep/Read over file names and contents) and strict JSON-array output
(`file`/`folder`/`reason`) instructions live in the starter **Search** agent
(`src/starter/agents/search.agent.md`). Both modes run it by default: the agent is the toolbar pick,
else `featureAgents.search`/legacy `searchAgent`, else `Search` when installed
(`resolveSearchAgent()`). The per-search prompt (`buildSearchPrompt()`) is the query, the
vault config folder, and a scope line telling the model the search covers the working directory
and all subfolders recursively (`**/` globs, whole-tree Grep) — carried in the request so older
installed Search agents get it too, and because small local models otherwise glob only the top
level; when the agent is not `Search` (another agent, or none installed) the Search
agent's body (`SEARCH_AGENT_INSTRUCTIONS`, exported from `starterKit.ts`) is prepended so output stays
parseable. Results are rendered by `renderSearchResults()` (clickable file rows; prose answers that
aren't JSON render as Markdown in `.synapse-search-answer`). The mode toggle's tooltip (`SEARCH_MODE_TOOLTIPS`) describes the
current mode and what clicking switches to.
Both modes are **read-only**: `tools: ['Read', 'Glob', 'Grep']` (`SEARCH_TOOLS`) — no write or
exec tools regardless of the tool-approval setting.

- **Basic** (`handleBasicSearch`): one-shot `inlineChat` with the feature/search agent,
  `permissionMode: 'default'`, `maxTurns: 20`, adaptive timeout. The search config must always
  include `SEARCH_TOOLS` and a multi-turn budget — `tools: []` + `maxTurns: 1` would fail with
  "Reached maximum number of turns (1)".
- **Advanced** (`handleAdvancedSearch` + `buildSearchSessionConfig`): adds the selected search
  agent, model, vault plugins, and enabled skills (the `skills` option enables the Skill tool
  itself), `maxTurns: 40`, and the resilience/self-improve blocks appended to the
  `claude_code` preset. The resulting session is named `[search] <Agent>: <query>` and added
  to the sidebar (skipped when the query aborted without an id).

Both `inlineChat()` calls pass `app: this.app` and `canUseTool: autoApproveReadOnlyTools`
(`agentService.ts` re-export). `autoApproveReadOnlyTools` allows only Read/Glob/Grep and denies other tool names, safe here
specifically because both search call sites restrict `tools` to the read-only set (`SEARCH_TOOLS`)
— see "Wiring `inlineChat()`'s callers" in `agent-service.md` for the full reasoning (parity with
the SDK path's own auto-approval of read-only tools). This does not open an approval modal per
tool call — up to `maxTurns: 40` of them would make search unusable.


## Error handling

`session.error` events and `handleSend()` catch blocks pass raw errors through
`formatErrorForChat()` (`synapseView.ts`), which strips a leading `Error: ` prefix — via the
shared `stripErrorPrefix()` helper in `toolErrors.ts` (issue #230), which the editor's
`formatErrorForNotice()` also uses.

### Write/edit tool error guidance

Native `Write`/`Edit`/`NotebookEdit` tool calls are executed by the `claude` CLI subprocess —
the plugin has no custom tool implementation to intercept or retry them. Two complementary
mechanisms handle failures:

- **Display:** `tool.execution_complete` events with an error (see `agent-service.md`) are
  checked by `friendlyWriteToolError()` (`src/toolErrors.ts`). For a Write/Edit/NotebookEdit
  failure whose message matches a transient-looking signature (`EBUSY`, `EPERM`, `EACCES`,
  "resource busy or locked", "being used by another process", "permission denied", "locked"),
  it returns an actionable message (e.g. suggesting the file may be locked by sync or open
  elsewhere) shown via `addInfoMessage()`, in addition to the raw error already shown in the
  collapsed tool-call block. `ENOENT` (no such file or directory) is deliberately excluded —
  it's a bad-path logical error, not a transient lock, so it falls through to the existing
  raw-error display along with other non-write-tool and non-transient errors.
- **Retry-once + ask-before-fabricating:** since the plugin can't programmatically retry a
  native tool call, the behavior is instructed via a `[Resilience]` system-prompt block
  (`buildResilienceHint()`, `sessionConfig.ts`) appended in `buildSessionConfig()` alongside the
  `[Workspace Path Information]` / `[Self-Improve]` blocks. It tells the agent to retry a failed
  write/edit once, then stop and ask the user (rather than silently abandoning the task or
  claiming success) if it fails again — and to confirm it actually read a referenced
  attachment/file (via a tool result) before acting on its content, stopping to ask for
  clarification or re-attachment instead of proceeding with guessed/fabricated content if a
  referenced file can't be found or read.

## Editorial design language & primitives

The chat transcript is set like a printed page rather than a messaging app: speech bubbles,
avatars, badges, and colored pill backgrounds are eliminated. Structural clarity is achieved via
typography, hairline rules, and monospace margin rails, with color reserved exclusively for the
interactive accent.

### Typography & bundled serif
- **Newsreader, upright + italic (Latin subset):** Two `@font-face` declarations embedded directly in
  `styles.css` as `data:font/woff2;base64,...` data URIs (~163 KB base64, ~123 KB raw combined),
  ensuring zero runtime network activity, offline operation, and seamless compatibility with
  BRAT/vault installs without external assets.
- **Variable weight axis:** Both files are variable fonts carrying the full `200 800` axis, declared
  as `font-weight: 200 800`. One face per style therefore covers every weight the stylesheet asks for
  — 400 body copy, 500 masthead wordmark, 600 `strong` in assistant prose — so the browser never
  synthesizes faux-bold, and the italic face means `em` never renders as a sheared oblique. This is
  load-bearing for the design: assistant replies are Markdown, so `strong` and `em` appear constantly.
- **SIL OFL 1.1 licence compliance:** Full licence text and copyright notice
  (`Copyright 2020 The Newsreader Project Authors`) are embedded in a comment header in `styles.css`
  directly above the `@font-face` declarations, alongside provenance: the upstream `fonts.gstatic.com`
  URL for each file and the `css2` query that produced them. The bytes are Google's own Latin subset —
  no local subsetting step is involved. An accompanying `OFL.txt` is also committed at the repository
  root.
- **Fallback stack:** Declared via `--synapse-font-serif`:
  `Newsreader, Georgia, 'Iowan Old Style', 'Times New Roman', serif`.
  The bundled subset is Latin-only (`U+0000-00FF` plus punctuation); non-Latin scripts (Greek, Cyrillic,
  CJK) in assistant prose gracefully fall back to the declared serif fallback stack (`Georgia, 'Iowan Old Style', 'Times New Roman', serif`).
- **Voice split:**
  - Assistant voice: bundled serif (`Newsreader`), ~15.5px, line-height 1.62. Links styled with a
    hairline accent bottom border. Inline code remains monospace with subtle background.
  - User voice: Obsidian interface sans (`--font-interface`), 13.5px, line-height 1.55.

### Shared primitives
- `--synapse-rule`: hairline border token (`var(--background-modifier-border)`).
- `--synapse-rule-soft`: softer divider token (`var(--background-modifier-border-focus, var(--background-modifier-border))`).
- `.synapse-rule`: hairline horizontal divider (`height: 1px; background: var(--synapse-rule); border: none;`).
- `.synapse-speaker`: letterspaced small-caps speaker label (`You` / `Synapse` in DOM, rendered uppercase via
  `text-transform: uppercase`), 10px, font-weight 500, letter-spacing 0.15em, with trailing hairline rule
  via `::after` filling remaining width. Associated with the message wrapper via `aria-labelledby`.
  Modifiers: `.you` (`var(--text-muted)`), `.ai` (`var(--interactive-accent)`).
- `.synapse-findings`: ruled definition list container for structured outputs (findings, decisions,
  key-values).
  - `.synapse-finding`: definition item with subtle horizontal borders.
  - `.synapse-finding-key`: uppercase letterspaced key label (10.5px, font-weight 500, letter-spacing
    0.09em, fixed width 74px, faint text).
  - `.synapse-finding-val`: definition value (14px, line-height 1.5).
- `.synapse-ledger`: monospace margin rail container primitive (`border-left: 1px solid var(--synapse-rule); padding-left: 13px;`).
  Used for tool calls container (`.synapse-tool-calls`) and approval modal detail blocks.

### Transcript elements
- **User turn (`.synapse-msg-user`):** rendered as a washed block with a 2px solid interactive accent
  left border (`border-left: 2px solid var(--interactive-accent)`). The wash color uses
  `color-mix(in srgb, var(--interactive-accent) 12%, var(--background-primary))` with a
  `--background-secondary` fallback. No bubble border-radius, full container width, interface sans
  typography. Copy button is positioned at the top-right of the block and fades in on hover.
- **Assistant turn (`.synapse-msg-assistant`):** clean serif body copy, generous measure, unboxed.
- **Tool calls (`.synapse-tool-calls`, `.synapse-tool-call`):** indented margin rail with single
  hairline left border (`border-left: 1px solid var(--synapse-rule)`). Summary row functions as a
  ledger row: tool name (rendered uppercase via CSS), compact arguments summary (`.synapse-tool-call-arg`),
  right-aligned tabular elapsed time (`.synapse-tool-call-time`). Live calls pulse the accent (`is-live`);
  no spinner icon. Expanding a call reveals the input and output detail sections as collapsible code blocks.
  They are hidden when **Debug** is off, along with compaction and message metadata; task-plan panels remain
  visible so the user can follow task progress without enabling diagnostic details.
- **Reasoning blocks (`.synapse-reasoning`):** single hairline left rule, uppercase letterspaced
  summary label (`Thinking…` while streaming with accent pulse, `Reasoning` when complete or historical;
  sentence case in DOM, rendered uppercase via CSS), serif body matching the assistant's voice.
- **Thinking indicator (`.synapse-thinking`):** serif status indicator matching the assistant's
  voice (upright Newsreader). Set upright rather than italic; with the italic face now bundled this is
  a style choice rather than a constraint.

### Masthead

The panel header replaces the previous tab bar with an editorial page head:
- **Serif wordmark:** "Claude Synapse" set in the bundled serif (`--synapse-font-serif`), 19px, font-weight 500, letter-spacing -0.01em.
- **Accent dot (`.synapse-rule-dot`):** 5px circular block in `var(--interactive-accent)`.
- **Kicker (`.synapse-masthead-kicker`):** uppercase letterspaced context line (10px, font-weight 500, letter-spacing 0.14em, faint text). Displays current tab name ("Chat" or "Search"), or the active conversation title (with session prefix stripped) once one exists. Updates live via `updateMastheadKicker()`.
- **Text tabs (`.synapse-masthead-tab`):** uppercase letterspaced text buttons (10.5px, letter-spacing 0.1em) on the right side of the masthead. The active tab is underlined with `--synapse-rule-heavy`.
- **Page head rule:** closed by a heavier rule than the hairlines used inside the transcript (`border-bottom: 1px solid var(--synapse-rule-heavy);`), reading as a printed page header.

### Composer & State line

The input area transforms from a floating card into an editorial ruled footer:
- **Opening rule:** opened by a heavy rule (`border-top: 1px solid var(--synapse-rule-heavy);`). It is **not** a card: no border radius, no drop shadow, and no inset background panel (`background: transparent; border: none; box-shadow: none;`).
- **State line (`.synapse-state-line`):** uppercase letterspaced status line (10px, font-weight 500, letter-spacing 0.13em) positioned above the input and chips. Prints directory/scope/attachment controls followed by the active note or selection. The active note/selection is rendered in the accent color (`.synapse-state-note`); agent/model controls belong to the config toolbar. Updates via `updateStateLine()` as context changes; agent/model selections appear in the toolbar.
- **Textarea (`.synapse-input`):** set in the bundled serif (`--synapse-font-serif`, 14px, line-height 1.5) with an italic placeholder (`color: var(--text-faint); font-style: italic;`), giving prompt writing the tactile feel of writing a note.
- **Composer actions (`.synapse-f-btn`):** text buttons with subtle inline icons for `Scope` and `Attach`, with icon-only folder/paperclip controls in the top state line and accent hover styling.
- **Send button (`.synapse-send-btn`):** 24px square accent block with 2px border radius and centered icon, aligned at the right of the upper config toolbar; Debug sits in the lower toolbar. Transitions to error color and stop icon when streaming is active.
- **Editorial chips (`.synapse-input-chips`):** attachment, active-note, and vault-scope chips adopt hairline borders (`--synapse-rule-soft`), rectangular 2px border radius, and muted typography. All chips remain removable via a hoverable `x` button.
- **Toolbar coexistence decision:** the composer state line focuses strictly on the active note / selection context (`.synapse-state-note`), while the restyled config toolbar below houses the interactive controls (agent, model, reasoning effort, tools, working directory, context gauge, debug), completely eliminating duplicated agent/model readouts across the two surfaces.
- **Sole model control:** the toolbar's `modelSelect` (`configToolbar.ts`) is the sole model-switching control, changed via the shared `setModel()` method.


### Session sidebar

The session sidebar adopts the prototype's starter list pattern (clean unlined contents column):
- **Unlined rows:** Each session item (`.synapse-session-item`) renders with a transparent background, no card borders or drop shadows, and no bottom hairline separator (`border-bottom: none;`).
- **Typography & metadata:** Session titles use the bundled serif (`font-family: var(--synapse-font-serif); font-size: 14px;`). Relative timestamps and message counts are right-aligned, muted (`color: var(--text-faint);`), and set with `font-variant-numeric: tabular-nums`.
- **Active session accent:** Marked exclusively by a 2px solid interactive accent left border (`border-left: 2px solid var(--interactive-accent);`) and accent title color, retaining a transparent background rather than a filled pill or card background.
- **Section headings (`.synapse-sidebar-heading`):** Follow the uppercase letterspaced label primitive (10px, font-weight 500, letter-spacing 0.14em, faint text) with a trailing hairline rule filling the remaining width via `::after`. Renders a "Background" section when active background sessions exist alongside a "Sessions" section.
- **Underline-on-hover affordances:** Header icon controls (new, filter, sort, refresh, bulk delete) and inline row action buttons (rename, delete) use transparent backgrounds with the underline-on-hover border transition (`border-bottom-color: var(--interactive-accent)`), eliminating filled buttons.
- **Keyboard accessibility:** Session items are fully keyboard-navigable (`tabindex="0"`, `role="button"`). Pressing `Enter` or `Space` selects and restores the session, `F2` triggers session rename, and `Delete` confirms session deletion. These keys act only when the row itself has focus, so Enter on its Rename/Delete buttons presses that button. Every single-session delete path, the context menu included, asks for confirmation first.
- **Sorting:** the sort menu offers Modified date / Created date / Name. The `created` case
  sorts by `createdAt ?? lastModified` descending (audit §6, issue #236 — previously a
  byte-identical copy of the `modified` sort). `SessionMetadata` (the SDK's `SDKSessionInfo`)
  carries `createdAt?: number` — "Creation time in integer milliseconds since epoch, extracted
  from the first entry's timestamp" — so the menu entry reflects real creation order; sessions
  missing `createdAt` fall back to their `lastModified`.
- **Empty state (`.synapse-sidebar-empty`):** Rendered as a centered italic serif line in faint text (`font-family: var(--synapse-font-serif); font-style: italic;`), without spinners or card boxes.

### Search tab

Both modes run a fresh `inlineChat()` per search, with no `resume` option. Basic mode uses
`featureAgents.search` then legacy `searchAgent`, default permission mode, no local plugin/skill
options, and 20 read-only turns. Advanced mode uses the toolbar model/agent/skills, the local
plugin, configured approval mode, and 40 read-only turns. Both pass
`autoApproveReadOnlyTools`, the vault handle, adaptive timeout, and the search abort controller.
Cancelling (or closing the view, via `disconnect()`) aborts the run, clears the loading
indicator, and discards whatever the aborted run returns later.
Advanced results are named and added to the session sidebar for later chat restoration; the
next search does not resume that conversation. The legacy `searchSession` and
`basicSearchSession` fields are not populated by either search path.

The vault search tab is restyled to align with the Editorial design language:
- **Search composer & state line:** The search interface mirrors the chat view's ruled composer layout:
  - Top state line (`.synapse-search-state-line`) houses the working directory button (`.synapse-cwd-btn`) and folder icon button (`.synapse-f-btn-scope`), displaying the scoped folder name in interactive accent or `DIR` in faint grey at vault root.
  - Textarea (`.synapse-search-input`) set in the bundled serif (`--synapse-font-serif`, 14px, line-height 1.5) with an italic placeholder (`color: var(--text-faint); font-style: italic;`), transparent background, and no boxed card borders.
  - Unified single-row toolbar (`.synapse-search-toolbar`, `.synapse-config-toolbar`) below the input, separated by a hairline divider (`border-top: 1px solid var(--synapse-rule);`).
- **Compact accent search button:** 24px square accent block (`.synapse-search-btn`) with 2px border radius and 13px search icon matching the composer's send button, aligned on the far right of the unified toolbar row. Turns to error background with a stop icon when a search is running to allow cancellation.
- **Unified toolbar controls & mode switching:**
  - Mode toggle: text button (`.synapse-search-mode-btn`) displaying `BASIC` (faint grey, default) or `ADVANCED` (accent orange, active). Clicking toggles between fast exploration and advanced agent-driven search.
  - Advanced controls group (`.synapse-search-advanced-group`): visible only in advanced mode, housing Agent dropdown (`.synapse-agent-select`), Model dropdown (`.synapse-model-select`), and Tools approval button (`.synapse-tools-btn`, showing `ALLOW` or `ASK`), separated by `/` dividers (`.synapse-toolbar-sep`). Boxed selects, rectangular borders, and bot/cpu/plug icons are eliminated.
  - Normalized control colors: active selections render in `var(--interactive-accent)`, default/unselected states render in `var(--text-faint)`.
- **Ruled search results:** Result rows (`.synapse-search-result`) render as ruled rows with hairline dividers (`border-bottom: 1px solid var(--synapse-rule-soft);`). Note titles are set in interface sans with accent hover underline, parent folder paths are right-aligned in faint tabular text, and matched excerpts or reasons are set in the bundled serif (`--synapse-font-serif`, 14.5px, line-height 1.55).
- **Accent match highlighting:** Search query terms inside excerpts are highlighted using `.synapse-search-highlight` with the interactive accent text color and a subtle bottom accent border over a transparent background, completely eliminating yellow highlight fills.
- **Sliding hairline loading state:** While searching, `.synapse-search-loading` displays "Searching vault…" in serif italic alongside an animated sliding hairline bar (`.synapse-search-loading-bar` with `@keyframes synapse-slide`), completely eliminating spinners from the search experience. Empty search results render as a serif italic line ("No results found").

### Config toolbar, gauge & task panel

The config toolbar, context-window gauge, and live task/plan panel adopt the Editorial design language:
- **Config toolbar controls:** Agent, model, reasoning effort, tools approval, and debug toggle render as uppercase letterspaced text controls (10px, font-weight 500, letter-spacing 0.13em) separated by thin `/` dividers (`.synapse-toolbar-sep`). Bordered rectangular dropdowns, card containers, and pill badges are eliminated. The reasoning button displays only the selected effort level (e.g. `MEDIUM`), falling back to `REASONING` only when no level is selected. The tools button displays only the selected approval mode directly (`ASK` or `ALLOW`).
- **Normalized control color states:** All toolbar and state line controls follow a uniform color state rule: controls with an active or non-default selection render in the interactive accent color (`var(--interactive-accent)` via `.is-active`), while controls at their default or unselected state render in faint grey (`var(--text-faint)`). Specifically:
  - Agent dropdown (`.synapse-agent-select`): accent orange when a specific agent is selected (`selectedAgent !== ''`), faint grey when on default "Auto" (`''`).
  - Model dropdown (`.synapse-model-select`): accent orange when a specific model is selected (`selectedModel !== ''`), faint grey when on "Default model".
  - Reasoning button (`.synapse-reasoning-btn`): accent orange when an effort level is selected (`level !== ''`), faint grey when no reasoning effort is selected (`REASONING`).
  - Tools button (`.synapse-tools-btn`): faint grey on default `ASK` (`is-active = false`), accent orange on non-default `ALLOW` (`is-active = true`).
  - Working directory button (`.synapse-cwd-btn`): faint grey when at vault root (`Dir`), accent orange when scoped to a specific directory (displays just the folder name without `DIR:` prefix).
  - Scope button (`.synapse-f-btn-scope`): faint grey when no scope is set, accent orange when vault scope paths are active.
  - Attach button (`.synapse-f-btn-attach`): faint grey when no attachments exist, accent orange when attachments are present.
  - Debug toggle (`.synapse-debug-toggle`): accent orange when enabled, faint grey when disabled.
- **Top state line & split toolbar layout:** The top state line (`.synapse-state-line`) houses context-and-scope controls positioned directly before the active note: the working directory button (`.synapse-cwd-btn`), scope icon button (`.synapse-f-btn-scope`, folder icon), and attach icon button (`.synapse-f-btn-attach`, paperclip icon), followed by the active note name (`.synapse-state-note`). Scope and Attach buttons are icon-only without text labels. The bottom toolbar is split in two rows: the upper config toolbar (`.synapse-config-toolbar`) houses session configuration controls (Agent, Model, Reasoning Effort, Tools Approval) on the left and the compact 24px Send button on the right; the lower toolbar (`.synapse-config-toolbar-lower`) houses only the context-window gauge on the left and Debug toggle on the right, eliminating horizontal crowding in narrow panels while maintaining a clean editorial layout.
- **Toolbar & State line relationship:** The state line focuses strictly on active note and scope/file context, while the config toolbar below houses the interactive session controls, eliminating duplicated agent/model readouts across the two surfaces.
- **Context-window gauge hairline meter:** The context-window gauge (`.synapse-context-gauge`, `.synapse-context-indicator`) renders as a hairline meter: a 2px track (`.synapse-gauge-track`) filling with the interactive accent (`.synapse-gauge-fill`), paired with a tabular mono numeric readout (`.synapse-gauge-value`). Rounded pills, card borders, and gradient fills are eliminated.
- **Semantic warning and critical gauge states:** Warning (≥75%) and critical (≥90%) states are conveyed using Obsidian's semantic theme color variables (`--text-warning`, `--text-error`) and increased font weight (600 for warning, 700 for critical), introducing no raw hex colors or foreign hues.
- **Ruled definition list task panel:** The task/plan panel (`.synapse-task-panel`) reuses the ruled definition list primitive (`.synapse-findings`), rendering uppercase status (`TODO`, `ACTIVE`, `DONE`) in the left column (`.synapse-finding-key`, 10.5px, letter-spacing 0.09em) and task prose in the right column (`.synapse-finding-val`). Separators are hairlines (`--synapse-rule-soft`), with transparent backgrounds and no boxed card styling.
- **Typographical task states:** Task states are distinguished typographically rather than with colored chips or Lucide icons:
  - Active tasks (`.is-in_progress`) use interactive accent status, font-weight 600, and a 5px circular accent mark (`.synapse-task-active-dot`).
  - Pending tasks (`.is-pending`) use faint status and muted prose.
  - Completed tasks (`.is-completed`) use faint status, faint prose, and line-through text decoration.
- **Collapsible behavior & live updates:** The task panel uses native `<details>` and `<summary>` elements (`.synapse-task-panel-header`), providing collapse/expand while preserving the user's toggle state across live `TodoWrite` rebuilds and maintaining live tabular elapsed time tracking.
- **Theme compliance:** All status indicators, rules, and backgrounds strictly consume Obsidian CSS variables with zero raw hex values across light and dark modes.

### Modals

All plugin modals adopt the Editorial design language so dialogs read as pages from the same document rather than stock Obsidian chrome dropped on top:
- **Masthead title treatment:** Modal titles (`.synapse-modal-title`, `.modal-title`, `h3` inside `.synapse-*-modal`) are set in the bundled serif (`--synapse-font-serif`), 20px, font-weight 400, letter-spacing -0.01em, closed by a heavy rule (`border-bottom: 2px solid var(--synapse-rule-heavy)`).
- **Serif body prose & uppercase form labels:** Modal prose (prompts, questions, descriptions) is set in the bundled serif (`--synapse-font-serif`, 14.5-15px, line-height 1.55). Form labels (`.synapse-modal-label`, `.synapse-elicitation-label`, `.synapse-askq-chip`) follow the uppercase letterspaced label primitive (10.5px, font-weight 500, letter-spacing 0.12em, interface sans).
- **Button system:**
  - Primary action: uppercase letterspaced text (11px, font-weight 600, letter-spacing 0.08em), styled as a small accent block (`background: var(--interactive-accent); color: var(--text-on-accent); border-radius: var(--radius-s)`).
  - Secondary actions: unboxed text buttons (`background: transparent; border: none; border-bottom: 1px solid transparent; color: var(--text-muted)`), with an accent underline on hover (`border-bottom-color: var(--interactive-accent); color: var(--text-normal)`). Filled secondary buttons are eliminated.
- **Tool approval modal (`ToolApprovalModal`):** The tool name renders in caps monospace (`.synapse-approval-tool-name`, 11px, font-weight 600, uppercase). Arguments and scope rules adopt the `.synapse-ledger` / margin-rail treatment (`border-left: 1px solid var(--synapse-rule); background: transparent; padding-left: 13px; font-family: var(--font-monospace)`), consistent with the transcript's tool rail.
- **Ask-user-question modal (`AskUserQuestionModal`):** Option cards (`.synapse-askq-option`) render as ruled rows with hairline soft dividers (`border-bottom: 1px solid var(--synapse-rule-soft)`), eliminating card boxes. Selected options (`.is-selected`) are marked by an interactive accent left rule (`border-left: 2px solid var(--interactive-accent)`) and accent label without filled backgrounds. The "Other" text input is a ruled underline input. Keyboard arrow navigation and "Other" ordering (placed last) are strictly preserved.
- **Ruled underline form inputs:** Form text fields and textareas across all modals (`.synapse-userinput-textarea`, `.synapse-elicitation-input`, `.synapse-scope-search`, `.synapse-rename-input`, `.synapse-askq-other-input`) adopt ruled bottom borders (`border: none; border-bottom: 1px solid var(--synapse-rule); background: transparent; border-radius: 0;`). High-contrast focus is maintained via `border-bottom: 2px solid var(--interactive-accent)`.
- **Vault scope & Folder tree modals (`VaultScopeModal`, `FolderTreeModal`):** Tree containers render within a ruled frame (`border-top: 1px solid var(--synapse-rule-soft); border-bottom: 1px solid var(--synapse-rule-soft)`). Items render as ruled rows; selection is marked by an accent left border (`border-left: 2px solid var(--interactive-accent)`) and accent text, completely eliminating filled hover/active boxes.
- **Behavioral preservation & theme compliance:** Every modal's approval decisions, always-allow persistence, form validation, keyboard navigation, and escape-to-dismiss behavior are preserved exactly. All colors strictly consume Obsidian theme variables with zero raw hex codes across light and dark modes.
