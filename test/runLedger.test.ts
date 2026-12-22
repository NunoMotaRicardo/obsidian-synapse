import {describe, it, expect, beforeEach, afterEach} from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {RunLedger, formatSpend, type RunEntry} from '../src/runLedger';

let dir: string;
let file: string;
const NOW = new Date(2026, 5, 15, 12, 0, 0).getTime();
const DAY = 24 * 60 * 60 * 1000;

const entry = (extra: Partial<RunEntry> = {}): RunEntry => ({
	ts: new Date(NOW).toISOString(), surface: 'chat', status: 'success', ...extra,
});
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const lines = () => fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l) as RunEntry);

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-ledger-'));
	file = path.join(dir, 'run-ledger.jsonl');
});
afterEach(() => fs.rmSync(dir, {recursive: true, force: true}));

describe('RunLedger', () => {
	it('keeps every line when runs finish together', async () => {
		const ledger = new RunLedger(file, () => NOW);
		await Promise.all(Array.from({length: 20}, (_, i) => ledger.append(entry({turns: i}))));

		expect(lines().map(l => l.turns)).toEqual(Array.from({length: 20}, (_, i) => i));
	});

	it('drops entries older than 90 days and unreadable lines', async () => {
		fs.writeFileSync(file, [
			JSON.stringify(entry({ts: at(91 * DAY), turns: 1})),
			'not json',
			JSON.stringify(entry({ts: at(89 * DAY), turns: 2})),
			'{"half":',
		].join('\n'));
		await new RunLedger(file, () => NOW).append(entry({turns: 3}));

		expect(lines().map(l => l.turns)).toEqual([2, 3]);
	});

	it('gives the last known session total to the next run of that session', async () => {
		const ledger = new RunLedger(file, () => NOW);
		await ledger.append(entry({sessionId: 's1', sessionTotalUsd: 0.4}));
		await ledger.append(entry({sessionId: 's2', sessionTotalUsd: 9}));
		let seen: number | undefined;
		await new RunLedger(file, () => NOW).append(previous => { seen = previous; return entry(); }, 's1');

		expect(seen).toBe(0.4);
	});

	it('never throws when the file cannot be written', async () => {
		const ledger = new RunLedger(path.join(dir, 'missing\0bad'), () => NOW);
		await expect(ledger.append(entry())).resolves.toBeUndefined();
		await expect(ledger.summary()).resolves.toMatchObject({today: {runs: 0}});
	});

	it('sums today and the last 7 calendar days', async () => {
		const ledger = new RunLedger(file, () => NOW);
		await ledger.append(entry({costUsd: 1}));
		await ledger.append(entry({ts: at(11 * 60 * 60 * 1000), costUsd: 2}));
		await ledger.append(entry({ts: at(13 * 60 * 60 * 1000), costUsd: 4}));
		await ledger.append(entry({ts: at(6 * DAY), costUsd: 8}));
		await ledger.append(entry({ts: at(7 * DAY), costUsd: 16}));
		await ledger.append(entry());

		const summary = await ledger.summary();
		expect(summary.today).toEqual({costUsd: 3, runs: 3, unknownCost: 1});
		expect(summary.week).toEqual({costUsd: 15, runs: 5, unknownCost: 1});
		expect(formatSpend(summary)).toEqual([
			'Today: $3.00 (3 runs, 1 without a known cost)',
			'Last 7 days: $15.00 (5 runs, 1 without a known cost)',
		]);
	});
});
