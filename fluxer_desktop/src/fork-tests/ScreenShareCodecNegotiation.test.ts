// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
	/** Connection id to the streams it watches. */
	watching: new Map<string, Array<string>>(),
	published: null as {trackSid: string; options: {videoCodec: string}} | null,
	allowed: ['av1', 'h264', 'vp9', 'vp8'],
	preference: 'auto',
}));

vi.mock('../../../fluxer_app/src/features/devtools/utils/DesktopTroubleshootingUtils.ts', () => ({
	getDesktopTroubleshootingSettings: async () => null,
}));
vi.mock('../../../fluxer_app/src/features/platform/utils/AppLogger.ts', () => ({
	Logger: class {
		debug() {}
		warn() {}
	},
}));
vi.mock('../../../fluxer_app/src/features/voice/call/CallModel.ts', () => ({
	RoomEvent: {
		DataReceived: 'data',
		ParticipantConnected: 'joined',
		ParticipantDisconnected: 'left',
		Reconnected: 'reconnected',
	},
}));
vi.mock('../../../fluxer_app/src/features/voice/engine/VoiceMediaEngineBridge.ts', () => ({
	getVoiceConnectionContextFromMediaEngine: () => ({guildId: 'g', channelId: 'c'}),
	getVoiceStateByConnectionIdFromMediaEngine: (id: string) => ({viewer_stream_keys: mocks.watching.get(id) ?? []}),
}));
vi.mock('../../../fluxer_app/src/features/voice/engine/VoiceStreamWatchState.ts', () => ({
	getStreamKeyForParticipantIdentity: () => 'my-stream',
}));
vi.mock('../../../fluxer_app/src/features/voice/engine/VoiceTrackPublicationUtils.ts', () => ({
	getLocalScreenShareVideoPublications: () => (mocks.published ? [mocks.published] : []),
	isLiveLocalTrackPublication: () => true,
}));
vi.mock('../../../fluxer_app/src/features/voice/state/VoiceSettings.ts', () => ({
	default: {getPreferredScreenShareCodec: () => mocks.preference, getScreenShareEncoderMode: () => 'auto'},
}));
vi.mock('../../../fluxer_app/src/features/voice/utils/CodecCapabilityDetector.ts', () => ({
	buildScreenShareCodecProfile: () => {
		const entry = (codec: string) => ({allowed: mocks.allowed.includes(codec), supported: true, hardware: true});
		return {
			browser: 'chromium',
			desktop: true,
			codecs: {av1: entry('av1'), h265: entry('h265'), h264: entry('h264'), vp9: entry('vp9'), vp8: entry('vp8')},
		};
	},
	isVideoCodecAllowedForPublish: () => true,
	selectOptimalScreenShareCodec: () => 'h264',
}));
vi.mock('../../../fluxer_app/src/features/voice/utils/GpuEncoderCapabilities.ts', () => ({
	loadGpuEncoderReport: async () => null,
}));
vi.mock('../../../fluxer_app/src/features/voice/utils/NativeHardwareEncoderCapabilities.ts', () => ({
	loadNativeHardwareEncoderCapabilities: async () => null,
}));
vi.mock('../../../fluxer_app/src/features/voice/utils/VideoDecoderCapabilities.ts', () => ({
	getRtcReceiverCodecSupport: () => true,
	getScreenShareDecodeFailures: () => [],
	getVideoDecoderExclusionsSync: () => [],
	loadVideoDecoderExclusions: async () => [],
}));
vi.mock('../../../fluxer_app/src/features/voice/utils/VoiceParticipantIdentity.ts', () => ({
	parseVoiceParticipantIdentity: (identity: string) => ({connectionId: identity}),
}));

import negotiation from '../../../fluxer_app/src/features/voice/engine/ScreenShareCodecNegotiation.ts';
import {buildScreenShareCodecAdvertisements} from '../../../fluxer_app/src/features/voice/utils/ScreenShareCodecSelection.ts';

const TOPIC = 'fluxer.rtc.codec-negotiation.v1';
const EVERYTHING = ['av1', 'h265', 'h264', 'vp9', 'vp8'];
const NO_AV1 = ['h264', 'vp9', 'vp8'];

