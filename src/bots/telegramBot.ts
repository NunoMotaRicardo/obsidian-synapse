/**
 * Telegram Bot service — handles long-polling, message routing,
 * topic-based session management, file attachments, and replying.
 */

import {normalizePath, Notice} from 'obsidian';
import type SynapsePlugin from '../main';
import type {SynapseView} from '../synapseView';
import {SYNAPSE_VIEW_TYPE} from '../synapseView';
import type {SessionConfig} from '../agentService';
// Session import removed — bot uses inlineChat directly
import type {AgentConfig, SkillInfo} from '../types';
import {SYNAPSE_FOLDER, getVaultBasePath, getSynapsePluginConfig} from '../vaultPaths';
import {ensureFolder, scanAgents, scanSkills} from '../configWriter';
import {formatSpend} from '../runLedger';
import {buildCurrentAgentLine, buildResilienceHint, buildSelfImproveHint, getAdaptiveTimeout} from '../view/sessionConfig';
import {resolveModelForAgent} from '../view/sessionConfig';
import type {TelegramMessage} from './telegramApi';
import {TelegramApi, TelegramApiError, type TelegramApiLike} from './telegramApi';
import type {BotConnectionStatus} from './types';
import {RunSlots} from './runSlots';
import {abortWithSetTimeoutShim} from '../sdkShims';

/** Key for a topic-based session: "chatId" or "chatId:threadId". */
function sessionKey(chatId: number, threadId?: number): string {
	return threadId != null ? `${chatId}:${threadId}` : `${chatId}`;
}

/** Maximum response length per Telegram message (4096 chars). */
const TG_MAX_LENGTH = 4096;

/** Typing indicator interval (5s, Telegram recommends refreshing). */
const TYPING_INTERVAL = 5000;

/** Rate-limited sends are retried this often, and never wait longer than this. */
const MAX_SEND_RETRIES = 3;
const MAX_RETRY_AFTER_SECONDS = 60;

/** Telegram's error when the message being replied to has been deleted. */
const REPLY_TARGET_GONE = /repl(y|ied).*not found/i;

/** Runs in progress across all chats; each one is a CLI subprocess on the user's machine. */
const MAX_CONCURRENT_RUNS = 2;

interface ActiveBotSession {
	sessionId: string;
	lastActivity: number;
	/** Serializes message processing — each message waits for the previous one. */
	queue: Promise<void>;
	abortController?: AbortController | null;
	/**
	 * Aborted when the session is reset or the bot disconnects. Each queued task holds
	 * this signal and drops its work once it fires.
	 */
	cancel: AbortController;
	/** True while this chat's run is in progress. */
	running: boolean;
	/** Messages accepted but not yet running. */
	queued: number;
}

/** Wait that ends early (clearing its timer) when `signal` aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise(resolve => {
		if (signal.aborted) {
			resolve();
			return;
		}
		const done = () => {
			window.clearTimeout(timer);
			signal.removeEventListener('abort', done);
			resolve();
		};
		const timer = window.setTimeout(done, ms);
		signal.addEventListener('abort', done);
	});
}

/**
 * Manages a Telegram bot connection including polling, session routing,
 * and message processing.
 */
export class TelegramBotService {
	// The seam the apiFactory fills (issue #233) — typed as the interface so tests
	// can inject a fake; only sendReply()/downloadAttachments()/pollLoop() touch it.
	private api: TelegramApiLike | null = null;
	/**
	 * One per connect() attempt, aborted by disconnect(). Asynchronous work compares
	 * against it so nothing from a superseded connection carries on.
	 */
	private connection: AbortController | null = null;
	private offset = 0;
	status: BotConnectionStatus = 'disconnected';
	botUsername = '';

	/** Active Synapse sessions keyed by chat:thread. */
	private sessions = new Map<string, ActiveBotSession>();

	/** Outlives connections: a run being torn down still occupies its slot. */
	private readonly runSlots = new RunSlots(MAX_CONCURRENT_RUNS);

