/**
 * Turn/token limits of a chat run, shared by the foreground view and hidden conversations.
 */

/** Counters of one run. They move with the conversation, so switching away never resets them. */
export interface RunCounters {
	turns: number;
	totalTokens: number;
	/** Set once a limit has cancelled the run, so what follows is not reported as a failure. */
	autoCancelled: boolean;
}

export interface LimitSettings {
	loopTurnThreshold: number;
	loopTokenThreshold: number;
}

export function newRunCounters(): RunCounters {
	return {turns: 0, totalTokens: 0, autoCancelled: false};
}

/**
 * The message to show if the run must be cancelled now, else `null`.
 *
 * Turns are counted as they start, so `>` lets a run complete `loopTurnThreshold` of them;
 * `>=` would cancel a limit of 1 before any work.
 */
export function exceededLimitReason(counters: RunCounters, settings: LimitSettings): string | null {
	const {loopTurnThreshold: turns, loopTokenThreshold: tokens} = settings;
	if (turns > 0 && counters.turns > turns) {
		return `Claude Synapse: run auto-cancelled — reached the turn limit of ${turns.toLocaleString()} (Settings → Capabilities → Turn limit).`;
	}
	if (tokens > 0 && counters.totalTokens >= tokens) {
		return `Claude Synapse: run auto-cancelled — reached the token budget of ${tokens.toLocaleString()} tokens (Settings → Capabilities → Token budget).`;
	}
	return null;
}
