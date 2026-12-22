# Configuration

Open **Settings → Claude Synapse**. The settings screen has five pages; select one to open it.

## Claude

Choose how Claude Synapse authenticates with Claude:

- **Claude subscription (OAuth)** — use the Claude CLI login; run `claude login` in a terminal if needed.
- **Anthropic API key** — enter an API key, which Claude Synapse stores in vault-specific local storage rather than the plugin data file.
- **Claude CLI location** — optionally set a path to the CLI; leave it blank for automatic discovery. The page shows the resolved CLI and version.

### Local agent endpoint

Set an **Endpoint URL** and optional **Endpoint API key** to use Ollama v0.14.0+ or another endpoint that speaks the Anthropic Messages API. The **Test** button verifies the endpoint, and its model catalogue is added to the chat model picker. A configured endpoint receives the entire agent loop, including tool calls, so use only an endpoint you trust with your vault context.

**Load MCP servers for local models** (off by default) controls whether MCP servers from your user settings, project `.mcp.json` and plugins are loaded for local-model queries. They are skipped by default because their tool schemas can overflow a local model's context window.

OpenAI-compatible-only endpoints (such as vLLM) are not supported directly, but work behind a gateway like LiteLLM. See [Local models with Ollama](Local-Models-Ollama.md) for setup and context-window guidance, and [Local models with vLLM + LiteLLM](Local-Models-vLLM-LiteLLM.md) for the tested gateway setup.

## Feature Map & Agents

Choose the default agent for the chat panel, inline editor operations, semantic search, Telegram, and image reading. The list shows the agents in `_synapse/agents/`, such as the starter kit's **Writer**. **Auto** (the default) uses Claude's default agent. Agent model bindings can also be edited here. See [Customization](Customization.md) for the file formats.

## Capabilities

**Initialize** installs the [starter kit](Starter-Kit.md) into `_synapse/`: the Writer agent and the `synapse-config`, `obsidian`, `think`, and `writing-style` skills. It only adds missing files and never overwrites your changes. **Companion theme** links to the matching [Claude Synapse theme](https://github.com/NunoMotaRicardo/obsidian-claude-synapse-theme); install it from **Settings → Appearance → Themes**. This page also controls:

- automatic working-directory updates as you switch notes;
- automatically attaching images embedded in the active note and the image limit;
- request timeout; and
- optional chat-run turn, token, and dollar guardrails. Each one stops a run that reaches it, including a conversation running in the background. A run can go slightly over the dollar budget before it stops.
- **Background run notices** (on by default): a notice when a conversation you are not looking at finishes or fails.

**Spend** shows what runs cost today and over the last 7 days. The figures are the CLI's estimates, and runs on a local endpoint have no cost. They come from `run-ledger.jsonl` in the plugin's folder (`plugins/claude-synapse/` under the vault's config folder), which holds one line per finished run: time, where it ran, model, session id, cost, token and turn counts, and how it ended. It holds no prompts, replies, note names or paths, is kept for 90 days and is never sent anywhere. If you sync plugin folders, the file is synced too. There is no spending cap.

## Tools

**Tools approval** defaults to **Ask**, which asks before a tool runs. **Allow** automatically approves tool calls for chat, editor actions, and search. Telegram sessions always run unattended, so restrict bot access carefully.

## Bots

Configure and connect a Telegram bot with its identifier, token, allowed user IDs, default agent, and optional spend cap per message. The token is stored securely. Only add trusted users: an allowed Telegram user can invoke unattended agent tool calls against the vault. Setup steps: [Telegram bot](Telegram-Bot.md).

## Suggested reading

- [Starter kit](Starter-Kit.md) — the bundled agent and skills
- [Customization](Customization.md) — agents, skills, MCP servers, and vault settings
- [Local models with Ollama](Local-Models-Ollama.md) — compatible endpoint setup
- [Local models with vLLM + LiteLLM](Local-Models-vLLM-LiteLLM.md) — gateway setup, MCP trimming for local models
- [Claude Code settings](https://code.claude.com/docs/en/settings) — settings supported by the Claude CLI
