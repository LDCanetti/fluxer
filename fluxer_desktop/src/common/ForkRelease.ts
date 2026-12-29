// SPDX-License-Identifier: AGPL-3.0-or-later

import {isRecord} from '@fluxer/record_utils/src/RecordGuards';

const REPOSITORY_PATTERN = /^[\w.-]+\/[\w.-]+$/u;

/** Address of a GitHub repository's newest release, or null when the build isn't a fork build. */
export function forkReleaseUrls(repository: string): {readonly feed: string; readonly page: string} | null {
	if (!REPOSITORY_PATTERN.test(repository)) {
		return null;
	}
	const latest = `https://github.com/${repository}/releases/latest`;
	return {feed: `${latest}/download`, page: latest};
}

/** `owner/name` of the GitHub repository that publishes this build. Empty in official builds. */
export const FORK_RELEASE = forkReleaseUrls(process.env.FLUXER_UPDATE_REPOSITORY ?? '');

/** Reads the version a Velopack `releases.win.json` file offers as a full package. */
export function readFeedVersion(feed: unknown, compare: (a: string, b: string) => number): string {
	const assets = isRecord(feed) && Array.isArray(feed.Assets) ? feed.Assets : [];
	const versions = assets.flatMap((asset: unknown) =>
		isRecord(asset) && asset.Type === 'Full' && typeof asset.Version === 'string' ? [asset.Version] : [],
	);
	const newest = versions.sort(compare).at(-1);
	if (newest === undefined) {
		throw new Error('The release feed lists no full package');
	}
	return newest;
}
