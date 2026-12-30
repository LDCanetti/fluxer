// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {
	DISCOVERY_REFRESH_INTERVAL_MS,
	DISCOVERY_STARTUP_DELAY_MS,
	DiscoveryRefreshTimes,
} from '../../../fluxer_app/src/features/app/components/layout/app_layout/nagbars/DiscoveryRefreshTimes.ts';

const START = 1_000_000;

describe('DiscoveryRefreshTimes', () => {
	it('asks the server for its current limits within seconds of starting, not minutes', () => {
		const times = new DiscoveryRefreshTimes(START);
		expect(DISCOVERY_STARTUP_DELAY_MS).toBeLessThanOrEqual(5_000);
		expect(times.take(START + DISCOVERY_STARTUP_DELAY_MS)).toBe(true);
	});

	it('gives the desktop app time to fetch them first', () => {
		expect(new DiscoveryRefreshTimes(START).take(START + DISCOVERY_STARTUP_DELAY_MS - 1)).toBe(false);
	});

	it('then keeps to one refresh per interval', () => {
		const times = new DiscoveryRefreshTimes(START);
		const first = START + DISCOVERY_STARTUP_DELAY_MS;
		times.take(first);
		expect(times.take(first + DISCOVERY_REFRESH_INTERVAL_MS - 1)).toBe(false);
		expect(times.take(first + DISCOVERY_REFRESH_INTERVAL_MS)).toBe(true);
	});
});
