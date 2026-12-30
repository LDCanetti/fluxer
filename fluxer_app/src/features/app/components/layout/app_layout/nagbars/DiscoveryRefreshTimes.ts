// SPDX-License-Identifier: AGPL-3.0-or-later

export const DISCOVERY_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
export const DISCOVERY_STARTUP_DELAY_MS = 5 * 1000;

/**
 * Decides when to ask the server for its current settings. The desktop app opens with the settings saved by its last
 * launch while it fetches the new ones, so the first time comes soon after the start.
 */
export class DiscoveryRefreshTimes {
	private next: number;

	constructor(startedAt: number) {
		this.next = startedAt + DISCOVERY_STARTUP_DELAY_MS;
	}

	/** Returns whether a refresh is due, and if so starts the wait for the one after it. */
	take(now: number): boolean {
		if (now < this.next) return false;
		this.next = now + DISCOVERY_REFRESH_INTERVAL_MS;
		return true;
	}
}
