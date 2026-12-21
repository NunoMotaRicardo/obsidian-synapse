import {describe, it, expect, vi, beforeEach, afterEach} from 'vitest';
import {requestUrl} from 'obsidian';
import type {App} from 'obsidian';
import type SynapsePlugin from '../src/main';
import {TelegramBotService} from '../src/bots/telegramBot';
import {TelegramApi, TelegramApiError} from '../src/bots/telegramApi';
import type {TelegramApiLike, TelegramFile, TelegramMessage, TelegramUpdate, TelegramUser} from '../src/bots/telegramApi';
import type {BotConnectionStatus} from '../src/bots/types';
import {createMockApp} from './setup';

// ---------------------------------------------------------------------------
// Issue #233 — test telegramBot behind an injected TelegramApi fake adapter.
//
// `TelegramBotService` takes its Telegram adapter through a constructor factory
// (defaulting to the real `TelegramApi` — production behavior unchanged), so
// every test here builds the bot against `FakeTelegramApi`: a structural
// `TelegramApiLike` implementation that records every call and lets tests
// program poll results.
//
// `handleMessage` is private, so nothing reaches into it — each test drives the
// real public path from `connect()`: `pollLoop()` long-polls the fake, and
// `pushUpdates()` resolves the parked poll (mirroring the real 30s long-poll
// without any test waiting on it). The 5s typing interval and the 5s poll
// backoff run under fake timers; `inlineChat` is a mock on the plugin object
// (no live CLI), with optional "gates" that park a reply until a test releases
// it — that is how per-chat serialization and the typing loop are observed
// deterministically.
// ---------------------------------------------------------------------------

/** Telegram's per-message limit, as enforced by the bot's splitMessage(). */
const TG_MAX_LENGTH = 4096;
/** The bot's typing refresh interval (matches TYPING_INTERVAL in telegramBot.ts). */
const TYPING_INTERVAL = 5000;
/** The bot's poll-error backoff (window.setTimeout in pollLoop()). */
const POLL_BACKOFF_MS = 5000;
/** Vault base path the mock app's adapter reports (getVaultBasePath()). */
const VAULT_BASE = 'C:/mock-vault';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Drain pending microtasks (poll dispatch, queue chaining, async fakes). */
async function flush(): Promise<void> {
	for (let i = 0; i < 20; i++) {
		await Promise.resolve();
	}
}

let nextMessageId = 1;
let nextUpdateId = 1;

/** A private-chat message from an allowed user unless overridden. */
function userMessage(overrides: Partial<TelegramMessage> & {chatId?: number; senderId?: number; threadId?: number} = {}): TelegramMessage {
	const {chatId = 100, senderId = 111, threadId, ...rest} = overrides;
	return {
		message_id: nextMessageId++,
		from: {id: senderId, is_bot: false, first_name: 'Test User'},
		chat: {id: chatId, type: 'private'},
		date: 0,
		text: 'hello',
		...(threadId != null ? {message_thread_id: threadId} : {}),
		...rest,
	};
}

// ---------------------------------------------------------------------------
// FakeTelegramApi — the injected adapter. Records every call; `pushUpdates`
// feeds the poll loop (buffered even before the first getUpdates call), and
// `failPendingPoll` rejects an in-flight long-poll to exercise the backoff.
// ---------------------------------------------------------------------------

/**
 * The full `TelegramApiLike['sendMessage']` parameter shape — the fake records
 * every field the call site sends rather than narrowing to today's subset, so a
 * future `parse_mode`/`disable_web_page_preview` addition at the call site flows
 * into the recordings (and drift shows up as a diff), not silently away.
 */
type SentMessage = Parameters<TelegramApiLike['sendMessage']>[0];

/** The `inlineChat` option fields the suite records/observes (a subset of the real bag). */
interface InlineChatCall {
	prompt: string;
	profile?: string;
	resume?: string;
	abortController?: AbortController;
	onEvent?: (msg: unknown) => void;
	maxBudgetUsd?: number;
	surface?: string;
}

interface PendingGate {
	match: string;
	released: boolean;
	taken: boolean;
	resolve?: () => void;
}

class FakeTelegramApi implements TelegramApiLike {
	readonly token: string;
	getMeCalls = 0;
	getMeError?: Error;
	/** When set, getMe() parks on it — lets tests act while a connect is in progress. */
	getMeGate?: Promise<void>;
	getUpdatesCalls: Array<{offset?: number; timeout?: number}> = [];
	/** Successful `sendMessage` calls only — a call that throws (a queued error) is *not* recorded; count every attempt via `sendMessageAttempts`. */
	sentMessages: SentMessage[] = [];
	sendMessageAttempts = 0;
	/** One-shot rejections consumed by the first `sendMessage` calls. */
	queuedSendMessageErrors: unknown[] = [];
	chatActions: Array<{chat_id: number; action: string; message_thread_id?: number}> = [];
	getFileCalls: string[] = [];
	fileResponses: Record<string, TelegramFile> = {};
	downloadCalls: string[] = [];
	downloadResponses: Record<string, ArrayBuffer> = {};

	private pendingUpdates: TelegramUpdate[] = [];
	/** Every long poll still parked, oldest first — a reconnect leaves the old one in flight. */
	private waitingPolls: Array<{
		resolve: (updates: TelegramUpdate[]) => void;
		reject: (err: unknown) => void;
	}> = [];

	constructor(token: string) {
		this.token = token;
	}

	async getMe(): Promise<TelegramUser> {
		this.getMeCalls++;
		if (this.getMeGate) await this.getMeGate;
		if (this.getMeError !== undefined) {
			// Typed Error | undefined (only-throw-error) — tests store a real
			// Error/TelegramApiError here, just like the real client throws.
			throw this.getMeError;
		}
		return {id: 42, is_bot: true, first_name: 'Synapse Test Bot', username: 'synapse_test_bot'};
	}

	async getUpdates(offset?: number, timeout?: number): Promise<TelegramUpdate[]> {
		this.getUpdatesCalls.push({offset, timeout});
		const ready = this.pendingUpdates;
		if (ready.length > 0) {
			this.pendingUpdates = [];
			return ready;
		}
		// Park until pushUpdates()/failPendingPoll() — mirrors the real 30s
		// long-poll without any test waiting on it.
		return new Promise<TelegramUpdate[]>((resolve, reject) => {
			this.waitingPolls.push({resolve, reject});
		});
	}

