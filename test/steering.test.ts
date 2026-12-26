import {describe, it, expect, vi} from 'vitest';
import {Session} from '../src/session';
import type {AgentService, SessionEvent, SessionEvents} from '../src/agentService';
import type {ChatMessage} from '../src/types';

type Written = {uuid: string; priority?: string; message: {content: string}};

function startRun(options: {resume?: string; additionalDirectories?: string[]} = {}) {
	const events: SessionEvent[] = [];
	const written: Written[] = [];
	const inbox: unknown[] = [];
	let wake = () => {};
	let inputEnded = false;
	const interrupt = vi.fn(async () => ({still_queued: []}));
	const service = {
		cachedCliVersion: '2.1.300',
		createQuery: ({prompt}: {prompt: AsyncIterable<Written>}) => {
			// The CLI side: read the input, and end once it closes.
			void (async () => {
				for await (const message of prompt) written.push(message);
				inputEnded = true;
				inbox.push(null);
				wake();
			})();
			return {
				interrupt,
				async *[Symbol.asyncIterator]() {
					for (;;) {
						while (inbox.length === 0) await new Promise<void>(resolve => { wake = resolve; });
						const message = inbox.shift();
						if (message === null) return;
						yield message;
					}
				},
			};
		},
	} as unknown as AgentService;
	const session = new Session(service, options, e => events.push(e));
	const done = session.send({prompt: 'go'});
	const emit = async (message: unknown) => {
		inbox.push(message);
		wake();
		await tick();
	};
	const of = <T extends keyof SessionEvents>(type: T) =>
		events.filter(e => e.type === type).map(e => e.data as SessionEvents[T]);
	return {session, done, emit, of, written, interrupt, inputEnded: () => inputEnded};
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const note = (content: string): ChatMessage => ({id: content, role: 'user', content, timestamp: 0});
const started = (uuid: string) => ({type: 'command_lifecycle', state: 'started', command_uuid: uuid});
const text = (id: string, value: string) => ({
	type: 'assistant', parent_tool_use_id: null,
	message: {id, model: 'm', content: [{type: 'text', text: value}]},
});
const result = (uuids: string[], total = 0.1) => ({
	type: 'result', subtype: 'success', is_error: false, num_turns: 1, total_cost_usd: total, user_message_uuids: uuids,
});

describe('messages sent while a run is working', () => {
	it('writes the message into the run and starts a new answer when the CLI reads it', async () => {
		const run = startRun();
		await tick();
		await run.emit(text('m1', 'Working.'));
		expect(run.session.steer('also this', note('also this'))).toBe(true);
		await tick();
		expect(run.written[1]).toMatchObject({priority: 'next', message: {content: 'also this'}});
		expect(run.session.pendingSteers).toHaveLength(1);

		await run.emit(started(run.written[1]!.uuid));
		await run.emit(text('m2', 'Done.'));
		expect(run.of('user.message_delivered')).toEqual([{message: note('also this')}]);
		expect(run.of('assistant.message').slice(-1)[0]).toEqual({content: 'Done.'});
		expect(run.session.pendingSteers).toEqual([]);

		await run.emit(result(run.written.map(m => m.uuid)));
		await run.done;
		expect(run.inputEnded()).toBe(true);
	});

	it('keeps the run open for a message the first result did not answer', async () => {
		const run = startRun();
		await tick();
		run.session.steer('one more', note('one more'));
		await tick();
		await run.emit(result([run.written[0]!.uuid], 0.1));
		expect(run.inputEnded()).toBe(false);

		await run.emit(started(run.written[1]!.uuid));
		await run.emit(result([run.written[1]!.uuid], 0.3));
		await run.done;
		expect(run.inputEnded()).toBe(true);
		// The CLI reports a running total; the run's cost covers both turns.
		expect(run.of('assistant.run_result').slice(-1)[0]).toMatchObject({totalCostUsd: 0.3, numTurns: 2});
		expect(run.of('user.messages_dropped')).toEqual([]);
	});

	it('gives back an unread message on stop and cancels it in the CLI', async () => {
		const run = startRun();
		await tick();
		run.session.steer('never read', note('never read'));
		await run.session.abort();
		expect(run.interrupt).toHaveBeenCalledWith({cancelQueued: true});
		expect(run.of('user.messages_dropped')).toEqual([{messages: [note('never read')]}]);
		await run.emit(result([]));
		await run.done;
		expect(run.of('user.messages_dropped')).toHaveLength(1);
	});

	it('closes the input when stopped between turns, where no result follows', async () => {
		const run = startRun();
		await tick();
		run.session.steer('one more', note('one more'));
		await tick();
		await run.emit(result([run.written[0]!.uuid]));
		await run.session.abort();
		await run.done;
		expect(run.inputEnded()).toBe(true);
	});

	it('keeps the cost unknown when the first result of a resumed run had no baseline', async () => {
		const run = startRun({resume: 's1'});
		await tick();
		run.session.steer('one more', note('one more'));
		await tick();
		await run.emit(result([run.written[0]!.uuid], 4));
		await run.emit(result([run.written[1]!.uuid], 4.1));
		await run.done;
		expect(run.of('assistant.run_result').slice(-1)[0]).toMatchObject({costUnknown: true});
	});

	it('knows which directories the run can read', async () => {
		const run = startRun({additionalDirectories: ['/extra']});
		await tick();
		expect(run.session.runCanRead([])).toBe(true);
		expect(run.session.runCanRead(['/extra/sub'])).toBe(true);
		expect(run.session.runCanRead(['/elsewhere'])).toBe(false);
		await run.emit(result([run.written[0]!.uuid]));
		await run.done;
	});

	it('refuses a message when no run can take it', async () => {
		const run = startRun();
		await tick();
		await run.emit(result([run.written[0]!.uuid]));
		await run.done;
		expect(run.session.steer('too late', note('too late'))).toBe(false);
	});
});
