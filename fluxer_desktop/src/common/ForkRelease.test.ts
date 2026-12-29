// SPDX-License-Identifier: AGPL-3.0-or-later

import {forkReleaseUrls, readFeedVersion} from '@electron/common/ForkRelease';
import {compareShellVersions} from '@electron/main/ModuleVersion';
import {describe, expect, it} from 'vitest';

describe('forkReleaseUrls', () => {
	it('points at the newest release of the repository', () => {
		expect(forkReleaseUrls('LDCanetti/fluxer')).toEqual({
			feed: 'https://github.com/LDCanetti/fluxer/releases/latest/download',
			page: 'https://github.com/LDCanetti/fluxer/releases/latest',
		});
	});

	it.each(['', 'fluxer', 'https://example.com/a', 'a/b/c', 'a/b?c'])('ignores %j', (value) => {
		expect(forkReleaseUrls(value)).toBeNull();
	});
});

describe('readFeedVersion', () => {
	it('returns the newest full package by number, not by text', () => {
		const feed = {
			Assets: [
				{Type: 'Full', Version: '2026.1229.93000'},
				{Type: 'Full', Version: '2027.103.5'},
				{Type: 'Full', Version: '2026.1229.101500'},
				{Type: 'Delta', Version: '2028.101.1'},
			],
		};
		expect(readFeedVersion(feed, compareShellVersions)).toBe('2027.103.5');
	});

	it.each([null, {}, {Assets: []}, {Assets: [{Type: 'Delta', Version: '2027.103.5'}]}])('rejects %j', (feed) => {
		expect(() => readFeedVersion(feed, compareShellVersions)).toThrow('no full package');
	});
});