	/** Program the next poll result (buffered even before the first getUpdates call). */
	pushUpdates(updates: TelegramUpdate[]): void {
		this.pendingUpdates.push(...updates);
		const waiting = this.waitingPolls.splice(0);
		if (waiting.length > 0) {
			const ready = this.pendingUpdates;
			this.pendingUpdates = [];
			for (const poll of waiting) poll.resolve(ready);
		}
	}

	/** Reject an in-flight long-poll (exercises pollLoop's error/backoff path). */
	failPendingPoll(error: Error): void {
		for (const poll of this.waitingPolls.splice(0)) poll.reject(error);
	}

	async sendMessage(params: SentMessage): Promise<TelegramMessage> {
		this.sendMessageAttempts++;
		if (this.queuedSendMessageErrors.length > 0) {
			throw this.queuedSendMessageErrors.shift();
		}
		this.sentMessages.push({...params});
		return {
			message_id: 9000 + this.sentMessages.length,
			chat: {id: params.chat_id, type: 'private'},
			date: 0,
			text: params.text,
		};
	}

	async sendChatAction(params: {chat_id: number; action: string; message_thread_id?: number}): Promise<boolean> {
		this.chatActions.push(params);
		return true;
	}

	async getFile(fileId: string): Promise<TelegramFile> {
		this.getFileCalls.push(fileId);
		return this.fileResponses[fileId] ?? {file_id: fileId, file_unique_id: `u_${fileId}`, file_path: `files/${fileId}`};
	}

	async downloadFile(filePath: string): Promise<ArrayBuffer> {
		this.downloadCalls.push(filePath);
		return this.downloadResponses[filePath] ?? new ArrayBuffer(4);
	}
}

// ---------------------------------------------------------------------------
// Harness — bot + fake + mock plugin (inlineChat mock with release gates) +
// a mock app whose Vault API records attachment writes.
// ---------------------------------------------------------------------------

interface Harness {
	bot: TelegramBotService;
	fake: FakeTelegramApi;
	/** Live view of fake.sentMessages — replies are the suite's main assertion surface. */
	sentMessages: SentMessage[];
	/** Tokens seen by the injected factory (empty when the default factory ran). */
	factoryTokens: string[];
	statuses: BotConnectionStatus[];
	inlineChatCalls: InlineChatCall[];
	written: Array<{path: string; data: ArrayBuffer}>;
	mkdirCalls: string[];
	gate: (match: string) => void;
	/** Messages the mock run streams to onEvent before it can park on a gate. */
	onEvents: (events: unknown[]) => void;
	releaseGate: (match: string) => void;
	onReply: (make: (prompt: string) => {content: string | undefined; sessionId: string}) => void;
	send: (msg: TelegramMessage) => void;
	stop: () => Promise<void>;
}

let currentHarness: Harness | null = null;

function makeHarness(opts?: {allowedUsers?: string; defaultFactory?: boolean; maxBudgetUsd?: number}): Harness {
	const fake = new FakeTelegramApi('TEST_TOKEN');
	const factoryTokens: string[] = [];
	const statuses: BotConnectionStatus[] = [];
	const inlineChatCalls: InlineChatCall[] = [];
	const gates: PendingGate[] = [];
	let events: unknown[] = [];
	let makeReply: (prompt: string) => {content: string | undefined; sessionId: string} =
		(prompt) => ({content: `reply: ${prompt}`, sessionId: 's1'});

	// The mock Vault records createFolder/createBinary calls used by attachments;
	// the workspace stub keeps getSynapseView() leafless, so models resolve to []
	// and resolveModelForAgent() to undefined, matching an unconfigured bot.
	const {vault} = createMockApp(VAULT_BASE);
	const written: Array<{path: string; data: ArrayBuffer}> = [];
	const mkdirCalls: string[] = [];
	const originalCreateFolder = vault.createFolder.bind(vault);
	vault.createFolder = async (path: string) => {
		mkdirCalls.push(path);
		return originalCreateFolder(path);
	};
	const originalCreateBinary = vault.createBinary.bind(vault);
	vault.createBinary = async (path: string, data: ArrayBuffer) => {
		written.push({path, data});
		return originalCreateBinary(path, data);
	};
	const mockApp = {
		vault,
		workspace: {
			getLeavesOfType: () => [],
		},
	} as unknown as App;

	const mockPlugin = {
		runLedger: {
			summary: async () => ({today: {costUsd: 0.5, runs: 2, unknownCost: 0}, week: {costUsd: 4, runs: 9, unknownCost: 1}}),
		},
		settings: {
			telegramAllowedUsers: opts?.allowedUsers ?? '111',
			featureAgents: {telegram: ''},
			telegramDefaultAgent: '',
			reasoningEffort: '',
			providerRequestTimeout: 0,
			telegramMaxBudgetUsd: opts?.maxBudgetUsd ?? 0,
		},
		agentService: {
			inlineChat: async (options: InlineChatCall) => {
				inlineChatCalls.push({
					prompt: options.prompt,
					profile: options.profile,
					resume: options.resume,
					abortController: options.abortController,
					maxBudgetUsd: options.maxBudgetUsd,
					surface: options.surface,
				});
				for (const event of events) options.onEvent?.(event);
				// Gates park this reply until the test releases the match — how the
				// tests observe in-flight processing deterministically. Only the
				// first matching call takes the gate, so use distinct match strings.
				const gate = gates.find(g => options.prompt.includes(g.match));
				if (gate && !gate.released && !gate.taken) {
					gate.taken = true;
					await new Promise<void>(resolve => {
						gate.resolve = resolve;
					});
				}
				return makeReply(options.prompt);
			},
		},
		app: mockApp,
	} as unknown as SynapsePlugin;

	const bot = opts?.defaultFactory
		? new TelegramBotService(mockPlugin)
		: new TelegramBotService(mockPlugin, token => {
			factoryTokens.push(token);
			return fake;
		});
	bot.onStatusChange(s => statuses.push(s));

	function gate(match: string): void {
		gates.push({match, released: false, taken: false});
	}

	function releaseGate(match: string): void {
		for (const g of gates) {
			if (g.match === match) {
				g.released = true;
				g.resolve?.();
			}
		}
	}

	function releaseAllGates(): void {
		for (const g of gates) {
			g.released = true;
			g.resolve?.();
		}
	}

	function send(msg: TelegramMessage): void {
		fake.pushUpdates([{update_id: nextUpdateId++, message: msg}]);
	}

	async function stop(): Promise<void> {
		// Release gated inlineChats first so parked continuations can finish their
		// replies while the api is still connected, then disconnect and drain the
		// parked poll/typing timers so no loop leaks into the next test.
		releaseAllGates();
		await flush();
		bot.disconnect();
		fake.pushUpdates([]);
		await vi.advanceTimersByTimeAsync(TYPING_INTERVAL + 1);
		await flush();
	}

	const harness: Harness = {
		bot,
		fake,
		sentMessages: fake.sentMessages,
		factoryTokens,
		statuses,
		inlineChatCalls,
		written,
		mkdirCalls,
		gate,
		releaseGate,
		onEvents: list => {
			events = list;
		},
		onReply: make => {
			makeReply = make;
		},
		send,
		stop,
	};
	currentHarness = harness;
	return harness;
}

