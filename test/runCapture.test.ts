import {describe, it, expect, vi, beforeEach} from 'vitest';
import {AgentService} from '../src/agentService';
import type {RunEntry, RunLedger} from '../src/runLedger';

// Every SDK query goes through AgentService, so that is where finished runs are recorded.

const sdk = vi.hoisted(() => ({messages: [] as unknown[], error: undefined as Error | undefined}));

vi.mock('@anthropic-ai/claude-agent-sdk', async importOriginal => ({
	...await importOriginal<Record<string, unknown>>(),
	query: () => {
		const messages = [...sdk.messages];
		const error = sdk.error;
		return {
			interrupt: async () => {},
			async *[Symbol.asyncIterator]() {
				yield* messages;
				if (error) throw error;
			},
		};
	},
}));
vi.mock('../src/runtimeManager', async importOriginal => ({
	...await importOriginal<Record<string, unknown>>(),
	getCliVersion: async () => ({version: '2.1.300'}),
}));

const init = {type: 'system', subtype: 'init', session_id: 's1', model: 'claude-test'};
const result = (extra: Record<string, unknown> = {}) => ({
	type: 'result', subtype: 'success', is_error: false, session_id: 's1', num_turns: 2, total_cost_usd: 0.5,
	usage: {input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40},
	...extra,
});

let entries: RunEntry[];
let previous: number | undefined;
let service: AgentService;

beforeEach(async () => {
	sdk.messages = [init, result()];
	sdk.error = undefined;
	entries = [];
	previous = undefined;
	const ledger = {
		append: async (build: RunEntry | ((p?: number) => RunEntry)) => {
			entries.push(typeof build === 'function' ? build(previous) : build);
		},
	} as unknown as RunLedger;
	service = new AgentService({claudeLocation: process.execPath, runLedger: ledger});
	await service.ensureConnected();
});

const drain = async (stream: AsyncIterable<unknown>) => {
	const iterator = stream[Symbol.asyncIterator]();
	while (!(await iterator.next()).done) { /* consume */ }
};

describe('run capture', () => {
	it('records a chat run once, without any text', async () => {
		sdk.messages = [init, {type: 'assistant', message: {content: [{type: 'text', text: 'secret reply'}]}}, result()];
		await drain(service.createQuery({prompt: 'secret prompt', queryOptions: {cwd: '/secret/dir'}}));

		expect(entries).toEqual([{
			ts: expect.any(String) as string, surface: 'chat', status: 'success', model: 'claude-test', sessionId: 's1',
			costUsd: 0.5, sessionTotalUsd: 0.5, turns: 2,
			inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40,
		}]);
		expect(JSON.stringify(entries)).not.toContain('secret');
	});

	it('records one entry for a run that ends in two results', async () => {
		sdk.messages = [init, result({num_turns: 1, total_cost_usd: 0.2}), result()];
		await drain(service.createQuery({prompt: 'p', queryOptions: {}}));

		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({
			costUsd: 0.5, turns: 3,
			inputTokens: 20, outputTokens: 40, cacheReadTokens: 60, cacheWriteTokens: 80,
		});
	});

	it('reads the surface when the run ends', async () => {
		let surface: 'chat' | 'background' = 'chat';
		const stream = service.createQuery({prompt: 'p', queryOptions: {}, surface: () => surface});
		surface = 'background';
		await drain(stream);

		expect(entries[0]!.surface).toBe('background');
	});

	it('labels one-shot calls, and records each once', async () => {
		await service.inlineChat({prompt: 'p'});
		await service.inlineChat({prompt: 'p', surface: 'telegram'});
		await service.chat({prompt: 'p'});

		expect(entries.map(e => e.surface)).toEqual(['editor', 'telegram', 'chat']);
	});

	it('records this run only for a resumed session', async () => {
		previous = 0.2;
		await drain(service.createQuery({prompt: 'p', queryOptions: {resume: 's1'}}));

		expect(entries[0]!.costUsd).toBeCloseTo(0.3);
		expect(entries[0]!.sessionTotalUsd).toBe(0.5);
	});

	it('uses the baseline the caller holds when the ledger has none', async () => {
		await drain(service.createQuery({prompt: 'p', queryOptions: {resume: 's1'}, costBaselineUsd: 0.4}));

		expect(entries[0]!.costUsd).toBeCloseTo(0.1);
	});

	it('leaves out a cost it cannot derive', async () => {
		await drain(service.createQuery({prompt: 'p', queryOptions: {resume: 's1'}}));
		previous = 0.9;
		await drain(service.createQuery({prompt: 'p', queryOptions: {resume: 's1'}}));

		expect(entries.map(e => e.costUsd)).toEqual([undefined, undefined]);
	});

	it.each([
		['error_max_turns', 'max_turns'],
		['error_max_budget_usd', 'max_budget'],
		['error_during_execution', 'error'],
	])('records %s once, even when the SDK then throws', async (subtype, status) => {
		sdk.messages = [init, result({subtype, is_error: true})];
		sdk.error = new Error('boom');
		await expect(drain(service.createQuery({prompt: 'p', queryOptions: {}}))).rejects.toThrow('boom');

		expect(entries.map(e => e.status)).toEqual([status]);
	});

	it('records a stopped run that never reported a result', async () => {
		sdk.messages = [init];
		const stream = service.createQuery({prompt: 'p', queryOptions: {}});
		await stream.interrupt();
		await drain(stream);

		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({status: 'stopped', sessionId: 's1'});
		expect(entries[0]).not.toHaveProperty('costUsd');
	});

	it('leaves out token counts a cut-short run reports as zero', async () => {
		sdk.messages = [init, result({
			subtype: 'error_max_budget_usd', is_error: true,
			usage: {input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0},
		})];
		await drain(service.createQuery({prompt: 'p', queryOptions: {}}));

		expect(entries[0]).toMatchObject({status: 'max_budget', costUsd: 0.5});
		expect(entries[0]).not.toHaveProperty('inputTokens');
		expect(entries[0]).not.toHaveProperty('cacheReadTokens');
	});

	it('records nothing when the CLI never answered', async () => {
		sdk.messages = [];
		sdk.error = new Error('spawn failed');
		await expect(drain(service.createQuery({prompt: 'p', queryOptions: {}}))).rejects.toThrow();

		expect(entries).toEqual([]);
	});

	it('does not break the run when recording fails', async () => {
		const failing = new AgentService({
			claudeLocation: process.execPath,
			runLedger: {append: async () => { throw new Error('disk full'); }} as unknown as RunLedger,
		});
		await expect(failing.inlineChat({prompt: 'p'})).resolves.toMatchObject({sessionId: 's1'});
	});
});
