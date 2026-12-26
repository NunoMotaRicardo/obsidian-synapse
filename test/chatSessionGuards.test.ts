import {describe, it, expect, vi, beforeEach} from 'vitest';
import * as obsidian from 'obsidian';
import type {App} from 'obsidian';
import {createMockApp} from './setup';
import {SynapseView} from '../src/synapseView';
import {Session} from '../src/session';
import type {AgentService, SessionConfig, SessionEvent} from '../src/agentService';
import type SynapsePlugin from '../src/main';

// Races between a conversation's run and the user moving on to another one. These drive the
// real SynapseView/sidebar/Session with the DOM-facing methods stubbed out.

const h = vi.hoisted(() => ({
	approvals: [] as {request: Record<string, unknown>; resolve: (outcome: unknown) => void}[],
	materialize: vi.fn(async () => new Map<unknown, string>()),
	persist: vi.fn(async () => {}),
	notices: [] as string[],
}));


vi.mock('../src/modals/toolApprovalModal', () => ({
	ToolApprovalModal: class {
		promise: Promise<unknown>;
		constructor(_app: unknown, request: Record<string, unknown>) {
			this.promise = new Promise(resolve => h.approvals.push({request, resolve}));
		}
		open() {}
	},
}));
vi.mock('../src/view/sessionConfig', async importOriginal => ({
	...await importOriginal<Record<string, unknown>>(),
	materializeBlobAttachments: h.materialize,
}));
vi.mock('../src/configWriter', async importOriginal => ({
	...await importOriginal<Record<string, unknown>>(),
	persistToolApprovalRules: h.persist,
}));

function deferred<T = void>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
	return {promise, resolve, reject};
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

interface FakeQuery {
	prompt: string;
	options: SessionConfig;
	push(message: unknown): void;
	end(): void;
	fail(error: Error): void;
	interrupt: ReturnType<typeof vi.fn>;
}

function createService() {
	const queries: FakeQuery[] = [];
	const service = {
		cachedCliVersion: undefined,
		createQuery: ({prompt: input, queryOptions}: {prompt: unknown; queryOptions: SessionConfig}) => {
			// The first message written to the run's input stream.
			const prompt = (input as {queue: {message: {content: string}}[]}).queue[0]!.message.content;
			const inbox: {message?: unknown; error?: Error; done?: boolean}[] = [];
			let wake = () => {};
			const put = (item: {message?: unknown; error?: Error; done?: boolean}) => { inbox.push(item); wake(); };
			const query: FakeQuery = {
				prompt,
				options: queryOptions,
				push: message => put({message}),
				end: () => put({done: true}),
				fail: error => put({error}),
				interrupt: vi.fn(async () => {}),
			};
			queries.push(query);
			return {
				interrupt: query.interrupt,
				async *[Symbol.asyncIterator]() {
					for (;;) {
						while (inbox.length === 0) await new Promise<void>(resolve => { wake = resolve; });
						const item = inbox.shift()!;
						if (item.error) throw item.error;
						if (item.done) return;
						yield item.message;
					}
				},
			};
		},
	};
	return {service: service as unknown as AgentService, queries};
}