/** Connect the bot and let the poll loop issue its first long-poll. */
async function connectBot(h: Harness): Promise<void> {
	await h.bot.connect('TEST_TOKEN');
	await flush();
}

const mockedRequestUrl = vi.mocked(requestUrl);

beforeEach(() => {
	vi.useFakeTimers();
	// Fresh ids per test so assertions against captured message_id values stay local
	// (assertions compare against the captured msg object, but a reset keeps the
	// intent obvious and ids from piling up across tests).
	nextMessageId = 1;
	nextUpdateId = 1;
});

afterEach(async () => {
	// Teardown must run even when an assertion failed mid-test (see stop()).
	if (currentHarness) {
		await currentHarness.stop();
		currentHarness = null;
	}
	vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// connect() — gating, status flow, teardown
// ---------------------------------------------------------------------------

describe('TelegramBotService.connect', () => {
	it('refuses to connect when no allowed user is configured', async () => {
		const h = makeHarness({allowedUsers: '   '});
		await expect(h.bot.connect('TEST_TOKEN')).rejects.toThrow('Please add at least one allowed user ID before connecting.');
		expect(h.bot.status).toBe('disconnected');
		// The gate fires before the adapter is ever built.
		expect(h.factoryTokens).toEqual([]);
		expect(h.fake.getMeCalls).toBe(0);
		expect(h.statuses).toEqual(['connecting', 'disconnected']);
	});

	it('connects: the factory receives the token, status flows connecting→connected, polling starts', async () => {
		const h = makeHarness();
		await connectBot(h);
		expect(h.factoryTokens).toEqual(['TEST_TOKEN']);
		expect(h.bot.status).toBe('connected');
		expect(h.bot.botUsername).toBe('synapse_test_bot');
		expect(h.bot.isConnected()).toBe(true);
		expect(h.statuses).toEqual(['connecting', 'connected']);
		expect(h.fake.getMeCalls).toBe(1);
		// The first long-poll was issued with the bot's initial offset — polling is live.
		expect(h.fake.getUpdatesCalls).toEqual([{offset: 0, timeout: 30}]);
	});

	it('rethrows a getMe failure with its description, sets status error, and clears the api', async () => {
		const h = makeHarness();
		h.fake.getMeError = new TelegramApiError(401, 'Unauthorized');
		await expect(h.bot.connect('TEST_TOKEN')).rejects.toThrow('Unauthorized');
		expect(h.bot.status).toBe('error');
		expect(h.statuses).toEqual(['connecting', 'error']);
		// api cleared — the private field is the only direct way to observe the
		// clear (sendReply no-ops on a null api); a narrow cast is justified here.
		expect((h.bot as unknown as {api: unknown}).api).toBeNull();
		expect(h.fake.getUpdatesCalls).toEqual([]);
		expect(h.bot.isConnected()).toBe(false);
	});

	it('disconnect clears the status, username, and api', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.bot.disconnect();
		expect(h.bot.status).toBe('disconnected');
		expect(h.bot.isConnected()).toBe(false);
		expect(h.bot.botUsername).toBe('');
		expect((h.bot as unknown as {api: unknown}).api).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// The default factory (bonus, mocked transport) — proves AC-1's "production
// call sites unchanged": with no factory passed, the bot still builds the real
// TelegramApi and reaches the Bot API through Obsidian's requestUrl. The mock
// answers {ok: undefined}, which the client maps to TelegramApiError — the
// error-mapping path connect() relies on. No network assertions beyond the URL.
// ---------------------------------------------------------------------------

describe('TelegramBotService default factory (real TelegramApi, mocked transport)', () => {
	it('constructs the real client and maps a non-ok Bot API response to an error', async () => {
		const h = makeHarness({defaultFactory: true});
		await expect(h.bot.connect('TEST_TOKEN')).rejects.toThrow('Unknown error');
		expect(h.bot.status).toBe('error');
		expect(mockedRequestUrl).toHaveBeenCalledWith(expect.objectContaining({
			url: 'https://api.telegram.org/botTEST_TOKEN/getMe',
		}));
	});
});

// ---------------------------------------------------------------------------
// Allowlist and message gating
// ---------------------------------------------------------------------------

describe('TelegramBotService allowlist', () => {
	it('processes a message from an allowed user and replies to the same chat', async () => {
		const h = makeHarness();
		await connectBot(h);
		const msg = userMessage({senderId: 111, text: 'hello there'});
		h.send(msg);
		await flush();
		expect(h.inlineChatCalls).toHaveLength(1);
		expect(h.inlineChatCalls[0]?.prompt).toContain('hello there');
		expect(h.inlineChatCalls[0]?.prompt).toContain('Working directory: C:/mock-vault');
		// The documented bot policy (specs/bots.md) — asserted to catch silent drift.
		expect(h.inlineChatCalls[0]?.profile).toBe('unattendedBypass');
		expect(h.sentMessages).toHaveLength(1);
		expect(h.sentMessages[0]?.chat_id).toBe(100);
		expect(h.sentMessages[0]?.reply_to_message_id).toBe(msg.message_id);
	});

	it('silently drops messages from users not on the allowlist', async () => {
		const h = makeHarness({allowedUsers: '111'});
		await connectBot(h);
		h.send(userMessage({senderId: 999, text: 'sneaky'}));
		await flush();
		expect(h.inlineChatCalls).toHaveLength(0);
		expect(h.sentMessages).toHaveLength(0);
	});

	it('parses allowlist ids with surrounding whitespace', async () => {
		const h = makeHarness({allowedUsers: ' 111 , 222 '});
		await connectBot(h);
		h.send(userMessage({senderId: 222, text: 'from the second user'}));
		await flush();
		expect(h.inlineChatCalls).toHaveLength(1);
		expect(h.inlineChatCalls[0]?.prompt).toContain('from the second user');
	});

	it('ignores messages with no usable content (no text, caption, or media)', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.send(userMessage({text: undefined}));
		await flush();
		expect(h.inlineChatCalls).toHaveLength(0);
		expect(h.sentMessages).toHaveLength(0);
	});

	it('drops messages with no sender at all', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.send(userMessage({from: undefined}));
		await flush();
		expect(h.inlineChatCalls).toHaveLength(0);
		expect(h.sentMessages).toHaveLength(0);
	});
});

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

describe('TelegramBotService commands', () => {
	it('/start answers with the canned greeting and never calls inlineChat', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.send(userMessage({text: '/start'}));
		await flush();
		expect(h.inlineChatCalls).toHaveLength(0);
		expect(h.sentMessages).toHaveLength(1);
		expect(h.sentMessages[0]?.text).toContain("I'm your Claude Synapse assistant");
	});

	it('/help answers with the canned usage text and never calls inlineChat', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.send(userMessage({text: '/help'}));
		await flush();
		expect(h.inlineChatCalls).toHaveLength(0);
		expect(h.sentMessages).toHaveLength(1);
		expect(h.sentMessages[0]?.text).toContain('Send me any text message to chat');
	});

	it('/new aborts the in-flight controller, clears the session, and the next message starts fresh', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.gate('hold this');
		h.send(userMessage({text: 'hold this'}));
		await flush();
		expect(h.inlineChatCalls).toHaveLength(1);

		// While the first message is still in flight, /new resets its session.
		h.send(userMessage({text: '/new'}));
		await flush();
		expect(h.inlineChatCalls[0]?.abortController?.signal.aborted).toBe(true);
		expect(h.sentMessages[0]?.text).toBe('Session reset. Send a new message to start fresh.');

		// The next message gets a brand-new session — no resume of the aborted one.
		h.releaseGate('hold this');
		h.send(userMessage({text: 'fresh start'}));
		await flush();
		expect(h.inlineChatCalls).toHaveLength(2);
		expect(h.inlineChatCalls[1]?.prompt).toContain('fresh start');
		expect(h.inlineChatCalls[1]?.resume).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// Per-chat/topic queue serialization
// ---------------------------------------------------------------------------

describe('TelegramBotService queue serialization', () => {
	it('runs two messages on one chat/topic sequentially — the second starts only after the first finishes', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.gate('msg one');
		h.send(userMessage({threadId: 7, text: 'msg one'}));
		h.send(userMessage({threadId: 7, text: 'msg two'}));
		await flush();
		// The second message is queued behind the gated first — it hasn't started.
		expect(h.inlineChatCalls).toHaveLength(1);
		expect(h.inlineChatCalls[0]?.prompt).toContain('msg one');

		h.releaseGate('msg one');
		await flush();
		expect(h.inlineChatCalls).toHaveLength(2);
		expect(h.inlineChatCalls[1]?.prompt).toContain('msg two');
		// The first reply was already sent before the second inlineChat started —
		// recorded order is the serialization proof.
		expect(h.sentMessages).toHaveLength(2);
		expect(h.sentMessages[0]?.text).toContain('msg one');
		expect(h.sentMessages[1]?.text).toContain('msg two');
	});

	it('messages on different chats do not block each other', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.gate('first message');
		h.send(userMessage({text: 'first message'}));
		h.send(userMessage({chatId: 200, text: 'second chat'}));
		await flush();
		// Chat 200's message completed while chat 100's is still gated in flight.
		expect(h.inlineChatCalls).toHaveLength(2);
		expect(h.sentMessages).toHaveLength(1);
		expect(h.sentMessages[0]?.chat_id).toBe(200);
		expect(h.sentMessages[0]?.text).toContain('second chat');

		h.releaseGate('first message');
		await flush();
		expect(h.sentMessages).toHaveLength(2);
		expect(h.sentMessages[1]?.chat_id).toBe(100);
	});
});

// ---------------------------------------------------------------------------
// Reply delivery — splitting at Telegram's 4096 limit, and the "can't parse"
// retry-as-plain-text path.
// ---------------------------------------------------------------------------

describe('TelegramBotService reply splitting', () => {
	it('splits at a newline near the 4096 limit, replying-to only the first chunk', async () => {
		const h = makeHarness();
		await connectBot(h);
		const msg = userMessage({text: 'give me the long text'});
		h.onReply(() => ({content: 'x'.repeat(3000) + '\n' + 'y'.repeat(2000), sessionId: 's1'}));
		h.send(msg);
		await flush();
		expect(h.sentMessages).toHaveLength(2);
		expect(h.sentMessages[0]?.text).toMatch(/^x+$/);
		expect(h.sentMessages[0]?.text?.length).toBe(3000);
		expect(h.sentMessages[1]?.text).toMatch(/^y+$/);
		expect(h.sentMessages[1]?.text?.length).toBe(2000);
		expect(h.sentMessages[0]?.reply_to_message_id).toBe(msg.message_id);
		expect(h.sentMessages[1]?.reply_to_message_id).toBeUndefined();
	});

	it('falls back to a space when no newline is near the limit', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.onReply(() => ({content: 'a'.repeat(3000) + ' ' + 'b'.repeat(2000), sessionId: 's1'}));
		h.send(userMessage());
		await flush();
		expect(h.sentMessages).toHaveLength(2);
		expect(h.sentMessages[0]?.text).toMatch(/^a+$/);
		expect(h.sentMessages[0]?.text?.length).toBe(3000);
		expect(h.sentMessages[1]?.text).toMatch(/^b+$/);
		expect(h.sentMessages[1]?.text?.length).toBe(2000);
	});

	it('hard-splits at exactly 4096 when neither newline nor space is near the limit', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.onReply(() => ({content: 'c'.repeat(5000), sessionId: 's1'}));
		h.send(userMessage());
		await flush();
		expect(h.sentMessages).toHaveLength(2);
		expect(h.sentMessages[0]?.text).toMatch(/^c+$/);
		expect(h.sentMessages[0]?.text?.length).toBe(TG_MAX_LENGTH);
		expect(h.sentMessages[1]?.text).toMatch(/^c+$/);
		expect(h.sentMessages[1]?.text?.length).toBe(5000 - TG_MAX_LENGTH);
	});

	it('sends a single message at exactly the 4096 limit', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.onReply(() => ({content: 'd'.repeat(TG_MAX_LENGTH), sessionId: 's1'}));
		h.send(userMessage());
		await flush();
		expect(h.sentMessages).toHaveLength(1);
		expect(h.sentMessages[0]?.text?.length).toBe(TG_MAX_LENGTH);
	});
});

