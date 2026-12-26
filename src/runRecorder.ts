/**
 * Turns the message stream of one SDK query into one `RunLedger` entry. Part of the SDK service
 * layer: `AgentService` wraps every query it starts, so each run is recorded exactly once.
 */

import type {Query, SDKMessage} from './agentService';
import {debugTrace} from './debug';
import {isCliVersionAtLeast} from './runtimeManager';
import {CUMULATIVE_COST_CLI_VERSION, computeRunCostDelta} from './session';
import type {RunEntry, RunLedger, RunStatus, RunSurface} from './runLedger';

export interface RunContext {
	/** A function is read when the run ends: a conversation can change surface while running. */
	surface: RunSurface | (() => RunSurface);
	model?: string;
	/** Session id the query resumes, if any. */
	resume?: string;
	abortController?: AbortController;
	/** A session total the caller already holds, for a resumed session the ledger has not seen. */
	costBaselineUsd?: number;
	/** Local endpoint runs: the CLI's dollar estimate is not what they cost. */
	unpriced?: boolean;
	cliVersion: () => string | undefined;
}

type ResultMessage = Extract<SDKMessage, {type: 'result'}>;

/** This run's cost, or `undefined` rather than a figure that could be wrong. */
function runCost(total: number, previous: number | undefined, context: RunContext): number | undefined {
	if (context.unpriced) return undefined;
	if (!context.resume) return total;
	const version = context.cliVersion();
	const cumulative = isCliVersionAtLeast(version, CUMULATIVE_COST_CLI_VERSION);
	if (cumulative === false) return total;
	// Unknown version, no earlier total, or a total that went backwards.
	if (cumulative === undefined || previous === undefined || total < previous) return undefined;
	return computeRunCostDelta(total, previous, version);
}

function toEntry(result: ResultMessage | undefined, status: RunStatus, sessionId: string | undefined, context: RunContext, ledgerTotal: number | undefined): RunEntry {
	const entry: RunEntry = {
		ts: new Date().toISOString(),
		surface: typeof context.surface === 'function' ? context.surface() : context.surface,
		status,
		...(context.model ? {model: context.model} : {}),
		...(sessionId ? {sessionId} : {}),
	};
	if (!result) return entry;
	const total = result.total_cost_usd;
	// A crash result can carry zeroes that mean "not measured".
	if (typeof total === 'number' && !(result.is_error && total === 0)) {
		// Totals only grow, so the larger of the two known ones is the latest.
		const known = [ledgerTotal, context.costBaselineUsd].filter((v): v is number => typeof v === 'number');
		const cost = runCost(total, known.length > 0 ? Math.max(...known) : undefined, context);
		if (cost !== undefined) entry.costUsd = cost;
		if (!context.unpriced) entry.sessionTotalUsd = total;
	}
	const usage = result.usage;
	// A run cut short reports zeroes although it used tokens.
	if (usage && !(result.is_error && !usage.input_tokens && !usage.output_tokens)) {
		entry.inputTokens = usage.input_tokens;
		entry.outputTokens = usage.output_tokens;
		entry.cacheReadTokens = usage.cache_read_input_tokens;
		entry.cacheWriteTokens = usage.cache_creation_input_tokens;
	}
	entry.turns = result.num_turns;
	return entry;
}

function statusOf(result: ResultMessage, stopped: boolean): RunStatus {
	if (result.subtype === 'error_max_turns') return 'max_turns';
	if (result.subtype === 'error_max_budget_usd') return 'max_budget';
	if (stopped) return 'stopped';
	return result.is_error ? 'error' : 'success';
}

/** The later result, with the earlier ones' tokens and turns: its cost is already cumulative. */
function addResult(before: ResultMessage | undefined, after: ResultMessage): ResultMessage {
	if (!before) return after;
	const a = before.usage, b = after.usage;
	return {
		...after,
		num_turns: before.num_turns + after.num_turns,
		usage: a && b ? {
			...b,
			input_tokens: a.input_tokens + b.input_tokens,
			output_tokens: a.output_tokens + b.output_tokens,
			cache_read_input_tokens: (a.cache_read_input_tokens ?? 0) + (b.cache_read_input_tokens ?? 0),
			cache_creation_input_tokens: (a.cache_creation_input_tokens ?? 0) + (b.cache_creation_input_tokens ?? 0),
		} : b ?? a,
	};
}

/**
 * Observe `stream` in place (the `Query` keeps its control methods). Recording is never awaited
 * and its failures never reach the consumer.
 */
export function recordRun(stream: Query, ledger: RunLedger | undefined, context: RunContext): Query {
	if (!ledger) return stream;
	let interrupted = false;
	if (stream.interrupt) {
		const interrupt = stream.interrupt.bind(stream);
		stream.interrupt = (...args: unknown[]) => {
			interrupted = true;
			return (interrupt as (...a: unknown[]) => ReturnType<Query['interrupt']>)(...args);
		};
	}
	const iterate = stream[Symbol.asyncIterator].bind(stream);
	const messages: AsyncIterable<SDKMessage> = {[Symbol.asyncIterator]: iterate};

	stream[Symbol.asyncIterator] = async function* () {
		let sessionId = context.resume;
		let model = context.model;
		let started = false;
		// A run with mid-run messages can end in several results.
		let total: ResultMessage | undefined;
		const stopped = () => interrupted || !!context.abortController?.signal.aborted;
		const record = (result: ResultMessage | undefined, status: RunStatus) => {
			const id = sessionId;
			const final = {...context, model};
			const failed = (e: unknown) => debugTrace('[synapse] run ledger:', e);
			try {
				void ledger.append(previous => toEntry(result, status, id, final, previous), id).catch(failed);
			} catch (e) {
				failed(e);
			}
		};
		try {
			for await (const msg of messages) {
				started = true;
				if ('session_id' in msg && typeof msg.session_id === 'string' && msg.session_id) sessionId = msg.session_id;
				if (msg.type === 'system' && msg.subtype === 'init' && msg.model) model = msg.model;
				if (msg.type === 'result') total = addResult(total, msg);
				yield msg;
			}
		} finally {
			// Stopped or broken off before a result: it still ran, and may have cost money.
			if (total) record(total, statusOf(total, stopped()));
			else if (started) record(undefined, stopped() ? 'stopped' : 'error');
		}
	} as Query[typeof Symbol.asyncIterator];
	return stream;
}