	/** Cached agent/skill configs (reloaded on connect). */
	private agents: AgentConfig[] = [];
	private skills: SkillInfo[] = [];

	/** Status change callbacks. */
	private statusListeners: Array<(status: BotConnectionStatus) => void> = [];

	/**
	 * `apiFactory` builds the Telegram adapter from the bot token — dependency injection
	 * for testability (issue #233), not a rewrite: the default keeps constructing the real
	 * `TelegramApi`, so the production call site (`main.ts`'s `connectTelegram()`) is
	 * unchanged. Tests pass a fake implementing `TelegramApiLike`.
	 */
	constructor(
		private plugin: SynapsePlugin,
		private apiFactory: (token: string) => TelegramApiLike = (token) => new TelegramApi(token),
	) {}

	onStatusChange(cb: (status: BotConnectionStatus) => void): () => void {
		this.statusListeners.push(cb);
		return () => {
			this.statusListeners = this.statusListeners.filter(l => l !== cb);
		};
	}

	private setStatus(status: BotConnectionStatus): void {
		this.status = status;
		for (const cb of this.statusListeners) cb(status);
	}

	/** Connect to Telegram and start polling. */
	async connect(botToken: string): Promise<void> {
		if (this.connection) {
			this.disconnect();
		}
		const connection = new AbortController();
		this.connection = connection;
		const {signal} = connection;
		this.setStatus('connecting');

		// Require at least one allowed user before connecting
		const allowedRaw = this.plugin.settings.telegramAllowedUsers.trim();
		if (!allowedRaw) {
			this.connection = null;
			this.setStatus('disconnected');
			throw new Error('Please add at least one allowed user ID before connecting.');
		}

		const api = this.apiFactory(botToken);
		this.api = api;

		try {
			const me = await api.getMe();
			if (signal.aborted) return;
			this.botUsername = me.username ?? me.first_name;
			new Notice(`Telegram bot @${this.botUsername} connected.`);
		} catch (e) {
			if (signal.aborted) return;
			this.connection = null;
			this.api = null;
			this.setStatus('error');
			const msg = e instanceof TelegramApiError ? e.description : String(e);
			throw new Error(msg, { cause: e });
		}

		// Load agent/skill/tool configs for session creation
		await this.reloadConfigs();
		if (signal.aborted) return;

		this.setStatus('connected');
		void this.pollLoop(api, signal);
	}

	/** Stop polling and disconnect. */
	disconnect(): void {
		this.connection?.abort();
		this.connection = null;

		// Clear all sessions (abort any in-flight requests)
		for (const sess of this.sessions.values()) {
			this.cancelSession(sess);
		}
		this.sessions.clear();

		this.api = null;
		this.botUsername = '';
		this.setStatus('disconnected');
	}

	isConnected(): boolean {
		return this.status === 'connected' && this.connection !== null;
	}

	/** Drop a session's queued work and abort its running query. */
	private cancelSession(entry: ActiveBotSession): void {
		entry.cancel.abort();
		entry.running = false;
		entry.queued = 0;
		if (entry.abortController) {
			try { abortWithSetTimeoutShim(entry.abortController); } catch { /* ignore */ }
			entry.abortController = null;
		}
	}

	// ── Polling ──────────────────────────────────────────────────

	private async pollLoop(api: TelegramApiLike, signal: AbortSignal): Promise<void> {
		while (!signal.aborted) {
			try {
				const updates = await api.getUpdates(this.offset, 30);
				// The request itself can't be cancelled; leaving the offset alone means
				// the next connection receives these updates again.
				if (signal.aborted) break;
				for (const update of updates) {
					this.offset = update.update_id + 1;
					// Edits are ignored: fixing a typo must not run a request again.
					if (update.message) {
						void this.handleMessage(update.message)
							.catch((e) => console.error('Synapse Telegram: failed to handle message', e));
					}
				}
			} catch (e) {
				if (signal.aborted) break;
				console.error('Synapse Telegram: poll error', e);
				// Back off on error
				await sleep(5000, signal);
			}
		}
	}

