import {describe, it, expect} from 'vitest';
import {Session} from '../src/session';
import type {AgentService, SessionConfig, SessionEvent, SessionEvents} from '../src/agentService';

// The CLI emits one `assistant` message per content block, sharing message.id, with non-final
// usage; these tests replay that shape through the real Session.

function runSession(messages: unknown[], options: {config?: SessionConfig; maxBudgetUsd?: number; throwAfter?: Error; cliVersion?: string; baseline?: number} = {}) {
	const events: SessionEvent[] = [];
	const queries: SessionConfig[] = [];
	const service = {
		cachedCliVersion: options.cliVersion,
		createQuery: ({queryOptions}: {queryOptions: SessionConfig}) => {
			queries.push(queryOptions);
			return {
				interrupt: async () => {},
				async *[Symbol.asyncIterator]() {
					yield* messages;
					if (options.throwAfter) throw options.throwAfter;
				},
			};
		},
	} as unknown as AgentService;
	const session = new Session(service, options.config ?? {}, e => events.push(e), options.baseline);
	const done = session.send({prompt: 'go', maxBudgetUsd: options.maxBudgetUsd});
	const of = <T extends keyof SessionEvents>(type: T) =>
		events.filter(e => e.type === type).map(e => e.data as SessionEvents[T]);
	return {session, events, queries, done, of};
}

const assistant = (id: string, block: unknown, usage = {input_tokens: 100, output_tokens: 1}, parent: string | null = null) => ({
	type: 'assistant',
	parent_tool_use_id: parent,
	message: {id, model: parent ? 'sub-model' : 'main-model', content: [block], usage},
});
const text = (value: string) => ({type: 'text', text: value});
const toolUse = (id: string) => ({type: 'tool_use', id, name: 'Read', input: {}});
const stream = (event: unknown, parent: string | null = null) => ({type: 'stream_event', parent_tool_use_id: parent, event});
const delta = (value: string, parent: string | null = null) => stream({type: 'content_block_delta', delta: {type: 'text_delta', text: value}}, parent);
const textStart = stream({type: 'content_block_start', content_block: {type: 'text', text: ''}});

describe('one assistant message per content block', () => {
	it('counts a turn and its usage once per message id', async () => {
		const run = runSession([
			assistant('m1', {type: 'thinking', thinking: 'hm'}),
			assistant('m1', text('a')),
			assistant('m1', toolUse('t1')),
			assistant('m2', text('b'), {input_tokens: 200, output_tokens: 5}),
		]);
		await run.done;

		expect(run.of('assistant.turn_start')).toHaveLength(2);
		const usage = run.of('assistant.usage');
		expect(usage.reduce((sum, u) => sum + u.inputTokens, 0)).toBe(300);
		expect(usage.reduce((sum, u) => sum + u.outputTokens, 0)).toBe(6);
	});

	it('takes the final output tokens from the stream when partial messages are on', async () => {
		const run = runSession([
			stream({type: 'message_start', message: {id: 'm1'}}),
			assistant('m1', text('a')),
			stream({type: 'message_delta', usage: {output_tokens: 40}}),
		], {config: {includePartialMessages: true}});
		await run.done;

		expect(run.of('assistant.usage').reduce((sum, u) => sum + u.outputTokens, 0)).toBe(40);
	});

	it('keeps the text before a tool call', async () => {
		const run = runSession([
			assistant('m1', text('Looking.')),
			assistant('m1', toolUse('t1')),
			assistant('m2', text('Found it.')),
		]);
		await run.done;

		expect(run.of('assistant.message')[1]!.content).toBe('Looking.\n\nFound it.');
		expect(run.of('assistant.message_delta').map(d => d.deltaContent).join('')).toBe('Looking.\n\nFound it.');
	});

	it('streams the same text it reconciles to', async () => {
		const run = runSession([
			textStart, delta('Look'), delta('ing.'), assistant('m1', text('Looking.')),
			textStart, delta('Found it.'), assistant('m2', text('Found it.')),
		], {config: {includePartialMessages: true}});
		await run.done;

		expect(run.of('assistant.message_delta').map(d => d.deltaContent).join('')).toBe('Looking.\n\nFound it.');
		expect(run.of('assistant.message')[1]!.content).toBe('Looking.\n\nFound it.');
	});

	it('keeps subagent messages out of turns and chat text, but shows their tool calls', async () => {
		const run = runSession([
			assistant('m1', text('Delegating.')),
			assistant('s1', toolUse('sub-tool'), {input_tokens: 10, output_tokens: 2}, 'task-1'),
			delta('inner', 'task-1'),
			assistant('s2', text('inner answer'), {input_tokens: 10, output_tokens: 2}, 'task-1'),
		], {config: {includePartialMessages: true}});
		await run.done;

		expect(run.of('assistant.turn_start')).toHaveLength(1);
		expect(run.of('assistant.message_delta')).toEqual([]);
		expect(run.of('assistant.message').map(m => m.content)).toEqual(['Delegating.']);
		expect(run.of('tool.execution_start').map(t => t.toolCallId)).toEqual(['sub-tool']);
		// Subagent spend is still real spend, and must not rename the run's model.
		expect(run.of('assistant.usage').reduce((sum, u) => sum + u.inputTokens, 0)).toBe(120);
		expect(run.of('assistant.usage').filter(u => u.model === 'sub-model')).toEqual([]);
	});
});

