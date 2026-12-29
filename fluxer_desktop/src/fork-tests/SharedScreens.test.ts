// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {SharedScreens} from '../main/SharedScreens';

const PORTRAIT = {id: 14, bounds: {x: -1152, y: -482, width: 1152, height: 2048}};
const ULTRAWIDE = {id: 10, bounds: {x: 0, y: 0, width: 2752, height: 1152}};

function harness() {
	let displays = [PORTRAIT, ULTRAWIDE];
	const screens = new SharedScreens({
		displays: () => displays,
		toPhysical: ({x, y}) => ({x: x * 1.25, y: y * 1.25}),
	});
	return {screens, unplug: () => (displays = [ULTRAWIDE])};
}

describe('SharedScreens', () => {
	it('finds the middle of the screen that was listed, in physical pixels', () => {
		const {screens} = harness();
		screens.listed([
			{id: 'screen:1:0', display_id: '10'},
			{id: 'screen:0:0', display_id: '14'},
			{id: 'window:5:0', display_id: ''},
		]);
		expect(screens.pointOf('screen:1:0')).toEqual({x: 1720, y: 720});
		expect(screens.pointOf('screen:0:0')).toEqual({x: -720, y: 678});
		expect(screens.pointOf('window:5:0')).toBeNull();
	});

	it('follows the newest list, also when Chromium numbers the screens differently', () => {
		const {screens} = harness();
		screens.listed([{id: 'screen:0:0', display_id: '14'}]);
		screens.listed([{id: 'screen:0:0', display_id: '10'}]);
		expect(screens.pointOf('screen:0:0')).toEqual({x: 1720, y: 720});
		// A list of windows says nothing about screens.
		screens.listed([{id: 'window:5:0', display_id: ''}]);
		expect(screens.pointOf('screen:0:0')).toEqual({x: 1720, y: 720});
	});

	it('does not know a screen that was never listed, has no display or was unplugged', () => {
		const {screens, unplug} = harness();
		expect(screens.pointOf('screen:0:0')).toBeNull();
		screens.listed([
			{id: 'screen:0:0', display_id: '14'},
			{id: 'screen:1:0', display_id: ''},
		]);
		expect(screens.pointOf('screen:1:0')).toBeNull();
		unplug();
		expect(screens.pointOf('screen:0:0')).toBeNull();
	});
});