function createHarness() {
	const {service, queries} = createService();
	const sessions: Session[] = [];
	const createSession = vi.fn(async (config: SessionConfig, onEvent?: (e: SessionEvent) => void, cost?: number) => {
		const session = new Session(service, config, onEvent, cost);
		sessions.push(session);
		return session;
	});
	const plugin = {
		settings: {
			toolApproval: 'ask',
			featureAgents: {},
			reasoningEffort: '',
			autoIncludeNoteImages: false,
			maxNoteImages: 3,
			loopTurnThreshold: 0,
			loopTokenThreshold: 0,
			loopCostThresholdUsd: 0,
		},
		saveSettings: vi.fn(async () => {}),
		agentService: {createSession, getSessionMessages: vi.fn(async () => []), deleteSession: vi.fn()},
	} as unknown as SynapsePlugin;

	const view = new SynapseView({} as never, plugin);
	const app = createMockApp() as unknown as App;
	(view as unknown as {app: App}).app = app;
	view.inputEl = {value: '', setCssProps: vi.fn()} as unknown as HTMLTextAreaElement;
	view.chatContainer = {empty: vi.fn()} as unknown as HTMLElement;

	const stub = (target: object, names: string[]) => {
		for (const name of names) {
			vi.spyOn(target as Record<string, () => unknown>, name).mockImplementation(() => undefined);
		}
	};
	stub(view.renderer, ['addUserMessage', 'addAssistantPlaceholder', 'updateSendButton', 'addInfoMessage',
		'finalizeStreamingMessage', 'renderWelcome', 'renderTaskPanel', 'syncReasoningContent', 'finalizeReasoning',
		'appendDelta', 'appendReasoningDelta', 'addToolCallBlock', 'completeToolCallBlock']);
	// As the real one does, so a stopped conversation accepts the next message.
	const finalize = vi.spyOn(view.renderer, 'finalizeStreamingMessage').mockImplementation(() => { view.isStreaming = false; });
	const addInfo = vi.spyOn(view.renderer, 'addInfoMessage');
	const taskPanel = vi.spyOn(view.renderer, 'renderTaskPanel');
	vi.spyOn(view.renderer, 'renderMessageBubble').mockResolvedValue(undefined);
	vi.spyOn(view.renderer, 'updateStreamingRender').mockResolvedValue(undefined);
	stub(view.configToolbar, ['updateContextIndicator', 'updateSourcesButton', 'updateCwdButton', 'selectAgent', 'setModel']);
	stub(view.inputArea, ['renderAttachments', 'renderScopeBar', 'updateStateLine']);
	stub(view.sidebar, ['renderSessionList']);
	stub(view, ['updateConfigUI', 'refreshComposerState', 'updateMastheadKicker', 'forceScrollToBottom', 'applyConversationContext']);

	const send = (text: string) => {
		view.inputEl.value = text;
		return view.handleSend();
	};
	const init = (query: FakeQuery, id: string) => query.push({type: 'system', subtype: 'init', session_id: id});
	/** An existing conversation with an id, idle in the foreground. */
	const startConversation = async (id: string) => {
		const sending = send('first');
		await tick();
		const query = queries[queries.length - 1]!;
		init(query, id);
		query.end();
		await sending;
		view.isStreaming = false;
	};

	return {view, plugin, queries, sessions, createSession, send, init, startConversation, finalize, addInfo, taskPanel, notices: h.notices};
}

const canUse = (view: SynapseView) => view.buildSessionConfig({}).canUseTool!;
const askOptions = (extra: Record<string, unknown> = {}) => ({
	signal: new AbortController().signal,
	toolUseID: 't1',
	suggestions: [{type: 'addRules', behavior: 'allow', destination: 'session', rules: [{toolName: 'Read', ruleContent: '/x/**'}]}],
	...extra,
}) as never;
const allow = {result: {behavior: 'allow', updatedInput: {}}, persistRules: []};

beforeEach(() => {
	vi.spyOn(obsidian, 'Notice').mockImplementation(function (message: unknown) { h.notices.push(String(message)); });
	h.approvals.length = 0;
	h.notices.length = 0;
	h.materialize.mockReset().mockImplementation(async () => new Map());
	h.persist.mockClear();
});

describe('config rebuild of a conversation that has not sent yet', () => {
	it('keeps resuming the opened conversation', async () => {
		const {view, createSession} = createHarness();
		view.currentSession = await createSession({resume: 'old-conversation'});
		view.currentSessionId = 'old-conversation';
		view.configDirty = true;

		await view.ensureSession();

		expect(createSession.mock.calls[1]![0].resume).toBe('old-conversation');
		expect(view.currentSessionId).toBe('old-conversation');
	});
});