const result = (subtype: string, extra: Record<string, unknown> = {}) => ({
	type: 'result', subtype, is_error: subtype !== 'success', num_turns: 3, total_cost_usd: 0.2, ...extra,
});

describe('run limits reported by the SDK', () => {
	it('passes the cost limit to the query, and only when set', async () => {
		const limited = runSession([], {maxBudgetUsd: 0.5});
		const unlimited = runSession([], {maxBudgetUsd: 0});
		await Promise.all([limited.done, unlimited.done]);

		expect(limited.queries[0]!.maxBudgetUsd).toBe(0.5);
		expect(unlimited.queries[0]).not.toHaveProperty('maxBudgetUsd');
	});

	it.each([
		['error_max_budget_usd', 'budget', /cost limit of \$0\.5/],
		['error_max_turns', 'turns', /turn limit/],
	])('reports %s once, even when the SDK also throws', async (subtype, limit, message) => {
		const run = runSession([result(subtype)], {maxBudgetUsd: 0.5, throwAfter: new Error(`Claude Code returned an error result: ${subtype}`)});
		await expect(run.done).resolves.toBeUndefined();

		const errors = run.of('session.error');
		expect(errors).toHaveLength(1);
		expect(errors[0]!.limit).toBe(limit);
		expect(errors[0]!.error).toMatch(message);
		expect(run.of('assistant.run_result')[0]!.limit).toBe(limit);
	});

	it.each([undefined, new Error('Claude Code returned an error result')])('reports a stopped run as ended, not failed (then throws: %s)', async (throwAfter) => {
		const run = runSession([assistant('m1', text('a')), result('error_during_execution')], {throwAfter});
		run.session.on('assistant.turn_start', () => void run.session.abort());
		await run.done;

		expect(run.of('session.error')).toHaveLength(0);
		expect(run.of('session.idle')).toEqual([{stopped: true}]);
	});

	it('marks a cost that cannot be told apart from the conversation total', async () => {
		const unknown = runSession([result('success')], {config: {resume: 'old'}, cliVersion: '2.1.300'});
		const seeded = runSession([result('success')], {config: {resume: 'old'}, cliVersion: '2.1.300', baseline: 0.1});
		const fresh = runSession([result('success')], {cliVersion: '2.1.300'});
		await Promise.all([unknown.done, seeded.done, fresh.done]);

		expect(unknown.of('assistant.run_result')[0]!.costUnknown).toBe(true);
		expect(seeded.of('assistant.run_result')[0]!.costUnknown).toBeUndefined();
		expect(fresh.of('assistant.run_result')[0]!.costUnknown).toBeUndefined();
	});
});
