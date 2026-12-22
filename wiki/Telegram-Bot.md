# Telegram bot

Connect a Telegram bot and chat with your Claude Synapse agents from anywhere. Messages you send the bot
are handled by Claude Synapse on your computer, with your agents, models, skills, and MCP tools, and the
reply comes back to the chat. Obsidian must be running for the bot to answer.

## 1. Create a bot

1. In Telegram, message [@BotFather](https://t.me/BotFather).
2. Send `/newbot` and follow the prompts.
3. Copy the **bot token**.

## 2. Connect it in Claude Synapse

Open **Settings → Claude Synapse → Bots**:

| Setting | Description |
|---|---|
| **Bot identifier** | Your bot's username, for your reference |
| **Bot token** | The token from BotFather, stored securely outside the plugin's data file |
| **Allowed users** | Comma-separated Telegram user IDs that may use the bot (required) |
| **Default agent** | The agent that answers incoming messages |
| **Spend cap per message** | Maximum estimated cost in USD for answering one message; 0 (the default) means no limit |

Click **Connect**. The bot silently ignores anyone who isn't in **Allowed users**.

## 3. Chat with it

| Command | What it does |
|---|---|
| `/new` | Start a fresh session |
| `/stop` | Stop the current run and drop waiting messages; the conversation is kept |
| `/status` | Show whether a run is active, how many messages are waiting, and the model and agent |
| `/cost` | Show what runs cost today and over the last 7 days, across chat, editor, search and the bot |
| `/help` | Show help |

- Messages in one chat or topic are answered one at a time. At most two chats are worked on at once;
  others wait their turn.
- Editing a message you already sent does nothing. Send a new message instead.
- Telegram bots can only download files up to 20 MB. If a file can't be downloaded, the bot says which.
- If a reply stops because it reached the spend cap or the turn limit, send a follow-up to continue.
- **Disconnect** stops current work and discards waiting messages.

> [!WARNING]
> Telegram sessions run **unattended**: nobody is at the keyboard to approve a tool call. Only add
> user IDs you trust completely, and consider a bot agent whose `tools` list is restricted. Telegram
> photos and files are downloaded into `_synapse/bot-attachments` inside the vault. They may sync
> with the vault and are **not automatically deleted**; remove them manually when no longer needed.
> See [Customization](Customization.md#2-agents-_synapseagentsmd).

## Suggested reading

- [Configuration](Configuration.md): all settings tabs
- [Starter kit](Starter-Kit.md): the **Writer** agent works well as a bot agent for drafting on the go