	// ── Message handling ─────────────────────────────────────────

	private async handleMessage(msg: TelegramMessage): Promise<void> {
		const text = msg.text ?? msg.caption ?? '';
		const chatId = msg.chat.id;
		const threadId = msg.message_thread_id;

		// Check allowed users list — at least one user must be configured
		const allowedRaw = this.plugin.settings.telegramAllowedUsers.trim();
		const allowedIds = new Set(allowedRaw.split(',').map(s => s.trim()).filter(Boolean));
		const senderId = msg.from?.id?.toString();
		if (!senderId || !allowedIds.has(senderId)) {
			return; // silently ignore unauthorized users
		}

		// Ignore messages with no usable content
		if (!text && !msg.photo && !msg.document && !msg.audio && !msg.voice && !msg.video) {
			return;
		}

		// Handle /start command
		if (text === '/start') {
			await this.sendReply(chatId, threadId, `Hello! I'm your Claude Synapse assistant. Send me a message and I'll help you.`);
			return;
		}

		// Handle /help command
		if (text === '/help') {
			await this.sendReply(chatId, threadId,
				`I'm your Obsidian Synapse bot. Here's what you can do:\n` +
				`• Send me any text message to chat\n` +
				`• Attach photos, documents, or audio\n` +
				`• Use forum topics for parallel conversations\n` +
				`• /start — Show the greeting\n` +
				`• /new — Start a fresh session\n` +
				`• /stop — Stop the current run and drop queued messages\n` +
				`• /status — Show whether a run is active, the queue, the model and the agent\n` +
				`• /cost — Show spend today and over the last 7 days\n` +
				`• /help — Show this help`
			);
			return;
		}

		// Handle /new command — reset the session for this chat/topic
		if (text === '/new') {
			const key = sessionKey(chatId, threadId);
			const existing = this.sessions.get(key);
			if (existing) {
				this.cancelSession(existing);
			}
			this.sessions.delete(key);
			await this.sendReply(chatId, threadId, 'Session reset. Send a new message to start fresh.');
			return;
		}

		// Handle /stop — like /new, but the conversation is kept
		if (text === '/stop') {
			const existing = this.sessions.get(sessionKey(chatId, threadId));
			const busy = !!existing && (existing.running || existing.queued > 0);
			if (existing && busy) {
				this.cancelSession(existing);
				existing.cancel = new AbortController();
			}
			await this.sendReply(chatId, threadId, busy ? 'Stopped.' : 'Nothing to stop.');
			return;
		}

		if (text === '/status') {
			const existing = this.sessions.get(sessionKey(chatId, threadId));
			await this.sendReply(chatId, threadId, [
				`Run: ${existing?.running ? 'active' : 'idle'}`,
				`Queued messages: ${existing?.queued ?? 0}`,
				`Model: ${this.buildBotSessionConfig().model ?? 'default'}`,
				`Agent: ${this.getDefaultAgentName() ?? 'Auto'}`,
			].join('\n'));
			return;
		}

		if (text === '/cost') {
			const summary = await this.plugin.runLedger?.summary();
			await this.sendReply(chatId, threadId, summary ? formatSpend(summary).join('\n') : 'Spend is not available.');
			return;
		}

		// Get or create session tracking entry (needed for queuing)
		const key = sessionKey(chatId, threadId);
		let entry = this.sessions.get(key);
		if (!entry) {
			entry = {
				sessionId: '', // will be set on first processMessage
				lastActivity: Date.now(),
				queue: Promise.resolve(),
				cancel: new AbortController(),
				running: false,
				queued: 0,
			};
			this.sessions.set(key, entry);
		}

		// Queue this message so we serialize per chat/topic.
		const currentEntry = entry;
		const cancelled = entry.cancel.signal;
		entry.queued++;
		entry.queue = entry.queue
			.then(() => this.processMessage(currentEntry, cancelled, msg))
			.catch((e) => console.error('Synapse Telegram: failed to handle message', e));
	}

