# bots

## Telegram bot (`src/bots/`)

- `telegramApi.ts`: thin long-polling Bot API client (no webhooks), exposing `TelegramApiLike` —
  the structural seam interface `TelegramBotService` depends on (its constructor takes an adapter
  factory defaulting to the real `TelegramApi`; see Testing below). `telegramBot.ts`: bridge.
- A non-empty comma-separated user-ID allowlist is required before connecting. Sender IDs
  are matched as strings against the trimmed entries; unknown or absent senders are silently ignored.
- One session per chat/topic. Commands: `/start`, `/help`, `/new` (reset), `/stop`, `/status` and `/cost`. Reset, stop and disconnect hard-abort an in-flight SDK query through `abortWithSetTimeoutShim()` so Electron's numeric timer handles cannot trigger the SDK's `.unref()` teardown error.
  - `/stop` aborts the chat's run and drops its queued messages but keeps the session. The session id
    is also taken from the run's `init` message, so a first run stopped early can still be resumed.
  - `/cost` reports spend today and over the last 7 days, across all surfaces, from the run ledger
    (`agent-service.md`). There is no spending cap.
  - `/status` reports whether a run is active, how many messages are queued (including one waiting
    for a free run slot), and the model and agent.
- **Cancellation.** Each `connect()` attempt owns an `AbortController`; `disconnect()` aborts it, and a
  second `connect()` disconnects first, so the newest one wins. A superseded attempt returns without
  polling or changing status, and a long poll still in flight (`requestUrl` cannot cancel it) is
  discarded without advancing the offset. Each session holds its own `AbortController`, aborted by
  `/new`, `/stop` and `disconnect()`; queued tasks capture its signal and check it after every await.
  Backoff, typing and retry timers are cleared when their signal aborts.
- **Concurrency.** Messages are serialized per chat/topic, and at most two runs are in progress
  across all chats (`runSlots.ts`, FIFO). A stopped waiter leaves the line without taking a slot. The
  limit survives reconnects because a run being torn down still occupies its slot.
- Only `message` updates are requested and handled. Edited messages are ignored so that correcting
  old text cannot run it again.
- **Errors and retries.** `TelegramApi` calls `requestUrl` with `throw: false` and raises
  `TelegramApiError` (status, description, `retryAfter`) from Telegram's error body. The token is
  part of every request URL, so transport errors are replaced by copies with it redacted. A 429 is
  retried up to three times when `retry_after` is at most 60 s; a reply whose target message is gone
  is resent without the reply id. Failures that still escape are logged.
- **Limits.** `settings.telegramMaxBudgetUsd` (default 0, meaning none) is passed to `inlineChat()` as
  `maxBudgetUsd`. An `error_max_budget_usd` or `error_max_turns` result is noted from `onEvent` (the
  SDK may throw right after it) and answered with a plain explanation instead of the raw error.
- Attachments (photo/document/audio/video) are downloaded to `_synapse/bot-attachments/` through
  the Vault API (`ensureFolder()` and `createBinary()`), then their absolute paths are inlined into
  the outgoing prompt text. A failed download is reported in the chat by file name and noted in the
  prompt. The Agent SDK's `Options` has no top-level attachments field — a real
  path the model can `Read` itself is the only way the content reaches it, the same mechanism the
  chat view's `buildPrompt()` uses.
- Uses `featureAgents.telegram` before the legacy `telegramDefaultAgent`, resolves its model
  binding against available models, and passes non-empty global reasoning effort as `effort`; skills and MCP servers are discovered natively via the
  `_synapse/` plugin registration (passed in session `Options.plugins`).
- The `[Self-Improve]` detection block (its static body only — `buildSelfImproveHint()`) is
  appended to the bot's system prompt; `buildBotSessionConfig()` keeps only session-stable content
  there (vault root, `buildResilienceHint()`, the static self-improve body). The bot's default
  agent name and working directory are volatile per the same stable/volatile split `chat-view.md`
  describes, so `processMessage()` inlines them into each outgoing message text via
  `buildCurrentAgentLine()` instead — even though in practice neither actually changes between
  messages in the same chat/topic today, keeping this call site consistent with the chat and search
  paths costs nothing. The bot's system prompt is delivered as
  `{type: 'preset', preset: 'claude_code', append: ...}` — appended to Claude Code's default
  prompt so unattended tool use (with `bypassPermissions`) keeps working.