describe('TelegramBotService reply error handling', () => {
	it('retries a chunk as a second sendMessage when Telegram reports a parse failure', async () => {
		const h = makeHarness();
		await connectBot(h);
		const msg = userMessage({text: 'hello'});
		h.onReply(() => ({content: 'mock reply', sessionId: 's1'}));
		h.fake.queuedSendMessageErrors.push(new TelegramApiError(400, "Bad Request: can't parse entities"));
		h.send(msg);
		await flush();
		// The failed attempt plus the plain-text retry — the retry path was taken.
		expect(h.fake.sendMessageAttempts).toBe(2);
		expect(h.sentMessages).toHaveLength(1);
		expect(h.sentMessages[0]?.text).toBe('mock reply');
		expect(h.sentMessages[0]?.chat_id).toBe(100);
		expect(h.sentMessages[0]?.reply_to_message_id).toBe(msg.message_id);
	});

	it('replies with the error text when a non-parse error escapes sendReply', async () => {
		const h = makeHarness();
		await connectBot(h);
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		h.onReply(() => ({content: 'mock reply', sessionId: 's1'}));
		h.fake.queuedSendMessageErrors.push(new Error('network down'));
		h.send(userMessage({text: 'hello'}));
		await flush();
		// Attempt 1 threw (not "can't parse" → rethrown), then the catch sent the
		// error reply as attempt 2.
		expect(h.fake.sendMessageAttempts).toBe(2);
		expect(h.sentMessages).toHaveLength(1);
		expect(h.sentMessages[0]?.text).toBe('Error: network down');
		errorSpy.mockRestore();
	});
});

