/** Frees the slot taken by `acquire()`. */
export type ReleaseSlot = () => void;

/** FIFO limit on how many runs are in progress at once. */
export class RunSlots {
	private inUse = 0;
	private readonly waiting: Array<() => void> = [];

	constructor(private readonly limit: number) {}

	/**
	 * Wait for a slot. Resolves to its release function, or to null if `cancelled`
	 * aborts first, in which case no slot is held.
	 */
	acquire(cancelled: AbortSignal): Promise<ReleaseSlot | null> {
		if (cancelled.aborted) return Promise.resolve(null);
		return new Promise(resolve => {
			const grant = () => {
				cancelled.removeEventListener('abort', giveUp);
				this.inUse++;
				let held = true;
				resolve(() => {
					if (!held) return;
					held = false;
					this.inUse--;
					this.waiting.shift()?.();
				});
			};
			const giveUp = () => {
				this.waiting.splice(this.waiting.indexOf(grant), 1);
				resolve(null);
			};
			if (this.inUse < this.limit) {
				grant();
				return;
			}
			this.waiting.push(grant);
			cancelled.addEventListener('abort', giveUp, {once: true});
		});
	}
}