describe('tool approvals belong to the conversation that asked', () => {
	it('grants to the asking conversation when another one is in front by the time of the click', async () => {
		const {view, sessions, startConversation} = createHarness();
		await startConversation('a');
		const ask = canUse(view);
		const grantsA = view.sessionToolGrants;
		const applyA = vi.spyOn(sessions[0]!, 'applyToolGrants');
		const pending = ask('Read', {}, askOptions());

		view.newConversation();
		await view.ensureSession();
		const applyB = vi.spyOn(sessions[1]!, 'applyToolGrants');
		h.approvals[0]!.resolve(allow);
		await pending;

		expect([...grantsA]).toEqual(['Read(/x/**)']);
		expect([...view.sessionToolGrants]).toEqual([]);
		expect(applyA).toHaveBeenCalledWith(grantsA);
		expect(applyB).not.toHaveBeenCalled();
		expect(view.activeSessions.get('a')!.sessionToolGrants).toBe(grantsA);
	});

	it('names the asking conversation only when it is not in front', async () => {
		const {view, startConversation} = createHarness();
		await startConversation('a');
		view.sessionNames['a'] = '[chat] Chat: tidy notes';
		const ask = canUse(view);

		void ask('Read', {}, askOptions());
		view.newConversation();
		void ask('Read', {}, askOptions());

		expect(h.approvals[0]!.request.otherConversation).toBeUndefined();
		expect(h.approvals[1]!.request.otherConversation).toEqual({name: 'Chat: tidy notes'});
	});

	it('hands the abort signal to the modal and drops an approval that lands after it', async () => {
		const {view} = createHarness();
		const controller = new AbortController();
		const pending = canUse(view)('Read', {}, askOptions({signal: controller.signal}));
		expect(h.approvals[0]!.request.signal).toBe(controller.signal);

		controller.abort();
		h.approvals[0]!.resolve({...allow, persistRules: ['Read(/x/**)']});

		expect((await pending)!.behavior).toBe('deny');
		expect(h.persist).not.toHaveBeenCalled();
		expect(view.sessionToolGrants.size).toBe(0);
	});
});

describe('saved permission rules', () => {
	it('gives every chat turn the app, which is what applies the plugin settings.json', async () => {
		const sendSpy = vi.spyOn(Session.prototype, 'send');
		try {
			const {view, startConversation} = createHarness();
			await startConversation('a');
			expect(sendSpy).toHaveBeenCalledTimes(1);
			expect(sendSpy.mock.calls[0]![0].app).toBe((view as unknown as {app: App}).app);
		} finally {
			sendSpy.mockRestore();
		}
	});
});

describe('send() while the user moves on', () => {
	it('does not send into a conversation opened during session setup', async () => {
		const {view, createSession, queries, send} = createHarness();
		const gate = deferred();
		const real = createSession.getMockImplementation()!;
		createSession.mockImplementationOnce(async (...args) => { await gate.promise; return real(...args); });

		const sending = send('for the first conversation');
		await tick();
		view.newConversation();
		gate.resolve();
		await sending;

		expect(queries).toHaveLength(0);
		expect(view.currentSession).toBeNull();
		expect(view.inputEl.value).toBe('for the first conversation');
	});

	it('sends on the original session when an existing conversation is switched away from before the send', async () => {
		const {view, sessions, queries, send, startConversation} = createHarness();
		await startConversation('a');
		const gate = deferred<Map<unknown, string>>();
		h.materialize.mockImplementationOnce(() => gate.promise);

		const sending = send('second');
		await tick();
		view.newConversation();
		await view.ensureSession();
		const sendB = vi.spyOn(sessions[1]!, 'send');
		gate.resolve(new Map());
		await tick();
		queries[1]!.end();
		await sending;

		expect(queries[1]!.options.resume).toBe('a');
		expect(queries[1]!.prompt).toContain('second');
		expect(sendB).not.toHaveBeenCalled();
	});

	it('leaves the other conversation alone when the send fails after a switch', async () => {
		const {view, queries, createSession, send, startConversation, finalize, addInfo} = createHarness();
		await startConversation('a');
		const sending = send('second');
		await tick();
		view.newConversation();
		addInfo.mockClear();
		finalize.mockClear();

		queries[1]!.fail(new Error('Session not found'));
		await sending;

		expect(createSession).toHaveBeenCalledTimes(1);
		expect(queries).toHaveLength(2);
		expect(addInfo).not.toHaveBeenCalled();
		expect(finalize).not.toHaveBeenCalled();
	});

	it('handles each event once after retrying a stale session', async () => {
		const {view, queries, send, startConversation} = createHarness();
		await startConversation('a');
		const sending = send('second');
		await tick();
		queries[1]!.fail(new Error('Session not found'));
		await tick();
		const handle = vi.spyOn(view, 'handleSessionEvent');
		queries[2]!.end();
		await sending;

		expect(handle.mock.calls.filter(([e]) => e.type === 'session.idle')).toHaveLength(1);
	});
});