function harness() {
	const listeners = new Map<string, (...args: Array<unknown>) => void>();
	const remoteParticipants = new Map<string, {identity: string}>();
	const room = {
		localParticipant: {identity: 'me', publishData: async () => {}},
		remoteParticipants,
		on: (event: string, listener: (...args: Array<unknown>) => void) => listeners.set(event, listener),
		off: (event: string) => listeners.delete(event),
	};
	const changes: Array<string> = [];
	negotiation.setSelectionChangeListener((_room, codec) => changes.push(codec));
	negotiation.bind(room as never);
	const settle = () => vi.advanceTimersByTimeAsync(0);
	return {
		changes,
		settle,
		join: async (identity: string) => {
			remoteParticipants.set(identity, {identity});
			listeners.get('joined')?.({identity});
			await settle();
		},
		announce: async (identity: string, plays: Array<string>) => {
			const decode = Object.fromEntries(EVERYTHING.map((codec) => [codec, plays.includes(codec)]));
			const message = {
				op: 1,
				d: {
					protocol: 'livekit',
					data: {mode: 'livekit-sfu'},
					codecs: buildScreenShareCodecAdvertisements(['h264'], decode as never),
					rtc_connection_id: null,
					experiments: [],
				},
			};
			listeners.get('data')?.(new TextEncoder().encode(JSON.stringify(message)), {identity}, undefined, TOPIC);
			await settle();
		},
		watch: async (identity: string, watching = true) => {
			mocks.watching.set(identity, watching ? ['my-stream'] : []);
			negotiation.checkViewers();
			await settle();
		},
		publish: async (videoCodec: string) => {
			mocks.published = {trackSid: `sid-${videoCodec}`, options: {videoCodec}};
			await settle();
		},
	};
}

/** A running share, with one viewer who can play everything. */
async function sharing(codec: string) {
	const call = harness();
	await call.settle();
	await call.join('a');
	await call.announce('a', EVERYTHING);
	await call.publish(codec);
	await call.watch('a');
	call.changes.length = 0;
	return call;
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(1_000_000);
	vi.stubGlobal('window', {});
	mocks.watching.clear();
	mocks.published = null;
	mocks.allowed = ['av1', 'h264', 'vp9', 'vp8'];
	mocks.preference = 'auto';
});
afterEach(() => {
	negotiation.dispose();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe('a running AV1 share', () => {
	it('changes at once when a viewer joins who cannot play it', async () => {
		const {changes, join, announce, watch} = await sharing('av1');
		await watch('b');
		await join('b');
		expect(changes).toEqual([]);
		await announce('b', NO_AV1);
		expect(changes).toEqual(['h264']);
	});

	it('changes only when someone who cannot play it starts watching', async () => {
		const {changes, join, announce, watch} = await sharing('av1');
		await join('b');
		await announce('b', NO_AV1);
		await vi.advanceTimersByTimeAsync(20_000);
		expect(changes).toEqual([]);
		await watch('b');
		expect(changes).toEqual(['h264']);
	});

	it('changes at once when that viewer came while the share was still starting', async () => {
		const {changes, settle, join, announce, watch, publish} = harness();
		await settle();
		expect(changes).toEqual(['av1']);
		mocks.watching.set('b', ['my-stream']);
		await join('b');
		await announce('b', NO_AV1);
		await publish('av1');
		expect(changes).toEqual(['av1']);
		await watch('b');
		expect(changes).toEqual(['av1', 'h264']);
	});

	it('gives a silent viewer 3 seconds to say what it can play', async () => {
		const {changes, join, watch} = await sharing('av1');
		await watch('b');
		await join('b');
		await vi.advanceTimersByTimeAsync(2_900);
		expect(changes).toEqual([]);
		await vi.advanceTimersByTimeAsync(200);
		expect(changes).toEqual(['h264']);
	});

	it('changes at once for a viewer who has been silent all along', async () => {
		const {changes, join, watch} = await sharing('av1');
		await join('b');
		await vi.advanceTimersByTimeAsync(5_000);
		expect(changes).toEqual([]);
		await watch('b');
		expect(changes).toEqual(['h264']);
	});

	it('changes also when the sharer has come to prefer H.264', async () => {
		const {changes, join, announce, watch} = await sharing('av1');
		mocks.preference = 'h264';
		await negotiation.refreshSelection();
		await vi.advanceTimersByTimeAsync(20_000);
		expect(changes).toEqual([]);
		await join('b');
		await announce('b', NO_AV1);
		await watch('b');
		expect(changes).toEqual(['h264']);
	});

	it('still waits with a change that no viewer needs', async () => {
		const {changes} = await sharing('av1');
		mocks.allowed = ['h264', 'vp8'];
		await negotiation.publishLocalCapabilities();
		expect(changes).toEqual([]);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(changes).toEqual(['h264']);
	});
});

describe('a running H.264 share', () => {
	it('never goes up to AV1', async () => {
		const {changes, watch} = await sharing('h264');
		await watch('a', false);
		await vi.advanceTimersByTimeAsync(20_000);
		await watch('a');
		await vi.advanceTimersByTimeAsync(20_000);
		expect(changes).not.toContain('av1');
	});

	it('keeps the hold for a viewer who cannot play it', async () => {
		const {changes, join, announce, watch} = await sharing('h264');
		await watch('b');
		await join('b');
		await announce('b', ['vp8']);
		expect(changes).toEqual([]);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(changes).toEqual(['vp8']);
	});
});