	/** Process a single message within a serialized queue. */
	private async processMessage(entry: ActiveBotSession, cancelled: AbortSignal, msg: TelegramMessage): Promise<void> {
		const release = await this.runSlots.acquire(cancelled);
		if (!release) return;
		// /stop or /new can land between the grant and this continuation.
		if (cancelled.aborted) {
			release();
			return;
		}
		entry.queued--;
		entry.running = true;

		const text = msg.text ?? msg.caption ?? '';
		const chatId = msg.chat.id;
		const threadId = msg.message_thread_id;

		// Send typing indicator
		const stopTyping = this.sendTypingLoop(chatId, threadId, cancelled);

		const maxBudgetUsd = this.plugin.settings.telegramMaxBudgetUsd;
		// Set when a limit ends the run, to explain it instead of showing a bare error.
		let limitNotice: string | undefined;

		try {
			entry.lastActivity = Date.now();
			entry.abortController = new AbortController();

			// Download attachments if any, and inline their absolute paths into the prompt.
			// query()'s Options has no top-level `attachments` field — the Agent SDK only
			// accepts `prompt: string | AsyncIterable<SDKUserMessage>` — so a real path the
			// model can Read itself is the only way the content actually reaches it (same
			// mechanism as the chat view's buildPrompt()).
			const {saved, failed} = await this.downloadAttachments(msg, cancelled);
			if (cancelled.aborted) return;
			let promptText = text || '(attachment)';
			for (const att of saved) {
				promptText += `\n\n---\nAttached file: ${att.name}\nPath: ${att.path}`;
			}
			if (failed.length > 0) {
				for (const att of failed) {
					promptText += `\n\n---\nAttached file: ${att.name}\nThis file could not be downloaded, so its content is not available.`;
				}
				const list = failed.map(att => `${att.name} (${att.reason})`).join(', ');
				await this.sendReply(chatId, threadId, `Couldn't download: ${list}`, msg.message_id, cancelled);
				if (cancelled.aborted) return;
			}

			// Per-turn volatile context (issue #201) — Working directory and the current agent
			// stay out of `systemPrompt.append` (built in `buildBotSessionConfig()`) and are
			// delivered here instead, matching the chat view's split.
			const normalizedBasePath = this.getVaultBasePath().replace(/\\/g, '/');
			const defaultAgentName = this.getDefaultAgentName();
			promptText += `\n\nWorking directory: ${normalizedBasePath}` + buildCurrentAgentLine(defaultAgentName || 'Auto');

			const sendOpts = {
				prompt: promptText,
			};

			// Create a fresh session for each message. If we have a previous sessionId,
			// resume it to maintain conversation history. This avoids all shared-state
			// issues with the chat view's resumeSession taking over event listeners.
			const config = this.buildBotSessionConfig();
			const timeoutMs = getAdaptiveTimeout(this.plugin.app, undefined, this.plugin.settings.providerRequestTimeout);

			// Use inlineChat which handles session resume internally
			const {content, sessionId} = await this.plugin.agentService!.inlineChat({
				prompt: sendOpts.prompt,
				app: this.plugin.app,
				// Bot sessions run bypassPermissions unconditionally (see the comment in
				// buildBotSessionConfig() below for why this must not track settings.toolApproval).
				profile: 'unattendedBypass',
				...(entry.sessionId ? {resume: entry.sessionId} : {}),
				...config,
				timeoutMs,
				...(maxBudgetUsd > 0 ? {maxBudgetUsd} : {}),
				abortController: entry.abortController,
				surface: 'telegram',
				// A run stopped with /stop never returns its session id, so take it early.
				onEvent: (event) => {
					if (!cancelled.aborted && event.type === 'system' && event.subtype === 'init') {
						entry.sessionId = event.session_id;
					}
					// The SDK may throw right after such a result, so note it as it streams.
					if (event.type === 'result' && event.subtype === 'error_max_budget_usd') {
						limitNotice = `Stopped: this message reached its spend limit of $${maxBudgetUsd}. ` +
							'Send a follow-up to continue, or change the limit under Settings → Claude Synapse → Bots.';
					} else if (event.type === 'result' && event.subtype === 'error_max_turns') {
						limitNotice = 'Stopped: this message reached the turn limit. Send a follow-up to continue.';
					}
				},
			});
			release();
			if (cancelled.aborted) return;
			if (sessionId) {
				entry.sessionId = sessionId;
			}

			if (content) {
				await this.sendReply(chatId, threadId, content, msg.message_id, cancelled);
			}
			if (limitNotice) {
				await this.sendReply(chatId, threadId, limitNotice, undefined, cancelled);
			}

		} catch (e) {
			// Retrying the error reply must not keep other chats waiting.
			release();
			if (cancelled.aborted) return;
			console.error('Synapse Telegram: message handling error', e);
			// If session is broken, clear it so next message creates a fresh one
			if (String(e).includes('Session not found')) {
				entry.sessionId = '';
			}
			const errorText = e instanceof Error ? e.message : String(e);
			await this.sendReply(chatId, threadId, limitNotice ?? `Error: ${errorText}`, undefined, cancelled);
		} finally {
			release();
			entry.running = false;
			entry.abortController = null;
			stopTyping();
		}
	}