describe('leaving a conversation before its id arrives', () => {
	for (const [label, leave] of [
		['New conversation', (view: SynapseView) => view.newConversation()],
		['opening another conversation', (view: SynapseView) => view.sidebar.selectSession('other')],
	] as const) {
		it(`${label} stops the run and stops listening`, async () => {
			const {view, queries, sessions, send} = createHarness();
			const sending = send('hello');
			await tick();
			const first = sessions[0]!;
			const disconnect = vi.spyOn(first, 'disconnect');

			await leave(view);
			await tick();
			queries[0]!.end();
			await sending;

			expect(disconnect).toHaveBeenCalled();
			expect(queries[0]!.interrupt).toHaveBeenCalled();
			expect(view.currentSession).not.toBe(first);
		});
	}

	it('does not buffer a background session\'s events into the next session', async () => {
		const {view, createSession, send, queries, init, startConversation} = createHarness();
		await startConversation('a');
		const sending = send('second');
		await tick();
		view.newConversation();
		const gate = deferred();
		const real = createSession.getMockImplementation()!;
		createSession.mockImplementationOnce(async (...args) => { await gate.promise; return real(...args); });
		const building = view.ensureSession();
		await tick();

		init(queries[1]!, 'a-forked');
		await tick();
		gate.resolve();
		await building;

		expect(view.currentSessionId).toBeNull();
		queries[1]!.end();
		await sending;
	});
});

describe('Stop before the query starts', () => {
	it('does not send when pressed during session setup', async () => {
		const {view, createSession, queries, send} = createHarness();
		const gate = deferred();
		const real = createSession.getMockImplementation()!;
		createSession.mockImplementationOnce(async (...args) => { await gate.promise; return real(...args); });

		const sending = send('hello');
		await tick();
		await view.handleAbort();
		gate.resolve();
		await sending;

		expect(queries).toHaveLength(0);
	});

	it('does not send when pressed while attachments are written', async () => {
		const {view, queries, send, startConversation} = createHarness();
		await startConversation('a');
		const gate = deferred<Map<unknown, string>>();
		h.materialize.mockImplementationOnce(() => gate.promise);

		const sending = send('second');
		await tick();
		await view.handleAbort();
		gate.resolve(new Map());
		await sending;

		expect(queries).toHaveLength(1);
	});

	it('keeps the history when stopped during a rebuild and sent again', async () => {
		const {view, createSession, queries, send, startConversation} = createHarness();
		await startConversation('a');
		view.configDirty = true;
		const gate = deferred();
		const real = createSession.getMockImplementation()!;
		createSession.mockImplementationOnce(async (...args) => { await gate.promise; return real(...args); });

		const stopped = send('second');
		await tick();
		await view.handleAbort();
		const resent = send('third');
		await tick();
		gate.resolve();
		await tick();
		queries[1]!.end();
		await Promise.all([stopped, resent]);

		expect(queries).toHaveLength(2);
		expect(queries[1]!.prompt).toContain('third');
		expect(queries[1]!.options.resume).toBe('a');
	});
});

describe('Session: Stop followed by a quick resend', () => {
	it('leaves the new run stoppable and unaffected by the old one ending', async () => {
		const {service, queries} = createService();
		const session = new Session(service, {});
		const idle = vi.fn();
		const errors = vi.fn();
		session.on('session.idle', idle);
		session.on('session.error', errors);

		const first = session.send({prompt: 'one'});
		await session.abort();
		const second = session.send({prompt: 'two'});
		queries[0]!.push({type: 'result', is_error: true, result: 'interrupted', session_id: 's'});
		queries[0]!.end();
		await first;

		expect(idle).not.toHaveBeenCalled();
		expect(errors).not.toHaveBeenCalled();
		await session.abort();
		expect(queries[1]!.interrupt).toHaveBeenCalled();
		queries[1]!.fail(new Error('error result'));
		await expect(second).resolves.toBeUndefined();
	});
});

describe('restoring a streaming background conversation', () => {
	it('brings back its reasoning and plan', async () => {
		const {view, queries, send, startConversation, taskPanel} = createHarness();
		await startConversation('a');
		const sending = send('second');
		await tick();
		view.streamingReasoning = 'thinking it over';
		view.taskPlanTracker.currentTodos = [{content: 'step', status: 'pending', activeForm: 'stepping'}];
		view.newConversation();

		await view.sidebar.selectSession('a');

		expect(view.streamingReasoning).toBe('thinking it over');
		expect(taskPanel).toHaveBeenCalledWith([{content: 'step', status: 'pending', activeForm: 'stepping'}]);
		queries[1]!.end();
		await sending;
	});
});

