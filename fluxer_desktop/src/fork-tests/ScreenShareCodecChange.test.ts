// SPDX-License-Identifier: AGPL-3.0-or-later

import {beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('../../../fluxer_app/src/features/ui/utils/NativeUtils.ts', () => ({}));
vi.mock('../../../fluxer_app/src/features/voice/call/CallLocalTracks.ts', () => ({}));
vi.mock('../../../fluxer_app/src/features/voice/call/CallModel.ts', () => ({Track: {Source: {ScreenShare: 'screen'}}}));
vi.mock('../../../fluxer_app/src/features/voice/engine/fluxer_voice/FluxerVoiceRoomRegistry.ts', () => ({
	isActiveRoomFluxerVoice: () => false,
	isFluxerVoiceRoom: () => false,
}));
vi.mock('../../../fluxer_app/src/features/voice/engine/ScreenShareCodecNegotiation.ts', () => ({
	default: {getSelectedCodec: () => 'h264'},
}));
vi.mock('../../../fluxer_app/src/features/voice/engine/VoiceMediaEngineBridge.ts', () => ({}));
vi.mock('../../../fluxer_app/src/features/voice/engine/VoiceTrackPublicationUtils.ts', () => ({
	getLocalScreenShareVideoPublications: ({publications}: {publications: Array<unknown>}) => publications,
}));
vi.mock('../../../fluxer_app/src/features/voice/engine/VoiceTrackSource.ts', () => ({
	VoiceTrackSource: {ScreenShare: 'screen'},
}));
vi.mock('../../../fluxer_app/src/features/voice/engine/v2/VoiceEngineV2AppAdapterAssertions.ts', () => ({
	isPermissionDeniedError: () => false,
}));
vi.mock('../../../fluxer_app/src/features/voice/engine/v2/VoiceEngineV2AppScreenShareExecutionAdapter.tsx', () => ({}));
vi.mock('../../../fluxer_app/src/features/voice/engine/v2/VoiceEngineV2AppScreenShareGuards.ts', () => ({
	guardScreenShareEntry: ({pending}: {pending: {active: boolean}}) => (pending.active ? 'share-pending' : 'proceed'),
}));
vi.mock('../../../fluxer_app/src/features/voice/engine/v2/VoiceEngineV2AppScreenShareRituals.ts', () => ({
	applyScreenShareState: () => {},
	buildScreenShareFailureTransition: () => ({type: 'share.reject'}),
	runScreenShareActivationRitual: async () => {},
	settleScreenShareFailure: ({actual, onInactiveAfterSync}: {actual: boolean; onInactiveAfterSync: () => void}) => {
		if (!actual) onInactiveAfterSync();
		return actual;
	},
}));
vi.mock('../../../fluxer_app/src/features/voice/engine/voice_screen_share_manager/DeviceMediaCapture.ts', () => ({}));
vi.mock('../../../fluxer_app/src/features/voice/engine/voice_screen_share_manager/DisplayMediaCapture.ts', () => ({
	createDisplayScreenShareTracks: async () => {
		throw new Error('no capture in this test');
	},
}));
vi.mock(
	'../../../fluxer_app/src/features/voice/engine/voice_screen_share_manager/NativePermissionGate.tsx',
	() => ({}),
);
vi.mock('../../../fluxer_app/src/features/voice/engine/voice_screen_share_manager/shared.ts', () => ({
	getNegotiatedSenderVideoCodec: (sender: {codec: string}) => sender.codec,
	logger: {debug() {}, warn() {}, error() {}},
	stopMediaTrack: (track: {stop: () => void}) => track.stop(),
}));
vi.mock('../../../fluxer_app/src/features/voice/state/ActiveScreenShareSource.ts', () => ({
	default: {getShareContext: () => 'display'},
}));
vi.mock('../../../fluxer_app/src/features/voice/state/SoftwareEncoderWarning.ts', () => ({default: {}}));
vi.mock('../../../fluxer_app/src/features/voice/utils/AudioPublishOptions.ts', () => ({}));
vi.mock('../../../fluxer_app/src/features/voice/utils/CodecCapabilityDetector.ts', () => ({
	findVideoPublishCodecPolicyViolation: (requested: string, _published: string, negotiated: string) =>
		negotiated === requested ? null : {requested, negotiated, alternative: negotiated},
}));
vi.mock('../../../fluxer_app/src/features/voice/utils/NativeAudioCaptureBridge.ts', () => ({}));
vi.mock('../../../fluxer_app/src/features/voice/utils/ScreenShareAudioCaptureError.ts', () => ({}));
vi.mock('../../../fluxer_app/src/features/voice/utils/ScreenShareRollbackIncompleteError.ts', () => ({}));

import {
	NativeFrames,
	nativePublishOptions,
	setNativeFrames,
} from '../../../fluxer_app/pkgs/livekit-client/src/nativeFrames/NativeFrames.ts';
import {VoiceEngineV2AppScreenShareLiveKitFlows} from '../../../fluxer_app/src/features/voice/engine/v2/VoiceEngineV2AppScreenShareLiveKitFlows.ts';

let steps: Array<string>;

function harness(codec: 'h264' | 'av1', {native = true, serverPicks = undefined as string | undefined} = {}) {
	const mediaStreamTrack = {readyState: 'live', stop: () => steps.push('stop')} as never;
	if (native) {
		const frames = new NativeFrames({
			port: {} as never,
			placeholder: {} as never,
			width: 1920,
			height: 1080,
			maxBitrateBps: 8_000_000,
			codec,
			onCodec: (next) => steps.push(`engine ${next}`),
		});
		setNativeFrames(mediaStreamTrack, frames);
	}
	const published = (videoCodec: string, sent = videoCodec) => ({
		options: {videoCodec},
		videoTrack: {mediaStreamTrack, sender: {codec: sent}},
	});
	const state = {pending: false, failPublish: false};
	const participant = {
		publications: [published(codec)],
		get isScreenShareEnabled() {
			return participant.publications.length > 0;
		},
		unpublishTrack: async () => {
			steps.push('unpublish');
			participant.publications = [];
			await Promise.resolve();
			steps.push('server confirmed');
		},
		publishTrack: async (_track: unknown, options: {videoCodec: string}) => {
			if (state.failPublish) throw new Error('refused');
			const {videoCodec} = nativePublishOptions(mediaStreamTrack, options as never);
			steps.push(`publish ${videoCodec}`);
			participant.publications = [published(videoCodec as string, serverPicks ?? videoCodec)];
			serverPicks = undefined;
		},
	};
	const adapter = {
		get isScreenSharePending() {
			return state.pending;
		},
		transitionScreenShareLifecycleInternal: () => {},
		cancelEncoderVerificationInternal: () => {},
		cleanupActiveScreenShareEndListenerInternal: () => {},
		getScreenShareSourceTypeForContentSourceInternal: () => 'display',
		getActiveScreenShareSourceTypeInternal: () => 'display',
		isScreenSharePublicationReplaceInFlight: () => true,
		getEffectivePublishOptionsInternal: async (_enabled: boolean, options: unknown) => options,
		cleanupLingeringScreenShareTracks: async () => {},
		applyPendingScreenShareRequestsInternal: async () => {},
		reconcileScreenShareCodecInternal: async () => {
			steps.push('reconcile');
		},
	};
	const flows = new VoiceEngineV2AppScreenShareLiveKitFlows(adapter as never);
	const room = {localParticipant: participant} as never;
	return {
		state,
		participant,
		change: (next: string) =>
			flows.republishActiveShareWithCodec(room, participant.publications[0].videoTrack as never, next as never),
		switchSource: () => flows.replaceActiveDisplayShare(room),
	};
}

beforeEach(() => {
	steps = [];
});

describe('changing the codec of a running share', () => {
	it('takes the AV1 track away, changes the engine at once and publishes H.264', async () => {
		expect(await harness('av1').change('h264')).toBe(true);
		expect(steps).toEqual(['unpublish', 'engine h264', 'server confirmed', 'publish h264', 'reconcile']);
	});

	it('uses H.264 when the negotiation picks a codec that the engine does not make', async () => {
		expect(await harness('av1').change('vp9')).toBe(true);
		expect(steps).toContain('publish h264');
	});

	it.each([
		['h264', 'av1'],
		['h264', 'vp9'],
		['h264', 'h264'],
		['av1', 'av1'],
	] as const)('leaves a native %s share alone when %s is picked', async (running, picked) => {
		expect(await harness(running).change(picked)).toBe(false);
		expect(steps).toEqual([]);
	});

	it('still republishes a Chromium share in the picked codec', async () => {
		expect(await harness('h264', {native: false}).change('vp9')).toBe(true);
		expect(steps).toEqual(['unpublish', 'server confirmed', 'publish vp9']);
	});

	it('stops the share when H.264 cannot be published', async () => {
		const {state, participant, change} = harness('av1');
		state.failPublish = true;
		expect(await change('h264')).toBe(false);
		expect(participant.publications).toEqual([]);
		expect(steps).toContain('stop');
	});

	it('publishes the engine in the codec that the connection picked instead', async () => {
		const {change, participant} = harness('av1', {serverPicks: 'av1'});
		await change('h264');
		expect(steps.filter((step) => step.startsWith('publish'))).toEqual(['publish h264', 'publish av1']);
		expect(steps.filter((step) => step.startsWith('engine'))).toEqual(['engine h264', 'engine av1']);
		expect(participant.publications[0].options.videoCodec).toBe('av1');
	});

	it.each([
		['av1', ['reconcile']],
		['h264', []],
	] as const)('looks after a source switch whether %s still suits everyone', async (codec, expected) => {
		await expect(harness(codec).switchSource()).rejects.toThrow('no capture in this test');
		expect(steps).toEqual(expected);
	});
});
