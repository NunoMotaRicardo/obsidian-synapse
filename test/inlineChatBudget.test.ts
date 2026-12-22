import {describe, it, expect, vi} from 'vitest';

const queryMock = vi.hoisted(() => vi.fn());

vi.mock('@anthropic-ai/claude-agent-sdk', async importOriginal => ({
	...await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>(),
	query: queryMock,
}));

import {AgentService} from '../src/agentService';

/** Run one inlineChat() against a mocked query() and return the SDK options it built. */
async function optionsFor(maxBudgetUsd?: number): Promise<Record<string, unknown>> {
	queryMock.mockReset();
	queryMock.mockImplementation(async function* () {});
	const service = new AgentService();
	vi.spyOn(service as unknown as {ensureConnected(): Promise<void>}, 'ensureConnected').mockResolvedValue(undefined);
	await service.inlineChat({prompt: 'hi', ...(maxBudgetUsd != null ? {maxBudgetUsd} : {})});
	return (queryMock.mock.calls[0]?.[0] as {options: Record<string, unknown>}).options;
}

describe('inlineChat maxBudgetUsd', () => {
	it('forwards a positive budget to the SDK', async () => {
		expect(await optionsFor(0.25)).toMatchObject({maxBudgetUsd: 0.25});
	});

	it.each([undefined, 0, -1])('sets no budget for %s', async value => {
		expect(await optionsFor(value)).not.toHaveProperty('maxBudgetUsd');
	});
});