	// ── Session creation ─────────────────────────────────────────

	private getDefaultAgentName(): string | undefined {
		return this.plugin.settings.featureAgents?.telegram || this.plugin.settings.telegramDefaultAgent || undefined;
	}

	private buildBotSessionConfig(): SessionConfig {
		const basePath = this.getVaultBasePath();
		const defaultAgentName = this.getDefaultAgentName();

		// Resolve agent
		const agent = defaultAgentName
			? this.agents.find(a => a.name === defaultAgentName)
			: undefined;

		// Model
		const models = this.getAvailableModels();
		const model = resolveModelForAgent(agent, models, undefined);

		const reasoningEffort = this.plugin.settings.reasoningEffort;
		const normalizedBasePath = basePath.replace(/\\/g, '/');
		// Session-stable content only (issue #201) — Working directory and the current agent
		// are volatile in general (they can change between turns of a resumed conversation)
		// and are delivered per-turn in the prompt instead (see `processMessage()`), matching
		// the chat view's split even though this bot's own values happen to be constant across
		// a chat/topic today. Resilience guidance (constraint: bot runs unattended, bypassing
		// permissions, so it must never silently lose this) stays here, unconditionally stable.
		const systemContent = [
			'[Workspace Path Information]',
			`Vault root: ${normalizedBasePath}`,
		].join('\n') + buildResilienceHint() + buildSelfImproveHint();

		return {
			model,
			// Bot sessions run bypassPermissions unconditionally — deliberately NOT
			// driven by settings.toolApproval (issue #151). Threading toolApproval
			// through here would make remote-control-a-vault-from-your-phone (the bot's
			// entire purpose) silently stop writing the moment someone sets the global
			// setting to "ask" for an unrelated reason (e.g. wanting search/editor
			// actions to prompt), with no per-message equivalent of a trigger's
			// toolApproval: allow opt-in to recover with. The bot's real safety control is the numeric allowlist gating who can
			// reach it at all (connect()/handleMessage() below) — see SECURITY.md #1,
			// which this doesn't change. If unattended-vs-interactive nuance is wanted for
			// the bot too, that's a follow-up with its own design (e.g. a bot-specific
			// approval setting), not a silent side effect of this issue.
			// The bypass fields themselves are set by the unattendedBypass inlineChat()
			// profile at the call site above (issue #230).
			cwd: basePath,
			plugins: getSynapsePluginConfig(this.plugin.app),
			...(reasoningEffort !== '' ? {effort: reasoningEffort as import('../agentService').ReasoningEffort} : {}),
			...(defaultAgentName ? {agent: defaultAgentName} : {}),
			// Append to the Claude Code preset — a plain string would replace the
			// default system prompt and the bot stops using tools/reading files.
			systemPrompt: {type: 'preset' as const, preset: 'claude_code' as const, append: systemContent},
		};
	}