describe('run limits follow the conversation', () => {
	const turn = (id: string, parent: string | null = null) => ({
		type: 'assistant', parent_tool_use_id: parent,
		message: {id, model: 'm', content: [], usage: {input_tokens: 10, output_tokens: 1}},
	});

	/** A conversation with a run in progress and one turn done. */
	const startRun = async (harness: ReturnType<typeof createHarness>, id: string) => {
		await harness.startConversation(id);
		const sending = harness.send('work');
		await tick();
		const query = harness.queries[harness.queries.length - 1]!;
		query.push(turn(`${id}-1`));
		await tick();
		return {query, sending};
	};

	const limitMessages = (addInfo: {mock: {calls: unknown[][]}}) =>
		addInfo.mock.calls.filter(c => String(c[0]).includes('turn limit of'));

	it('stops a hidden run that goes over the turn limit, keeping its text', async () => {
		const harness = createHarness();
		harness.plugin.settings.loopTurnThreshold = 2;
		const {query} = await startRun(harness, 'a');
		query.push({type: 'assistant', parent_tool_use_id: null, message: {id: 'a-1', content: [{type: 'text', text: 'partial'}]}});
		await tick();

		harness.view.newConversation();
		const bg = harness.view.activeSessions.get('a')!;
		query.push(turn('a-2'));
		await tick();
		expect(query.interrupt).not.toHaveBeenCalled();
		query.push(turn('a-3'));
		await tick();

		expect(query.interrupt).toHaveBeenCalledOnce();
		expect(bg.isStreaming).toBe(false);
		expect(bg.messages.map(m => m.content)).toContain('partial');
		expect(bg.messages.filter(m => m.content.includes('turn limit of'))).toHaveLength(1);

		// The CLI's error result after an interrupt is not a second message.
		query.push({type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 3});
		query.end();
		await tick();
		expect(bg.messages.filter(m => m.content.startsWith('Error:'))).toEqual([]);
	});

	it('keeps counting after the conversation comes back to the front', async () => {
		const harness = createHarness();
		harness.plugin.settings.loopTurnThreshold = 2;
		const {query} = await startRun(harness, 'a');

		harness.view.newConversation();
		query.push(turn('a-2'));
		await tick();
		await harness.view.sidebar.selectSession('a');
		query.push(turn('a-3'));
		await tick();

		expect(query.interrupt).toHaveBeenCalledOnce();
		expect(limitMessages(harness.addInfo)).toHaveLength(1);
	});

	it('gives another conversation its own counters', async () => {
		const harness = createHarness();
		harness.plugin.settings.loopTurnThreshold = 2;
		const {query: a} = await startRun(harness, 'a');
		harness.view.newConversation();
		const {query: b} = await startRun(harness, 'b');
		b.push(turn('b-2'));
		await tick();

		expect(a.interrupt).not.toHaveBeenCalled();
		expect(b.interrupt).not.toHaveBeenCalled();
	});

	it('reads the cost limit when the message is sent', async () => {
		const harness = createHarness();
		await harness.startConversation('a');
		expect(harness.queries[0]!.options).not.toHaveProperty('maxBudgetUsd');

		harness.plugin.settings.loopCostThresholdUsd = 0.25;
		void harness.send('again');
		await tick();

		expect(harness.queries[1]!.options.maxBudgetUsd).toBe(0.25);
		expect(harness.createSession).toHaveBeenCalledOnce();
	});

	it('shows one message when the cost limit ends the run', async () => {
		const harness = createHarness();
		harness.plugin.settings.loopCostThresholdUsd = 0.25;
		const {query, sending} = await startRun(harness, 'a');
		harness.addInfo.mockClear();
		query.push({type: 'result', subtype: 'error_max_budget_usd', is_error: true, num_turns: 2, total_cost_usd: 0.3});
		query.fail(new Error('Claude Code returned an error result: error_max_budget_usd'));
		await sending;

		expect(harness.addInfo).toHaveBeenCalledOnce();
		expect(String(harness.addInfo.mock.calls[0]![0])).toMatch(/cost limit of \$0\.25/);
	});
});

