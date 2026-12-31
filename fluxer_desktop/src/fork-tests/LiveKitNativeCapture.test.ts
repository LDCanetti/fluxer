// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterAll, beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
	av1: 'hardware',
	/** The running share. */
	published: null as {options: {videoCodec: string}; videoTrack: object} | null,
	requests: [] as Array<{codec?: string}>,
}));

vi.mock('../../../fluxer_app/src/features/platform/utils/AppLogger.ts', () => ({
	Logger: class {
		debug() {}
		warn() {}
	},
}));
vi.mock('../../../fluxer_app/src/features/platform/utils/SafeReaction.ts', () => ({}));
vi.mock('../../../fluxer_app/src/features/ui/utils/NativeUtils.ts', () => ({
	getElectronAPI: () => ({
		platform: 'win32',
		fluxerVoice: {
			requestLocalScreenShare: async (request: {codec?: string}) => {
				mocks.requests.push(request);
				return {ok: false, reason: 'no engine in this test'};
			},
		},
	}),
}));
vi.mock('../../../fluxer_app/src/features/voice/engine/fluxer_voice/FluxerVoiceRoomRegistry.ts', () => ({
	isActiveRoomFluxerVoice: () => false,
}));
vi.mock('../../../fluxer_app/src/features/voice/engine/MediaEngineFacade.ts', () => ({
	default: {room: {localParticipant: {getTrackPublication: () => mocks.published}}},
}));
vi.mock('../../../fluxer_app/src/features/voice/state/VoiceSettings.ts', () => ({
	default: {
		nativeScreenCapture: true,
		getPreferredScreenShareCodec: () => 'auto',
		getScreenShareEncoderMode: () => 'auto',
	},
}));
vi.mock('../../../fluxer_app/src/features/voice/utils/CodecCapabilityDetector.ts', () => ({
	getCodecCapabilityReport: () => ({av1: {hardwareAccelerated: mocks.av1}}),
	resolveVideoPublishCodecPolicy: () => ({primary: 'h264'}),
}));
vi.mock('../../../fluxer_app/src/features/window/state/Window.ts', () => ({default: {}}));
vi.mock('../../../fluxer_voice/client/src/room/index.ts', () => ({
	createNativeScreenShare: () => ({}),
	windowShownNativeScreenEnvironment: () => ({}),
}));
vi.mock('livekit-client', () => ({Track: {Source: {ScreenShare: 'screen'}}}));

import {NativeFrames, setNativeFrames} from '../../../fluxer_app/pkgs/livekit-client/src/nativeFrames/NativeFrames.ts';
import {
	armNativeCapture,
	disarmNativeCapture,
	installNativeCapture,
} from '../../../fluxer_app/src/features/voice/engine/livekit/LiveKitNativeCapture.ts';

const mediaDevices = {getDisplayMedia: async (): Promise<unknown> => 'chromium'};
vi.stubGlobal('window', {addEventListener() {}, removeEventListener() {}});
vi.stubGlobal('navigator', {mediaDevices});
vi.stubGlobal('MediaStream', class {});
installNativeCapture(async () => false);
afterAll(() => {
	vi.unstubAllGlobals();
});

const arm = (codec: string | undefined, mode: 'start' | 'switch' = 'start') =>
	armNativeCapture({
		sourceId: 'screen:1',
		sourceSize: null,
		target: {frameRate: 60, maxBitrate: 8_000_000, width: 1920, height: 1080} as never,
		audioFromChromium: false,
		mode,
		codec,
	});

function publish(videoCodec: 'h264' | 'av1', native = true) {
	const mediaStreamTrack = {} as MediaStreamTrack;
	if (native) {
		const size = {width: 1920, height: 1080, maxBitrateBps: 1};
		setNativeFrames(
			mediaStreamTrack,
			new NativeFrames({...size, port: {} as never, placeholder: {} as never, codec: videoCodec}),
		);
	}
	const sender = {getParameters: () => ({encodings: [{}]})};
	mocks.published = {options: {videoCodec}, videoTrack: {mediaStreamTrack, sender}};
}

beforeEach(() => {
	disarmNativeCapture();
	mocks.av1 = 'hardware';
	mocks.published = null;
	mocks.requests = [];
});

describe('arming the native capture', () => {
	it.each([
		['av1', 'hardware', 'av1'],
		['av1', 'software', 'h264'],
		['vp9', 'hardware', 'h264'],
		[undefined, 'hardware', 'h264'],
	])('with %s negotiated and AV1 in %s asks the engine for %s', async (negotiated, av1, expected) => {
		mocks.av1 = av1;
		expect(arm(negotiated)).toBe(expected);
		await mediaDevices.getDisplayMedia();
		expect(mocks.requests).toMatchObject([{codec: expected}]);
	});

	it.each(['av1', 'h264'] as const)('keeps a running native %s share in its codec on a switch', (codec) => {
		// Clears the failed engine of the test before.
		arm('h264');
		publish(codec);
		expect(arm(codec === 'av1' ? 'h264' : 'av1', 'switch')).toBe(codec);
	});

	it('leaves a switch to Chromium when Chromium sends the AV1', () => {
		arm('h264');
		publish('av1', false);
		expect(arm('av1', 'switch')).toBeNull();
	});
});
