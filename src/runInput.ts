/**
 * The open input stream of one `Session.send()` run, so more messages can be written to the CLI
 * while it works. Part of the SDK service layer.
 */

import type {SDKUserMessage} from '@anthropic-ai/claude-agent-sdk';

export class RunInput implements AsyncIterable<SDKUserMessage> {
	private queue: SDKUserMessage[] = [];
	private wake: (() => void) | null = null;
	closed = false;

	/** `false` once closed: the message would never reach the CLI. */
	push(content: string, priority?: 'next'): string | false {
		if (this.closed) return false;
		const uuid = crypto.randomUUID();
		this.queue.push({
			type: 'user', uuid, parent_tool_use_id: null,
			message: {role: 'user', content},
			...(priority ? {priority} : {}),
		});
		this.wake?.();
		return uuid;
	}

	/** Messages already written are still delivered; the CLI exits after answering them. */
	close(): void {
		this.closed = true;
		this.wake?.();
	}

	async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
		for (;;) {
			const next = this.queue.shift();
			if (next) yield next;
			else if (this.closed) return;
			else await new Promise<void>(resolve => { this.wake = resolve; });
		}
	}
}