// ---------------------------------------------------------------------------
// Typing indicator — sent while processing, loop halts afterwards.
// ---------------------------------------------------------------------------

describe('TelegramBotService typing loop', () => {
	it('sends typing actions while processing and stops once the message completes', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.gate('hold this');
		h.send(userMessage({text: 'hold this'}));
		await flush();
		// First action fires as soon as processing starts.
		expect(h.fake.chatActions.length).toBeGreaterThanOrEqual(1);
		expect(h.fake.chatActions[0]).toEqual({chat_id: 100, action: 'typing'});
		const duringHold = h.fake.chatActions.length;

		// The loop refreshes on every interval while the reply is still in flight.
		await vi.advanceTimersByTimeAsync(TYPING_INTERVAL * 2);
		expect(h.fake.chatActions.length).toBe(duringHold + 2);

		// Completing the message stops the loop — no further actions, ever.
		h.releaseGate('hold this');
		await flush();
		const afterStop = h.fake.chatActions.length;
		await vi.advanceTimersByTimeAsync(TYPING_INTERVAL * 2 + 1);
		expect(h.fake.chatActions.length).toBe(afterStop);
	});
});

// ---------------------------------------------------------------------------
// Attachments — largest photo, filename sanitization, Vault write, prompt inlining.
// ---------------------------------------------------------------------------

describe('TelegramBotService attachments', () => {
	it('downloads the largest photo resolution and inlines the saved path into the prompt', async () => {
		const h = makeHarness();
		await connectBot(h);
		const bytes = new Uint8Array([1, 2, 3, 4]).buffer;
		h.fake.fileResponses['big'] = {file_id: 'big', file_unique_id: 'b1', file_path: 'photos/big.jpg'};
		h.fake.downloadResponses['photos/big.jpg'] = bytes;
		const msg = userMessage({
			text: 'what is in this photo?',
			photo: [
				{file_id: 'small', file_unique_id: 's1', width: 90, height: 90},
				{file_id: 'mid', file_unique_id: 'm1', width: 320, height: 320},
				{file_id: 'big', file_unique_id: 'b1', width: 1280, height: 1280},
			],
		});
		h.send(msg);
		await flush();
		// Only the largest resolution is requested (photo array is ordered small→large).
		expect(h.fake.getFileCalls).toEqual(['big']);
		expect(h.fake.downloadCalls).toEqual(['photos/big.jpg']);
		// Saved through the Vault API under _synapse/bot-attachments/.
		expect(h.mkdirCalls).toEqual(['_synapse', '_synapse/bot-attachments']);
		const writtenPath = h.written[0]?.path ?? '';
		expect(writtenPath).toMatch(new RegExp(`^_synapse/bot-attachments/\\d+_photo_${msg.message_id}\\.jpg$`));
		expect(h.written[0]?.data).toBe(bytes);
		// The absolute path is inlined into the prompt (the SDK has no attachments
		// field — a real path the model can Read is the transport).
		expect(h.inlineChatCalls).toHaveLength(1);
		expect(h.inlineChatCalls[0]?.prompt).toContain('what is in this photo?');
		expect(h.inlineChatCalls[0]?.prompt).toContain(`Attached file: photo_${msg.message_id}.jpg`);
		expect(h.inlineChatCalls[0]?.prompt).toContain(`Path: ${VAULT_BASE}/${writtenPath}`);
	});

	it('sanitizes document filenames before writing them to the vault', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.send(userMessage({
			text: '',
			document: {file_id: 'doc', file_unique_id: 'd1', file_name: 'bad name!.txt'},
		}));
		await flush();
		expect(h.fake.getFileCalls).toEqual(['doc']);
		const writtenPath = h.written[0]?.path ?? '';
		// [^a-zA-Z0-9._-] → '_' — 'bad name!.txt' becomes 'bad_name_.txt'.
		expect(writtenPath).toMatch(/^_synapse\/bot-attachments\/\d+_bad_name_\.txt$/);
		expect(h.inlineChatCalls[0]?.prompt).toContain('Attached file: bad_name_.txt');
		expect(h.inlineChatCalls[0]?.prompt).toContain(`Path: ${VAULT_BASE}/${writtenPath}`);
	});
});

// ---------------------------------------------------------------------------
// Session identity — resume on the same chat, fresh for a different chat.
// ---------------------------------------------------------------------------