- Runs only while Obsidian is open and connected.
- **Tool approval policy — deliberately not `settings.toolApproval`.** Every bot session runs
  `permissionMode: 'bypassPermissions'` + `allowDangerouslySkipPermissions: true`
  unconditionally, passed as the `profile: 'unattendedBypass'` inlineChat() profile at the call
  site (issue #230 — `INLINE_CHAT_PROFILES` in `agentService.ts`; `buildBotSessionConfig()` no
  longer carries the permission fields itself). This deliberately overrides the global tool
  approval setting rather than following it: the bot's whole purpose is unattended remote control
  of the vault from a phone, and it has no per-run override to opt back into `'allow'` if the
  global setting is `'ask'` — so making the bot follow `'ask'` would silently stop it from
  writing the moment someone flips the global setting for an unrelated reason (e.g. wanting
  search/editor actions to prompt), with no way to recover write access for just the bot. The
  bot calls `AgentService.inlineChat()` directly with the `unattendedBypass` profile — there is
  no policy machinery to opt out of. The bot's actual safety
  control is the numeric allowlist gating who can reach it at all (`connect()`/`handleMessage()`)
  — see [SECURITY.md](../SECURITY.md) #1.
- **Dangerous-`rm` check under `bypassPermissions` (issue #269 AC-2, verified against CLI
  2.1.281).** CLI 2.1.281 added a static-analysis safety check that flags an `rm` whose target
  can't be resolved before the command runs (e.g. a `$(...)` command substitution) and denies it
  outright as `decision_reason_type: "safetyCheck"` — this fires even under
  `bypassPermissions`/`allowDangerouslySkipPermissions: true`, and does **not** go through
  `canUseTool` (the bot has none wired), since the SDK only passes
  `--permission-prompt-tool stdio` when `canUseTool` is set at all. Verified directly against the
  real CLI in an isolated empty temp directory (never the repo or vault):
  `claude -p "Run exactly this Bash command and nothing else: rm -rf \"$(echo
  /nonexistent-synapse-rm-probe-269)\"" --permission-mode bypassPermissions --output-format
  stream-json --verbose --max-turns 2 --model claude-haiku-4-5-20251001` — the target path doesn't
  exist, so the command is harmless even if it had run. Result: the `Bash` tool call was **denied
  immediately** (`system`/`permission_denied` message, reason "Dangerous rm operation on
  statically-unresolvable target: command substitution output"), with **no ~2-minute stall** —
  the whole two-turn run (including the model's own follow-up turn after the denial) completed in
  14 seconds. This CLI version/config does not reproduce the "asks and waits up to 2 minutes,
  then denies" behavior the issue was concerned about, so no `canUseTool`/env-var fix
  (`CLAUDE_CODE_DISABLE_DANGEROUS_RM_TIMEOUT`) was added to the bot — there is nothing here for
  either to fix. If a future CLI version reintroduces a real stall, re-run this same probe first
  to confirm before adding a workaround.

## Testing

`test/telegramBot.test.ts` exercises the bot behind a fake adapter injected at the
`TelegramApiLike` seam (`src/bots/telegramApi.ts` defines the interface next to the concrete
`TelegramApi`; `TelegramBotService`'s constructor takes an adapter factory defaulting to the real
`TelegramApi`, so the production call site — `main.ts`'s `connectTelegram()` — is unchanged).
No test talks to the network: `connect()`/`getMe`/long-polling/replies/typing/attachments all
resolve against the recorded fake, `inlineChat` is a mock on the plugin object (no live CLI), and
the one bonus test exercising the default factory runs the real `TelegramApi` against the mocked
`requestUrl` transport. The suite covers routing (allowlist enforcement, commands, no-content and edited-message
drops), disconnect/reset/connect races, per-chat/topic queue serialization, the global run cap,
reply retries and token redaction, run limits, reply splitting at the 4096 limit
plus the "can't parse" retry-as-plain-text path, typing-loop shutdown, attachment download
(largest-photo selection, filename sanitization, Vault API binary creation), session resume identity, and
poll-loop backoff. Time-dependent paths (typing interval, poll backoff) run under fake timers.

