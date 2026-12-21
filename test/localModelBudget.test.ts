import {describe, expect, it, vi} from 'vitest';
import {AgentService} from '../src/agentService';
import {Session, type SessionEvent} from '../src/session';

// The CLI prices a local run as if it were a Claude model, so its dollar figure means nothing there.

const sdk = vi.hoisted(() => ({options: [] as Record<string, unknown>[]}));

vi.mock('@anthropic-ai/claude-agent-sdk', async importOriginal => ({
	...await importOriginal<Record<string, unknown>>(),
	query: ({options}: {options: Record<string, unknown>}) => {
		sdk.options.push(options);
		return {
			interrupt: async () => {},
			async *[Symbol.asyncIterator]() {
				yield {type: 'result', subtype: 'success', is_error: false, session_id: 's1', num_turns: 1, total_cost_usd: 9};
			},
		};
	},
}));

async function run(model: string) {
	sdk.options.length = 0;
	const events: SessionEvent[] = [];
	const service = new AgentService({localAgentEndpoint: {baseUrl: 'http://localhost:11434'}});
	const session = new Session(service, {model}, event => events.push(event));
	await session.send({prompt: 'hi', maxBudgetUsd: 1});
	const result = events.find(e => e.type === 'assistant.run_result');
	return {sent: sdk.options[0]!.maxBudgetUsd, costUnknown: (result?.data as {costUnknown?: boolean}).costUnknown};
}

describe('dollar budget', () => {
	it('is not applied to a local model, whose cost is reported as unknown', async () => {
		expect(await run('qwen3')).toEqual({sent: undefined, costUnknown: true});
	});

	it('is applied to a Claude model', async () => {
		expect(await run('claude-sonnet-5')).toEqual({sent: 1, costUnknown: undefined});
	});
});