describe('TelegramBotService session identity', () => {
	it('resumes the sessionId on the second message of the same chat, not for a different chat', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.send(userMessage({text: 'first question'}));
		await flush();
		expect(h.inlineChatCalls[0]?.resume).toBeUndefined();

		h.send(userMessage({text: 'second question'}));
		await flush();
		expect(h.inlineChatCalls[1]?.resume).toBe('s1');

		h.send(userMessage({chatId: 200, text: 'other chat'}));
		await flush();
		expect(h.inlineChatCalls[2]?.prompt).toContain('other chat');
		expect(h.inlineChatCalls[2]?.resume).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// Poll loop resilience — back off ~5s after a poll error, then retry (fake
// timers: no test waits on the real backoff).
// ---------------------------------------------------------------------------

describe('TelegramBotService poll loop resilience', () => {
	it('backs off ~5s after a poll error and retries without dying', async () => {
		const h = makeHarness();
		await connectBot(h);
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		h.fake.failPendingPoll(new Error('poll boom'));
		await flush();

		// Still inside the backoff — advancing just under 5s must not retry.
		await vi.advanceTimersByTimeAsync(POLL_BACKOFF_MS - 1);
		await flush();
		expect(h.fake.getUpdatesCalls).toHaveLength(1);

		// Crossing the 5s boundary retries the poll; the bot stays connected.
		await vi.advanceTimersByTimeAsync(2);
		await flush();
		expect(h.fake.getUpdatesCalls).toHaveLength(2);
		expect(h.bot.status).toBe('connected');
		errorSpy.mockRestore();
	});
});
// ---------------------------------------------------------------------------
// Disconnect, reset and connect races — stale work must be dropped.
// ---------------------------------------------------------------------------

function deferred(): {promise: Promise<void>; resolve: () => void} {
	let resolve!: () => void;
	const promise = new Promise<void>(r => {
		resolve = r;
	});
	return {promise, resolve};
}

describe('TelegramBotService disconnect stops work', () => {
	it('never runs messages that were still queued at disconnect, nor replies to the in-flight one', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.gate('msg one');
		h.send(userMessage({text: 'msg one'}));
		h.send(userMessage({text: 'msg two'}));
		await flush();

		h.bot.disconnect();
		await h.bot.connect('TEST_TOKEN');
		h.releaseGate('msg one');
		await flush();

		expect(h.inlineChatCalls).toHaveLength(1);
		expect(h.sentMessages).toHaveLength(0);
	});

	it('discards updates delivered by a long poll that was in flight at disconnect', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.bot.disconnect();
		h.send(userMessage({text: 'too late'}));
		await flush();
		expect(h.inlineChatCalls).toHaveLength(0);
	});

	it('discards messages queued before /new', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.gate('msg one');
		h.send(userMessage({text: 'msg one'}));
		h.send(userMessage({text: 'msg two'}));
		await flush();
		h.send(userMessage({text: '/new'}));
		await flush();
		h.releaseGate('msg one');
		await flush();

		expect(h.inlineChatCalls).toHaveLength(1);
		expect(h.sentMessages.map(m => m.text)).toEqual(['Session reset. Send a new message to start fresh.']);
	});
});

describe('TelegramBotService connect races', () => {
	it('does not start polling when disconnected during getMe', async () => {
		const h = makeHarness();
		const getMe = deferred();
		h.fake.getMeGate = getMe.promise;
		const connecting = h.bot.connect('TEST_TOKEN');
		await flush();
		h.bot.disconnect();
		getMe.resolve();
		await connecting;
		await flush();

		expect(h.fake.getUpdatesCalls).toHaveLength(0);
		expect(h.bot.status).toBe('disconnected');
	});

	it('does not start polling when disconnected while configs load', async () => {
		const h = makeHarness();
		const configs = deferred();
		vi.spyOn(h.bot, 'reloadConfigs').mockReturnValue(configs.promise);
		const connecting = h.bot.connect('TEST_TOKEN');
		await flush();
		h.bot.disconnect();
		configs.resolve();
		await connecting;
		await flush();

		expect(h.fake.getUpdatesCalls).toHaveLength(0);
		expect(h.bot.status).toBe('disconnected');
	});

	it('keeps a single poll loop when a second connect() arrives while connecting', async () => {
		const h = makeHarness();
		const getMe = deferred();
		h.fake.getMeGate = getMe.promise;
		const first = h.bot.connect('TEST_TOKEN');
		const second = h.bot.connect('TEST_TOKEN');
		getMe.resolve();
		await Promise.all([first, second]);
		await flush();

		expect(h.fake.getUpdatesCalls).toHaveLength(1);
		expect(h.bot.status).toBe('connected');
	});

	it('leaves one poll loop after disconnect then reconnect', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.bot.disconnect();
		await connectBot(h);
		// Both the stale and the new poll resolve; only the new loop may poll again.
		h.send(userMessage({text: 'once'}));
		await flush();
		expect(h.fake.getUpdatesCalls).toHaveLength(3);
		expect(h.inlineChatCalls).toHaveLength(1);
	});

	it('clears the poll backoff timer on disconnect', async () => {
		const h = makeHarness();
		await connectBot(h);
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		h.fake.failPendingPoll(new Error('poll boom'));
		await flush();
		h.bot.disconnect();
		expect(vi.getTimerCount()).toBe(0);
		errorSpy.mockRestore();
	});
});

// ---------------------------------------------------------------------------
// Edited messages
// ---------------------------------------------------------------------------

describe('TelegramBotService edited messages', () => {
	it('never re-runs a message because it was edited', async () => {
		const h = makeHarness();
		await connectBot(h);
		const edited = {update_id: nextUpdateId++, edited_message: userMessage({text: 'edited old text'})};
		h.fake.pushUpdates([edited]);
		await flush();
		expect(h.inlineChatCalls).toHaveLength(0);
		expect(h.sentMessages).toHaveLength(0);
	});

	it('does not ask Telegram for edited messages', async () => {
		mockedRequestUrl.mockClear();
		mockedRequestUrl.mockResolvedValueOnce({status: 200, json: {ok: true, result: []}} as never);
		await new TelegramApi('TOKEN').getUpdates(0, 30);
		const request = mockedRequestUrl.mock.calls[0]?.[0] as {body: string};
		expect(JSON.parse(request.body)).toMatchObject({allowed_updates: ['message']});
	});
});

// ---------------------------------------------------------------------------
// Bot API errors and reply retries
// ---------------------------------------------------------------------------

const SECRET = '123456:SECRET-TOKEN';

function rateLimit(seconds: number): TelegramApiError {
	return new TelegramApiError(429, 'Too Many Requests: retry later', seconds);
}

