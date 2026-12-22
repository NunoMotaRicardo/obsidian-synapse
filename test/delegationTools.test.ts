import {afterEach, describe, expect, it, vi} from 'vitest';
import {AgentService} from '../src/agentService';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
	query: vi.fn(),
	startup: vi.fn(),
	listSessions: vi.fn(),
	getSessionMessages: vi.fn(),
	deleteSession: vi.fn(),
	renameSession: vi.fn(),
	tool: (name: string, _description: string, _schema: unknown, handler: unknown) => ({name, handler}),
	createSdkMcpServer: (options: {name: string; tools: unknown[]}) => ({type: 'sdk', name: options.name, instance: {tools: options.tools}}),
}));

type ToolResult = {content: {type: string; text: string}[]; isError?: boolean};
type Handler = (args: {items: string[]; instruction?: string}, extra?: unknown) => Promise<ToolResult>;
type ChatOptions = {prompt: string; signal?: AbortSignal; timeoutMs?: number};

const endpoint = {baseUrl: 'http://localhost:11434'};

function bulkSummarize(service: AgentService): Handler {
	const server = service.getDelegationMcpServer() as unknown as {instance: {tools: {name: string; handler: Handler}[]}};
	return server.instance.tools.find(t => t.name === 'bulk_summarize')!.handler;
}

/** A service whose sub-queries are answered by `answer`, with no catalogue request. */
function serviceWithChat(answer: (options: ChatOptions) => Promise<string>) {
	const service = new AgentService({localAgentEndpoint: endpoint});
	(service as unknown as {cachedEndpointDefaultModel: unknown}).cachedEndpointDefaultModel = {baseUrl: endpoint.baseUrl, model: 'qwen3'};
	const chat = vi.spyOn(service, 'chat').mockImplementation(answer);
	return {service, chat};
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

afterEach(() => {
	vi.restoreAllMocks();
});

describe('delegation MCP server', () => {
	// An MCP server instance connects to one transport only, so two overlapping queries
	// sharing one would leave the second without the tools.
	it('is a separate instance for every query', () => {
		const service = new AgentService({localAgentEndpoint: endpoint});
		const route = (service as unknown as {routeQueryOptions: (o: object) => {mcpServers?: Record<string, {instance: unknown}>}}).routeQueryOptions.bind(service);
		const first = route({}).mcpServers!['delegation']!;
		const second = route({}).mcpServers!['delegation']!;
		expect(second.instance).not.toBe(first.instance);
	});
});

describe('bulk_summarize', () => {
	it('runs at most three items at once and keeps item order', async () => {
		let running = 0;
		let peak = 0;
		const release: (() => void)[] = [];
		const {service} = serviceWithChat(({prompt}) => {
			peak = Math.max(peak, ++running);
			return new Promise(resolve => release.push(() => { running--; resolve(`sum ${prompt}`); }));
		});
		const result = bulkSummarize(service)({items: ['a', 'b', 'c', 'd', 'e', 'f', 'g']});
		let settled = false;
		void result.then(() => { settled = true; });
		while (!settled) {
			await tick();
			release.pop()?.();
		}
		expect(peak).toBe(3);
		expect((await result).content[0]!.text).toBe(['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((p, i) => `Item ${i + 1}:\nsum ${p}`).join('\n\n---\n\n'));
	});

	it('gives each item a timeout and the tool call\'s abort signal', async () => {
		const {service, chat} = serviceWithChat(async () => 'ok');
		const {signal} = new AbortController();
		await bulkSummarize(service)({items: ['a', 'b']}, {signal});
		expect(chat).toHaveBeenCalledTimes(2);
		for (const [options] of chat.mock.calls) {
			expect(options.signal).toBe(signal);
			expect(options.timeoutMs).toBeGreaterThan(0);
		}
	});

	it('keeps the other results when one item fails', async () => {
		const {service} = serviceWithChat(async ({prompt}) => {
			if (prompt === 'b') throw new Error('boom');
			return prompt;
		});
		const result = await bulkSummarize(service)({items: ['a', 'b', 'c', 'd']});
		expect(result.content[0]!.text.split('\n\n---\n\n')).toEqual(['Item 1:\na', 'Item failed: Error: boom', 'Item 3:\nc', 'Item 4:\nd']);
	});

	it('starts no further items once the tool call is cancelled', async () => {
		const controller = new AbortController();
		const {service, chat} = serviceWithChat(async ({prompt}) => {
			controller.abort();
			return prompt;
		});
		const result = await bulkSummarize(service)({items: ['a', 'b', 'c', 'd', 'e']}, {signal: controller.signal});
		expect(chat).toHaveBeenCalledTimes(1);
		expect(result.content[0]!.text.match(/Item failed/g)).toHaveLength(4);
	});
});
