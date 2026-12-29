// SPDX-License-Identifier: AGPL-3.0-or-later

import type {ScreenshareResolution} from '@app/features/voice/state/VoiceSettings';

const KEEPING_UP_RATIO = 0.95;
const BEHIND_MS = 5000;
// Below this the picture is nearly still, and a few frames more or less mean nothing.
const MOVING_PICTURE_FPS = 20;

const STEPS = [
	{height: 1440, resolution: 'ultra'},
	{height: 1080, resolution: 'high'},
	{height: 720, resolution: 'medium'},
] as const satisfies ReadonlyArray<{height: number; resolution: ScreenshareResolution}>;

const HEIGHTS: Record<ScreenshareResolution, number> = {
	low_240p: 240,
	low_480p: 480,
	medium: 720,
	high: 1080,
	ultra: 1440,
	source: Number.POSITIVE_INFINITY,
};

export interface AdviceSample {
	readonly atMs: number;
	readonly resolution: ScreenshareResolution;
	/** The shorter side of the shared screen or window. */
	readonly sourceHeight: number | null;
	readonly frameRate: number;
	/** Frames the source had to give, so a slow game is not mistaken for a slow PC. */
	readonly offeredFps: number | null;
	readonly deliveredFps: number;
	readonly networkLimited: boolean;
}

/** The height viewers get, or null for a source of unknown size. */
export function sentHeight(resolution: ScreenshareResolution, sourceHeight: number | null): number | null {
	const height = Math.min(HEIGHTS[resolution], sourceHeight ?? Number.POSITIVE_INFINITY);
	return Number.isFinite(height) ? height : null;
}

/** Decides when to suggest a lower resolution. One instance serves one share. */
export class ScreenShareAdvice {
	private behindSince: number | null = null;
	private resolution: ScreenshareResolution | null = null;
	private dismissed = false;

	/** Returns the resolution to suggest, or null while there is nothing to suggest. */
	sample(sample: AdviceSample): ScreenshareResolution | null {
		if (this.dismissed) return null;
		if (sample.resolution !== this.resolution || !isBehind(sample)) this.behindSince = null;
		this.resolution = sample.resolution;
		if (!isBehind(sample)) return null;
		this.behindSince ??= sample.atMs;
		if (sample.atMs - this.behindSince < BEHIND_MS) return null;
		const height = sentHeight(sample.resolution, sample.sourceHeight);
		return STEPS.find((step) => height !== null && step.height < height)?.resolution ?? null;
	}

	dismiss(): void {
		this.dismissed = true;
	}
}

function isBehind({offeredFps, deliveredFps, frameRate, networkLimited}: AdviceSample): boolean {
	// Nothing is delivered while nobody watches.
	if (networkLimited || deliveredFps === 0 || offeredFps === null || offeredFps < MOVING_PICTURE_FPS) return false;
	return deliveredFps < Math.min(offeredFps, frameRate) * KEEPING_UP_RATIO;
}