	// ── Replies ──────────────────────────────────────────────────

	/** Send `text`, split as needed. Stops as soon as `signal` (default: the connection) aborts. */
	private async sendReply(
		chatId: number,
		threadId: number | undefined,
		text: string,
		replyToMessageId?: number,
		signal: AbortSignal | undefined = this.connection?.signal,
	): Promise<void> {
		const api = this.api;
		if (!api || !signal) return;

		// Split long messages (Telegram max 4096 chars)
		const chunks = this.splitMessage(text);
		for (const chunk of chunks) {
			await this.sendChunk(api, {
				chat_id: chatId,
				text: chunk,
				...(threadId != null ? {message_thread_id: threadId} : {}),
				...(replyToMessageId != null ? {reply_to_message_id: replyToMessageId} : {}),
			}, signal);
			// Only reply-to the first chunk
			replyToMessageId = undefined;
		}
	}

	private async sendChunk(
		api: TelegramApiLike,
		params: Parameters<TelegramApiLike['sendMessage']>[0],
		signal: AbortSignal,
	): Promise<void> {
		let retries = 0;
		let reparsed = false;
		while (!signal.aborted) {
			try {
				await api.sendMessage(params);
				return;
			} catch (e) {
				if (!(e instanceof TelegramApiError)) throw e;
				const wait = e.retryAfter ?? 1;
				if (e.description.includes("can't parse") && !reparsed) {
					// If markdown parsing fails, retry as plain text
					reparsed = true;
				} else if (params.reply_to_message_id != null && REPLY_TARGET_GONE.test(e.description)) {
					delete params.reply_to_message_id;
				} else if (e.status === 429 && retries < MAX_SEND_RETRIES && wait <= MAX_RETRY_AFTER_SECONDS) {
					retries++;
					await sleep(wait * 1000, signal);
				} else {
					throw e;
				}
			}
		}
	}

	private splitMessage(text: string): string[] {
		if (text.length <= TG_MAX_LENGTH) return [text];

		const chunks: string[] = [];
		let remaining = text;
		while (remaining.length > 0) {
			if (remaining.length <= TG_MAX_LENGTH) {
				chunks.push(remaining);
				break;
			}
			// Try to split at a newline near the limit
			let splitAt = remaining.lastIndexOf('\n', TG_MAX_LENGTH);
			if (splitAt < TG_MAX_LENGTH / 2) {
				// No good newline, try space
				splitAt = remaining.lastIndexOf(' ', TG_MAX_LENGTH);
			}
			if (splitAt < TG_MAX_LENGTH / 2) {
				splitAt = TG_MAX_LENGTH;
			}
			chunks.push(remaining.slice(0, splitAt));
			remaining = remaining.slice(splitAt).trimStart();
		}
		return chunks;
	}

	/** Send typing indicator in a loop until stopped or `cancelled` aborts. */
	private sendTypingLoop(chatId: number, threadId: number | undefined, cancelled: AbortSignal): () => void {
		const stop = new AbortController();
		const onCancel = () => stop.abort();
		cancelled.addEventListener('abort', onCancel);
		const loop = async () => {
			while (!stop.signal.aborted && this.api) {
				try {
					await this.api.sendChatAction({
						chat_id: chatId,
						action: 'typing',
						...(threadId != null ? {message_thread_id: threadId} : {}),
					});
				} catch { /* ignore */ }
				await sleep(TYPING_INTERVAL, stop.signal);
			}
		};
		void loop();
		return () => {
			cancelled.removeEventListener('abort', onCancel);
			stop.abort();
		};
	}

