// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {
	type AdviceSample,
	ScreenShareAdvice,
	sentHeight,
} from '../../../fluxer_app/src/features/voice/utils/ScreenShareAdvice.ts';

const SLOW: Omit<AdviceSample, 'atMs'> = {
	resolution: 'ultra',
	sourceHeight: 1440,
	frameRate: 60,
	offeredFps: 60,
	deliveredFps: 50,
	networkLimited: false,
};

function run(advice: ScreenShareAdvice, change: Partial<AdviceSample> = {}, seconds = 10, from = 0) {
	const answers = [];
	for (let i = 0; i <= seconds; i++) answers.push(advice.sample({...SLOW, ...change, atMs: (from + i) * 1000}));
	return answers;
}

describe('ScreenShareAdvice', () => {
	it('suggests 1080p after 5 s of 1440p60 delivering under 57 fps while Windows offers 60', () => {
		expect(run(new ScreenShareAdvice(), {deliveredFps: 56.9}, 5)).toEqual([null, null, null, null, null, 'high']);
		expect(run(new ScreenShareAdvice(), {deliveredFps: 57})).not.toContain('high');
	});

	it('starts counting again after a good moment', () => {
		const advice = new ScreenShareAdvice();
		run(advice, {}, 4);
		run(advice, {deliveredFps: 60}, 0, 5);
		expect(run(advice, {}, 4, 6)).toEqual([null, null, null, null, null]);
	});

	it('counts only frames up to the chosen limit', () => {
		expect(run(new ScreenShareAdvice(), {offeredFps: 120, deliveredFps: 59})).not.toContain('high');
	});

	it('stays quiet when the game itself runs at 45 fps', () => {
		expect(run(new ScreenShareAdvice(), {offeredFps: 45, deliveredFps: 44.5})).not.toContain('high');
	});

	it('stays quiet when the picture hardly changes', () => {
		expect(run(new ScreenShareAdvice(), {offeredFps: 6, deliveredFps: 4})).not.toContain('high');
	});

	it('stays quiet when nobody watches, or the numbers are missing', () => {
		expect(run(new ScreenShareAdvice(), {deliveredFps: 0})).not.toContain('high');
		expect(run(new ScreenShareAdvice(), {offeredFps: null})).not.toContain('high');
	});

	it('stays quiet when the connection is the limit', () => {
		expect(run(new ScreenShareAdvice(), {networkLimited: true})).not.toContain('high');
	});

	it('stays quiet at 720p', () => {
		expect(run(new ScreenShareAdvice(), {resolution: 'medium'}).every((answer) => answer === null)).toBe(true);
		expect(run(new ScreenShareAdvice(), {sourceHeight: 720}).every((answer) => answer === null)).toBe(true);
	});

	it('goes one step below what is really sent', () => {
		expect(run(new ScreenShareAdvice(), {resolution: 'high'}).at(-1)).toBe('medium');
		expect(run(new ScreenShareAdvice(), {resolution: 'source'}).at(-1)).toBe('high');
		expect(run(new ScreenShareAdvice(), {resolution: 'source', sourceHeight: 2160}).at(-1)).toBe('ultra');
		expect(run(new ScreenShareAdvice(), {resolution: 'ultra', sourceHeight: 1080}).at(-1)).toBe('medium');
		expect(sentHeight('source', 1440)).toBe(1440);
		expect(sentHeight('ultra', 1080)).toBe(1080);
		expect(sentHeight('source', null)).toBeNull();
	});

	it('stays quiet for the rest of the share after Not now', () => {
		const advice = new ScreenShareAdvice();
		expect(run(advice).at(-1)).toBe('high');
		advice.dismiss();
		expect(run(advice, {}, 30, 20).every((answer) => answer === null)).toBe(true);
	});

	it('counts again at the new resolution', () => {
		const advice = new ScreenShareAdvice();
		run(advice);
		expect(run(advice, {resolution: 'high'}, 4, 11)).toEqual([null, null, null, null, null]);
		expect(run(advice, {resolution: 'high'}, 1, 16).at(-1)).toBe('medium');
	});

	it('works on Chromium shares too', () => {
		// Chromium's source fps stands for what Windows offered, and its encoded fps for what was delivered.
		expect(run(new ScreenShareAdvice(), {offeredFps: 58, deliveredFps: 33}).at(-1)).toBe('high');
	});
});