describe('notice when a hidden conversation ends', () => {
	const ok = {type: 'result', subtype: 'success', is_error: false, num_turns: 1, total_cost_usd: 0.0123};

	const hiddenRun = async (settings: Record<string, unknown> = {}) => {
		const harness = createHarness();
		Object.assign(harness.plugin.settings, settings);
		void harness.send('work');
		await tick();
		const query = harness.queries[0]!;
		harness.init(query, 'a');
		await tick();
		harness.view.sessionNames['a'] = '[chat] Chat: tidy my notes';
		harness.view.newConversation();
		harness.notices.length = 0;
		return {...harness, query};
	};

	it('names it once, with the cost', async () => {
		const {query, notices} = await hiddenRun();
		query.push(ok);
		query.end();
		await tick();

		expect(notices).toEqual(['Claude Synapse: "Chat: tidy my notes" finished ($0.0123).']);
	});

	it('says when it failed, once', async () => {
		const {query, notices} = await hiddenRun();
		query.push({type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 1});
		query.fail(new Error('boom'));
		await tick();

		expect(notices).toEqual(['Claude Synapse: "Chat: tidy my notes" failed.']);
	});

	it('says when a limit stopped it', async () => {
		const {query, notices} = await hiddenRun({loopTokenThreshold: 5});
		query.push({type: 'assistant', parent_tool_use_id: null, message: {id: 'x', content: [], usage: {input_tokens: 10, output_tokens: 1}}});
		query.push(ok);
		query.end();
		await tick();

		expect(notices).toEqual(['Claude Synapse: "Chat: tidy my notes" stopped at a run limit.']);
	});

	it('can be turned off', async () => {
		const {query, notices} = await hiddenRun({backgroundRunNotice: false});
		query.push(ok);
		query.end();
		await tick();

		expect(notices).toEqual([]);
	});

	it('stays quiet about a run the user stopped', async () => {
		const harness = createHarness();
		await harness.startConversation('a');
		void harness.send('work');
		await tick();
		const query = harness.queries[1]!;
		const interrupted = deferred();
		query.interrupt.mockReturnValue(interrupted.promise);
		const stopping = harness.view.handleAbort();
		harness.view.newConversation();
		harness.notices.length = 0;
		interrupted.resolve();
		await stopping;
		query.end();
		await tick();

		expect(harness.notices).toEqual([]);
	});
});

describe('where a conversation is filed', () => {
	it('follows it to the background and back', async () => {
		const {view, sessions, startConversation} = createHarness();
		await startConversation('a');
		expect(sessions[0]!.surface).toBe('chat');

		view.newConversation();
		expect(sessions[0]!.surface).toBe('background');

		await view.sidebar.selectSession('a');
		expect(sessions[0]!.surface).toBe('chat');
	});
});

describe('messages sent while Claude works', () => {
	/** A conversation with a run in progress and a composer that records its chips. */
	const working = async () => {
		const harness = createHarness();
		await harness.startConversation('a');
		const sending = harness.send('second');
		await tick();
		const query = harness.queries[harness.queries.length - 1]!;
		return {...harness, query, sending};
	};
	const finish = async ({query, sending}: {query: FakeQuery; sending: Promise<void>}) => {
		query.end();
		await sending;
	};

	it('sends the composer text into the run and empties the composer', async () => {
		const run = await working();
		await run.send('also this');

		expect(run.queries).toHaveLength(2);
		expect(run.view.currentSession!.pendingSteers.map(m => m.content)).toEqual(['also this']);
		expect(run.view.inputEl.value).toBe('');
		await finish(run);
	});

	it('returns an unread message to the composer', async () => {
		const run = await working();
		await run.send('never read');
		await finish(run);

		expect(run.view.inputEl.value).toBe('never read');
	});

	it('keeps a message with an attachment the run cannot read', async () => {
		const run = await working();
		const attachment = {type: 'file' as const, name: 'x.txt', path: '/elsewhere/x.txt', absolutePath: true};
		run.view.attachments = [attachment];
		await run.send('read this');

		expect(run.view.currentSession!.pendingSteers).toEqual([]);
		expect(run.view.inputEl.value).toBe('read this');
		expect(run.view.attachments).toEqual([attachment]);
		expect(run.notices.join()).toContain('outside the working folder');
		await finish(run);
	});
});
