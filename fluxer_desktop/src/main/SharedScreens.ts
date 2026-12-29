// SPDX-License-Identifier: AGPL-3.0-or-later

import type {ScreenPoint} from '@fluxer/desktop_ipc/src/LocalScreenShareContract';

export interface SharedScreensDependencies {
	readonly displays: () => ReadonlyArray<{
		readonly id: number;
		readonly bounds: {readonly x: number; readonly y: number; readonly width: number; readonly height: number};
	}>;
	readonly toPhysical: (point: ScreenPoint) => ScreenPoint;
}

/**
 * Remembers which display each listed screen was. The number in a screen's id is not enough: Chromium numbers screens
 * in two different orders, depending on which of its capture methods works at that moment.
 */
export class SharedScreens {
	private displayIds = new Map<string, string>();

	constructor(private readonly deps: SharedScreensDependencies) {}

	listed(sources: ReadonlyArray<{readonly id: string; readonly display_id: string}>): void {
		const screens = sources.filter(({id}) => id.startsWith('screen:'));
		if (screens.length > 0) this.displayIds = new Map(screens.map(({id, display_id}) => [id, display_id]));
	}

	/** The middle of the screen in physical pixels, or null when it is not certain which screen it is. */
	pointOf(sourceId: string): ScreenPoint | null {
		const displayId = this.displayIds.get(sourceId);
		const display = this.deps.displays().find(({id}) => String(id) === displayId);
		if (display === undefined) return null;
		const {x, y, width, height} = display.bounds;
		const point = this.deps.toPhysical({x: x + width / 2, y: y + height / 2});
		return {x: Math.round(point.x), y: Math.round(point.y)};
	}
}
