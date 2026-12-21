/**
 * RunLedger — one JSON line per finished run in the plugin's own folder, so spend can be
 * reviewed. Metadata only: never prompts, replies, note names or paths. Local, nothing is sent.
 */

import * as fs from 'node:fs';
import {debugTrace} from './debug';

export type RunSurface = 'chat' | 'background' | 'telegram' | 'editor' | 'search';
export type RunStatus = 'success' | 'error' | 'max_turns' | 'max_budget' | 'stopped';

export interface RunEntry {
	ts: string;
	surface: RunSurface;
	status: RunStatus;
	model?: string;
	sessionId?: string;
	/** This run only. Absent when it cannot be known. */
	costUsd?: number;
	/** The session's total as the CLI reported it, to derive the next run's cost. */
	sessionTotalUsd?: number;
	/** Main conversation only; `costUsd` also covers subagents. */
	inputTokens?: number;
	outputTokens?: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	turns?: number;
}

export interface SpendPeriod {
	costUsd: number;
	runs: number;
	unknownCost: number;
}

export interface SpendSummary {
	today: SpendPeriod;
	week: SpendPeriod;
}

const RETENTION_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

export class RunLedger {
	/** All file access runs in this order. */
	private queue: Promise<unknown> = Promise.resolve();
	private prunedDay = '';

	constructor(private readonly path: string, private readonly now: () => number = () => Date.now()) {}

	/**
	 * Add one run. A function `build` receives the last total recorded for `sessionId`.
	 * Never rejects: a ledger problem must not break a run.
	 */
	append(build: RunEntry | ((previousTotalUsd: number | undefined) => RunEntry), sessionId?: string): Promise<void> {
		return this.enqueue(async () => {
			await this.prune();
			let entry: RunEntry;
			if (typeof build === 'function') {
				const previous = sessionId
					? (await this.read()).reverse().find(e => e.sessionId === sessionId && e.sessionTotalUsd !== undefined)?.sessionTotalUsd
					: undefined;
				entry = build(previous);
			} else {
				entry = build;
			}
			await fs.promises.appendFile(this.path, JSON.stringify(entry) + '\n', 'utf8');
		}, undefined);
	}

	/** Spend of the local calendar day, and of that day plus the six before it. */
	summary(): Promise<SpendSummary> {
		const empty = (): SpendPeriod => ({costUsd: 0, runs: 0, unknownCost: 0});
		return this.enqueue(async () => {
			const start = new Date(this.now());
			start.setHours(0, 0, 0, 0);
			const today = start.getTime();
			// By date, not by multiples of 24 h, so a clock change does not move the boundary.
			start.setDate(start.getDate() - 6);
			const weekStart = start.getTime();
			const summary: SpendSummary = {today: empty(), week: empty()};
			for (const entry of await this.read()) {
				const time = Date.parse(entry.ts);
				for (const [from, period] of [[today, summary.today], [weekStart, summary.week]] as const) {
					if (time < from) continue;
					period.runs++;
					if (typeof entry.costUsd === 'number') period.costUsd += entry.costUsd;
					else period.unknownCost++;
				}
			}
			return summary;
		}, {today: empty(), week: empty()});
	}

	private enqueue<T>(task: () => Promise<T>, fallback: T): Promise<T> {
		const next = this.queue.then(task).catch((e) => {
			debugTrace('[synapse] run ledger:', e);
			return fallback;
		});
		this.queue = next;
		return next;
	}

	private async read(): Promise<RunEntry[]> {
		let raw: string;
		try {
			raw = await fs.promises.readFile(this.path, 'utf8');
		} catch (e) {
			if ((e as {code?: string}).code === 'ENOENT') return [];
			throw e;
		}
		const entries: RunEntry[] = [];
		for (const line of raw.split('\n')) {
			try {
				const entry = JSON.parse(line) as RunEntry;
				if (typeof entry?.ts === 'string') entries.push(entry);
			} catch { /* a line cut short by a crash */ }
		}
		return entries;
	}

	/** Once a day: rewrite without old or unreadable lines. */
	private async prune(): Promise<void> {
		const day = new Date(this.now()).toDateString();
		if (day === this.prunedDay) return;
		const entries = await this.read();
		const oldest = this.now() - RETENTION_DAYS * DAY_MS;
		if (entries.length > 0) {
			const kept = entries.filter(e => Date.parse(e.ts) >= oldest);
			const temp = `${this.path}.tmp`;
			await fs.promises.writeFile(temp, kept.map(e => JSON.stringify(e) + '\n').join(''), 'utf8');
			await fs.promises.rename(temp, this.path);
		}
		this.prunedDay = day;
	}
}

/** Two lines of plain text, used by the settings tab and the Telegram bot. */
export function formatSpend(summary: SpendSummary): string[] {
	const line = (label: string, period: SpendPeriod) => {
		const unknown = period.unknownCost > 0 ? `, ${period.unknownCost} without a known cost` : '';
		return `${label}: $${period.costUsd.toFixed(2)} (${period.runs} ${period.runs === 1 ? 'run' : 'runs'}${unknown})`;
	};
	return [line('Today', summary.today), line('Last 7 days', summary.week)];
}