describe('TelegramApi error handling', () => {
	it('turns an error status body into a TelegramApiError with retry_after', async () => {
		mockedRequestUrl.mockClear();
		mockedRequestUrl.mockResolvedValueOnce({
			status: 429,
			json: {ok: false, error_code: 429, description: 'Too Many Requests', parameters: {retry_after: 7}},
		} as never);
		await expect(new TelegramApi(SECRET).getMe()).rejects.toMatchObject({
			name: 'TelegramApiError', status: 429, description: 'Too Many Requests', retryAfter: 7,
		});
		expect(mockedRequestUrl).toHaveBeenCalledWith(expect.objectContaining({throw: false}));
	});

	it('reports a non-JSON error body by status', async () => {
		mockedRequestUrl.mockResolvedValueOnce({
			status: 502,
			get json(): unknown {
				throw new SyntaxError('not json');
			},
		} as never);
		await expect(new TelegramApi(SECRET).getMe()).rejects.toMatchObject({name: 'TelegramApiError', status: 502});
	});

	it('rejects a failed file download instead of returning the error body', async () => {
		mockedRequestUrl.mockResolvedValueOnce({status: 404, json: {ok: false, description: 'Not Found'}, arrayBuffer: new ArrayBuffer(9)} as never);
		await expect(new TelegramApi(SECRET).downloadFile('a/b')).rejects.toMatchObject({status: 404});
	});

	it('keeps the bot token out of transport errors', async () => {
		for (const call of [(a: TelegramApi) => a.getMe(), (a: TelegramApi) => a.downloadFile('a/b')]) {
			mockedRequestUrl.mockRejectedValueOnce(new Error(`net::ERR_FAILED https://api.telegram.org/bot${SECRET}/x`));
			const error = await call(new TelegramApi(SECRET)).then(() => null, (e: unknown) => e as Error);
			expect(error?.message).toContain('net::ERR_FAILED');
			expect(`${error?.message} ${error?.stack} ${String(error?.cause)}`).not.toContain(SECRET);
		}
	});
});

describe('TelegramBotService reply retries', () => {
	it('waits retry_after and resends after a 429', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.fake.queuedSendMessageErrors.push(rateLimit(3));
		h.send(userMessage());
		await flush();
		await vi.advanceTimersByTimeAsync(2999);
		expect(h.fake.sendMessageAttempts).toBe(1);
		await vi.advanceTimersByTimeAsync(2);
		expect(h.sentMessages).toHaveLength(1);
		expect(h.sentMessages[0]?.text).toContain('reply:');
	});

	it('gives up after a bounded number of retries', async () => {
		const h = makeHarness();
		await connectBot(h);
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		h.fake.queuedSendMessageErrors.push(...Array.from({length: 20}, () => rateLimit(1)));
		h.send(userMessage());
		await vi.advanceTimersByTimeAsync(60_000);
		// First try plus three retries, for the reply and again for the error notice.
		expect(h.fake.sendMessageAttempts).toBe(8);
		errorSpy.mockRestore();
	});

	it('does not wait out an unreasonably long retry_after, and logs the failure', async () => {
		const h = makeHarness();
		await connectBot(h);
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		h.fake.queuedSendMessageErrors.push(rateLimit(3600), rateLimit(3600));
		h.send(userMessage());
		await flush();
		expect(h.fake.sendMessageAttempts).toBe(2);
		expect(errorSpy).toHaveBeenCalledWith('Synapse Telegram: failed to handle message', expect.any(TelegramApiError));
		errorSpy.mockRestore();
	});

	it('resends without the reply id when the original message is gone', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.fake.queuedSendMessageErrors.push(new TelegramApiError(400, 'Bad Request: message to be replied not found'));
		h.send(userMessage());
		await flush();
		expect(h.sentMessages).toHaveLength(1);
		expect(h.sentMessages[0]?.reply_to_message_id).toBeUndefined();
		expect(h.sentMessages[0]?.text).toContain('reply:');
	});

	it('abandons a pending retry on disconnect', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.fake.queuedSendMessageErrors.push(rateLimit(30));
		h.send(userMessage());
		await flush();
		h.bot.disconnect();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(h.fake.sendMessageAttempts).toBe(1);
	});
});

// ---------------------------------------------------------------------------
// Attachment failures
// ---------------------------------------------------------------------------

describe('TelegramBotService attachment failures', () => {
	it('names the file that failed, in the chat and in the prompt', async () => {
		const h = makeHarness();
		await connectBot(h);
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		h.fake.getFile = async () => {
			throw new TelegramApiError(400, 'Bad Request: file is too big');
		};
		h.send(userMessage({text: 'read this', document: {file_id: 'doc', file_unique_id: 'd', file_name: 'huge.pdf'}}));
		await flush();

		expect(h.sentMessages[0]?.text).toContain('huge.pdf');
		expect(h.sentMessages[0]?.text).toContain('file is too big');
		expect(h.inlineChatCalls[0]?.prompt).toContain('huge.pdf');
		expect(h.inlineChatCalls[0]?.prompt).toContain('could not be downloaded');
		errorSpy.mockRestore();
	});

	it('treats a file Telegram gives no path for as failed', async () => {
		const h = makeHarness();
		await connectBot(h);
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		h.fake.fileResponses['doc'] = {file_id: 'doc', file_unique_id: 'd'};
		h.send(userMessage({text: 'read this', document: {file_id: 'doc', file_unique_id: 'd', file_name: 'lost.pdf'}}));
		await flush();

		expect(h.sentMessages[0]?.text).toContain('lost.pdf');
		expect(h.inlineChatCalls[0]?.prompt).toContain('could not be downloaded');
		errorSpy.mockRestore();
	});
});

// ---------------------------------------------------------------------------
// /stop and /status
// ---------------------------------------------------------------------------