	// ── Attachments ──────────────────────────────────────────────

	private async downloadAttachments(msg: TelegramMessage, cancelled: AbortSignal): Promise<{
		saved: Array<{name: string; path: string}>;
		failed: Array<{name: string; reason: string}>;
	}> {
		const saved: Array<{name: string; path: string}> = [];
		const failed: Array<{name: string; reason: string}> = [];
		const api = this.api;
		if (!api) return {saved, failed};
		const filesToDownload: Array<{fileId: string; name: string}> = [];

		// Photos — pick the largest resolution
		if (msg.photo && msg.photo.length > 0) {
			const largest = msg.photo[msg.photo.length - 1]!;
			filesToDownload.push({fileId: largest.file_id, name: `photo_${msg.message_id}.jpg`});
		}

		if (msg.document) {
			filesToDownload.push({fileId: msg.document.file_id, name: msg.document.file_name ?? `doc_${msg.message_id}`});
		}

		if (msg.audio) {
			filesToDownload.push({fileId: msg.audio.file_id, name: msg.audio.file_name ?? `audio_${msg.message_id}.mp3`});
		}

		if (msg.voice) {
			filesToDownload.push({fileId: msg.voice.file_id, name: `voice_${msg.message_id}.ogg`});
		}

		if (msg.video) {
			filesToDownload.push({fileId: msg.video.file_id, name: msg.video.file_name ?? `video_${msg.message_id}.mp4`});
		}

		for (const file of filesToDownload) {
			if (cancelled.aborted) break;
			try {
				const fileInfo = await api.getFile(file.fileId);
				if (cancelled.aborted) break;
				if (!fileInfo.file_path) throw new Error('Telegram returned no file path');

				const data = await api.downloadFile(fileInfo.file_path);
				if (cancelled.aborted) break;

				// Save to persistent vault-managed attachment storage; files are not cleaned up automatically.
				const attachmentDir = normalizePath(`${SYNAPSE_FOLDER}/bot-attachments`);
				await ensureFolder(this.plugin.app, attachmentDir);

				// Sanitize filename
				const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
				const filePath = normalizePath(`${attachmentDir}/${Date.now()}_${safeName}`);
				await this.plugin.app.vault.createBinary(filePath, data);

				const basePath = this.getVaultBasePath();
				saved.push({name: safeName, path: `${basePath}/${filePath}`});
			} catch (e) {
				console.error(`Synapse Telegram: failed to download file ${file.name}`, e);
				const reason = e instanceof TelegramApiError ? e.description : e instanceof Error ? e.message : String(e);
				failed.push({name: file.name, reason});
			}
		}

		return {saved, failed};
	}

	// ── Helpers ──────────────────────────────────────────────────

	private getSynapseView(): SynapseView | null {
		const leaves = this.plugin.app.workspace.getLeavesOfType(SYNAPSE_VIEW_TYPE);
		if (leaves.length > 0 && leaves[0]) {
			return leaves[0].view as SynapseView;
		}
		return null;
	}

	private getVaultBasePath(): string {
		return getVaultBasePath(this.plugin.app);
	}

	private getAvailableModels(): import('../agentService').ModelInfo[] {
		const view = this.getSynapseView();
		return view?.models ?? [];
	}

	async reloadConfigs(): Promise<void> {
		try {
			const app = this.plugin.app;
			const [agents, skills] = await Promise.all([
				scanAgents(app, normalizePath(`${SYNAPSE_FOLDER}/agents`)),
				scanSkills(app, normalizePath(`${SYNAPSE_FOLDER}/skills`)),
			]);
			this.agents = agents;
			this.skills = skills;
		} catch (e) {
			console.error('Synapse Telegram: failed to reload configs', e);
		}
	}
}
