// SPDX-License-Identifier: AGPL-3.0-or-later

import {getElectronAPI} from '@app/features/ui/utils/NativeUtils';
import {isActiveRoomFluxerVoice} from '@app/features/voice/engine/fluxer_voice/FluxerVoiceRoomRegistry';
import ActiveScreenShareSource from '@app/features/voice/state/ActiveScreenShareSource';
import type {ScreenshareResolution} from '@app/features/voice/state/VoiceSettings';
import {ScreenShareAdvice, sentHeight} from '@app/features/voice/utils/ScreenShareAdvice';
import {makeAutoObservable} from 'mobx';

export interface ScreenShareSuggestion {
	readonly height: number;
	readonly frameRate: number;
	readonly resolution: ScreenshareResolution;
	readonly suggestedHeight: number;
}

class ScreenShareAdviceState {
	suggestion: ScreenShareSuggestion | null = null;
	private advice = new ScreenShareAdvice();

	constructor() {
		makeAutoObservable<this, 'advice'>(this, {advice: false}, {autoBind: true});
	}

	/** "Not now" counts until the user starts another share. */
	startShare(): void {
		this.advice = new ScreenShareAdvice();
		this.suggestion = null;
	}

	observe(offeredFps: number | null, deliveredFps: number, networkLimited: boolean): void {
		const target = ActiveScreenShareSource.getTarget();
		const onWindowsLiveKitCall = getElectronAPI()?.platform === 'win32' && !isActiveRoomFluxerVoice();
		if (target === null || target.context === 'device' || !onWindowsLiveKitCall) return;
		const source = ActiveScreenShareSource.getSourceDimensions();
		const sourceHeight = source === null ? null : Math.min(source.width, source.height);
		const {resolution, frameRate} = target;
		const suggested = this.advice.sample({
			atMs: performance.now(),
			resolution,
			sourceHeight,
			frameRate,
			offeredFps,
			deliveredFps,
			networkLimited,
		});
		if (suggested === null) {
			// The notice stays until it is answered, unless the user changed the resolution elsewhere.
			if (this.suggestion !== null && this.suggestion.height !== sentHeight(resolution, sourceHeight)) this.hide();
			return;
		}
		const height = sentHeight(resolution, sourceHeight);
		const suggestedHeight = sentHeight(suggested, null);
		if (height === null || suggestedHeight === null || this.suggestion?.resolution === suggested) return;
		this.suggestion = {height, frameRate, resolution: suggested, suggestedHeight};
	}

	hide(): void {
		this.suggestion = null;
	}

	dismiss(): void {
		this.advice.dismiss();
		this.suggestion = null;
	}
}

export default new ScreenShareAdviceState();