describe('TelegramBotService /stop', () => {
	it('aborts the run, drops queued messages and keeps the session', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.send(userMessage({text: 'earlier'}));
		await flush();
		h.gate('long job');
		h.send(userMessage({text: 'long job'}));
		h.send(userMessage({text: 'queued one'}));
		await flush();
		h.send(userMessage({text: '/stop'}));
		await flush();
		expect(h.inlineChatCalls[1]?.abortController?.signal.aborted).toBe(true);

		h.releaseGate('long job');
		h.send(userMessage({text: 'afterwards'}));
		await flush();
		expect(h.inlineChatCalls.map(c => c.prompt.split('\n')[0])).toEqual(['earlier', 'long job', 'afterwards']);
		expect(h.inlineChatCalls[2]?.resume).toBe('s1');
		expect(h.sentMessages.map(m => m.text?.split('\n')[0])).toEqual(['reply: earlier', 'Stopped.', 'reply: afterwards']);
	});

	it('says so when there is nothing to stop', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.send(userMessage({text: '/stop'}));
		await flush();
		expect(h.sentMessages[0]?.text).toBe('Nothing to stop.');
		expect(h.inlineChatCalls).toHaveLength(0);
	});

	it('keeps the session of a first run stopped before it returned', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.onEvents([{type: 'system', subtype: 'init', session_id: 'early'}]);
		h.gate('long job');
		h.send(userMessage({text: 'long job'}));
		await flush();
		h.send(userMessage({text: '/stop'}));
		h.releaseGate('long job');
		h.send(userMessage({text: 'afterwards'}));
		await flush();
		expect(h.inlineChatCalls[1]?.resume).toBe('early');
	});
});

describe('TelegramBotService /status and /help', () => {
	it('reports the run state, queue length, model and agent', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.send(userMessage({text: '/status'}));
		await flush();
		expect(h.sentMessages[0]?.text).toBe('Run: idle\nQueued messages: 0\nModel: default\nAgent: Auto');

		h.gate('long job');
		h.send(userMessage({text: 'long job'}));
		h.send(userMessage({text: 'next'}));
		h.send(userMessage({text: 'next again'}));
		await flush();
		h.send(userMessage({text: '/status'}));
		await flush();
		expect(h.sentMessages[1]?.text).toContain('Run: active\nQueued messages: 2');
	});

	it('lists the new commands in /help', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.send(userMessage({text: '/help'}));
		await flush();
		expect(h.sentMessages[0]?.text).toContain('/stop');
		expect(h.sentMessages[0]?.text).toContain('/status');
	});
});

// ---------------------------------------------------------------------------
// Global cap on concurrent runs
// ---------------------------------------------------------------------------

describe('TelegramBotService concurrency cap', () => {
	async function startThree(h: Harness): Promise<void> {
		for (const [chatId, text] of [[1, 'job a'], [2, 'job b'], [3, 'job c'], [4, 'job d']] as const) {
			h.gate(text);
			h.send(userMessage({chatId, text}));
		}
		await flush();
	}

	const started = (h: Harness) => h.inlineChatCalls.map(c => c.prompt.split('\n')[0]);

	it('runs at most two chats at once, in arrival order', async () => {
		const h = makeHarness();
		await connectBot(h);
		await startThree(h);
		expect(started(h)).toEqual(['job a', 'job b']);
		h.releaseGate('job b');
		await flush();
		expect(started(h)).toEqual(['job a', 'job b', 'job c']);
		h.releaseGate('job a');
		await flush();
		expect(started(h)).toEqual(['job a', 'job b', 'job c', 'job d']);
	});

	it('releases a waiting run that is stopped without using a slot', async () => {
		const h = makeHarness();
		await connectBot(h);
		await startThree(h);
		h.send(userMessage({chatId: 3, text: '/status'}));
		h.send(userMessage({chatId: 3, text: '/stop'}));
		await flush();
		expect(h.sentMessages.map(m => m.text)).toEqual([expect.stringContaining('Run: idle\nQueued messages: 1'), 'Stopped.']);
		h.releaseGate('job a');
		await flush();
		expect(started(h)).toEqual(['job a', 'job b', 'job d']);
	});

	it('frees the slots of runs from a previous connection', async () => {
		const h = makeHarness();
		await connectBot(h);
		await startThree(h);
		h.bot.disconnect();
		await connectBot(h);
		for (const job of ['job a', 'job b']) h.releaseGate(job);
		await flush();
		h.send(userMessage({chatId: 5, text: 'after reconnect'}));
		await flush();
		expect(started(h)).toEqual(['job a', 'job b', 'after reconnect']);
	});
});

// ---------------------------------------------------------------------------
// Spend cap and turn limit
// ---------------------------------------------------------------------------

describe('TelegramBotService run limits', () => {
	it('passes no budget by default and the configured one when set', async () => {
		const unlimited = makeHarness();
		await connectBot(unlimited);
		unlimited.send(userMessage());
		await flush();
		expect(unlimited.inlineChatCalls[0]?.maxBudgetUsd).toBeUndefined();
		await unlimited.stop();

		const capped = makeHarness({maxBudgetUsd: 0.5});
		await connectBot(capped);
		capped.send(userMessage());
		await flush();
		expect(capped.inlineChatCalls[0]?.maxBudgetUsd).toBe(0.5);
	});

	it.each([
		['error_max_budget_usd', 'spend limit'],
		['error_max_turns', 'turn limit'],
	])('explains a %s result, whether the run returns or throws', async (subtype, wording) => {
		const h = makeHarness({maxBudgetUsd: 0.5});
		await connectBot(h);
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		h.onEvents([{type: 'result', subtype, is_error: true, session_id: 's1'}]);
		h.onReply(() => ({content: 'partial', sessionId: 's1'}));
		h.send(userMessage());
		await flush();
		expect(h.sentMessages.map(m => m.text)).toEqual(['partial', expect.stringContaining(wording)]);

		h.onReply(() => {
			throw new Error('Claude Code returned an error result');
		});
		h.send(userMessage());
		await flush();
		expect(h.sentMessages).toHaveLength(3);
		expect(h.sentMessages[2]?.text).toContain(wording);
		expect(h.sentMessages[2]?.text).not.toContain('Error:');
		errorSpy.mockRestore();
	});
});

describe('TelegramBotService spend', () => {
	it('/cost answers with today and the last 7 days, without running the model', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.send(userMessage({text: '/cost'}));
		await flush();

		expect(h.inlineChatCalls).toHaveLength(0);
		expect(h.sentMessages.map(m => m.text)).toEqual([
			'Today: $0.50 (2 runs)\nLast 7 days: $4.00 (9 runs, 1 without a known cost)',
		]);
	});

	it('/help lists /cost, and runs are filed under telegram', async () => {
		const h = makeHarness();
		await connectBot(h);
		h.send(userMessage({text: '/help'}));
		h.send(userMessage({text: 'hello'}));
		await flush();

		expect(h.sentMessages[0]?.text).toContain('/cost');
		expect(h.inlineChatCalls[0]?.surface).toBe('telegram');
	});
});
