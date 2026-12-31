// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

// Runs the real negotiation, republish, reconcile and voice states together. Only their neighbours are mocked.
const mocks = vi.hoisted(() => ({
	voiceStates: null as {getVoiceStateByConnectionId: (id: string) => unknown} | null,
	/** Opens the camera of a device share. */
	openCamera: async (): Promise<unknown> => ({}),
	captureScreen: async (): Promise<unknown> => ({}),
	requestedCodec: 'h264',
}));

vi.mock('../../../fluxer_app/src/app/I18n.ts', () => ({default: {}}));
vi.mock('../../../fluxer_app/node_modules/@lingui/core/macro/index.mjs', () => ({msg: (text: unknown) => text}));
vi.mock('../../../fluxer_voice/client/src/room/index.ts', () => ({}));
vi.mock('../../../fluxer_app/src/features/app/components/alerts/GenericErrorModal.tsx', () => ({}));
vi.mock('../../../fluxer_app/src/features/devtools/utils/DesktopTroubleshootingUtils.ts', () => ({
	getDesktopTroubleshootingSettings: async () => null,
}));
vi.mock('../../../fluxer_app/src/features/notification/utils/SoundUtils.ts', () => ({}));
vi.mock('../../../fluxer_app/src/features/platform/utils/AppLogger.ts', () => ({
	Logger: class {
		debug() {}
		warn() {}
	},
}));
vi.mock('../../../fluxer_app/src/features/ui/commands/ModalCommands.ts', () => ({}));
vi.mock('../../../fluxer_app/src/features/ui/commands/SoundCommands.ts', () => ({}));
vi.mock('../../../fluxer_app/src/features/ui/utils/NativeUtils.ts', () => ({}));
vi.mock('../../../fluxer_app/src/features/voice/call/CallLocalTracks.ts', () => ({}));
vi.mock('../../../fluxer_app/src/features/voice/call/CallModel.ts', () => ({
	RoomEvent: {
		DataReceived: 'data',
		ParticipantConnected: 'joined',
		ParticipantDisconnected: 'left',
		Reconnected: 'reconnected',
	},
	Track: {Source: {ScreenShare: 'screen', ScreenShareAudio: 'audio'}},
}));
vi.mock('../../../fluxer_app/src/features/voice/commands/VoiceSettingsCommands.ts', () => ({}));
vi.mock('../../../fluxer_app/src/features/voice/components/StreamKeys.ts', () => ({}));
vi.mock('../../../fluxer_app/src/features/voice/engine/fluxer_voice/FluxerVoiceRoomRegistry.ts', () => ({
	isActiveRoomFluxerVoice: () => false,
	isFluxerVoiceRoom: () => false,
}));
vi.mock('../../../fluxer_app/src/features/voice/engine/VoiceMediaEngineBridge.ts', () => ({
	getVoiceConnectionContextFromMediaEngine: () => ({guildId: 'g', channelId: 'c'}),
	getVoiceStateByConnectionIdFromMediaEngine: (id: string) => mocks.voiceStates?.getVoiceStateByConnectionId(id),
	updateLocalParticipantFromRoom: () => {},
}));
vi.mock('../../../fluxer_app/src/features/voice/engine/VoiceMediaGraph.ts', () => ({
	normalizeVoiceMediaGraphViewerStreamKeys: (keys: ReadonlyArray<string> | undefined) => keys ?? [],
}));
vi.mock('../../../fluxer_app/src/features/voice/engine/VoiceMediaGraphStore.ts', () => ({}));
vi.mock('../../../fluxer_app/src/features/voice/engine/VoiceStreamWatchState.ts', () => ({
	getStreamKeyForParticipantIdentity: () => 'my-stream',
}));
vi.mock('../../../fluxer_app/src/features/voice/engine/VoiceTrackPublicationUtils.ts', () => ({
	enforceLocalMediaPublicationCap: async () => ({failedPublications: []}),
	getLocalScreenShareAudioPublications: () => [],
	getLocalScreenSharePublications: ({publications}: {publications: Array<unknown>}) => publications,
	getLocalScreenShareVideoPublications: ({publications}: {publications?: Array<unknown>}) => publications ?? [],
	isLiveLocalTrackPublication: () => true,
}));
vi.mock('../../../fluxer_app/src/features/voice/engine/VoiceTrackSource.ts', () => ({
	VoiceTrackSource: {ScreenShare: 'screen'},
}));
vi.mock('../../../fluxer_app/src/features/voice/engine/v2/VoiceEngineV2AppAdapterAssertions.ts', () => ({
	isPermissionDeniedError: () => false,
}));
vi.mock('../../../fluxer_app/src/features/voice/engine/v2/VoiceEngineV2AppScreenShareControllerRouting.ts', () => ({
	VoiceEngineV2AppScreenShareControllerRouting: class {},
	selectVoiceEngineV2AppScreenShareSetEnabledOptions: () => ({}),
}));
vi.mock('../../../fluxer_app/src/features/voice/engine/v2/VoiceEngineV2AppScreenShareStateSync.ts', () => ({}));
vi.mock('../../../fluxer_app/src/features/voice/engine/v2/VoiceEngineV2AppScreenShareTrackPlumbing.ts', () => ({
	VoiceEngineV2AppScreenShareTrackPlumbing: class {},
}));
vi.mock('../../../fluxer_app/src/features/voice/engine/voice_screen_share_manager/DeviceMediaCapture.ts', () => ({
	createDeviceReplacementTracks: () => mocks.openCamera(),
}));
vi.mock('../../../fluxer_app/src/features/voice/engine/voice_screen_share_manager/DisplayMediaCapture.ts', () => ({
	createDisplayScreenShareTracks: () => mocks.captureScreen(),
}));
vi.mock('../../../fluxer_app/src/features/voice/engine/voice_screen_share_manager/NativePermissionGate.tsx', () => ({
	ensureNativeCameraPermissionForDeviceShare: async () => {},
}));
vi.mock('../../../fluxer_app/src/features/voice/engine/voice_screen_share_manager/shared.ts', () => ({
	captureScreenSharePublicationCleanup: () => null,
	getEffectivePublishOptions: async (_enabled: boolean, options?: object) => ({
		videoCodec: mocks.requestedCodec,
		...options,
	}),
	getNegotiatedSenderVideoCodec: (sender: {codec: string}) => sender.codec,
	getReplacementScreenShareSettingsOptions: () => undefined,
	logger: {debug() {}, warn() {}, error() {}},
	stopMediaTrack: () => {},
}));
vi.mock('../../../fluxer_app/src/features/voice/state/ActiveScreenShareSource.ts', () => ({
	default: {
		clear: () => {},
		getShareContext: () => 'display',
		getPublishedSource: () => null,
		getSourceId: () => null,
		isOwnWindow: () => false,
		getPortalSurface: () => null,
		getSourceName: () => null,
		getSourceDimensions: () => null,
		getTarget: () => ({}),
	},
}));
vi.mock('../../../fluxer_app/src/features/voice/state/LocalVoiceState.ts', () => ({default: {}}));
vi.mock('../../../fluxer_app/src/features/voice/state/SoftwareEncoderWarning.ts', () => ({default: {}}));
vi.mock('../../../fluxer_app/src/features/voice/state/VoiceSettings.ts', () => ({
	default: {getPreferredScreenShareCodec: () => 'auto', getScreenShareEncoderMode: () => 'auto'},
}));
vi.mock('../../../fluxer_app/src/features/voice/utils/AudioPublishOptions.ts', () => ({}));
vi.mock('../../../fluxer_app/src/features/voice/utils/CodecCapabilityDetector.ts', () => ({
	buildScreenShareCodecProfile: () => {
		const entry = {allowed: true, supported: true, hardware: true};
		return {
			browser: 'chromium',
			desktop: true,
			codecs: {av1: entry, h265: {...entry, allowed: false}, h264: entry, vp9: entry, vp8: entry},
		};
	},
	findVideoPublishCodecPolicyViolation: (requested: string, _published: string, negotiated: string) =>
		negotiated === requested ? null : {requested, negotiated, alternative: negotiated},
	isVideoCodecAllowedForPublish: () => true,
	selectOptimalScreenShareCodec: () => 'h264',
}));
vi.mock('../../../fluxer_app/src/features/voice/utils/GpuEncoderCapabilities.ts', () => ({
	loadGpuEncoderReport: async () => null,
}));
vi.mock('../../../fluxer_app/src/features/voice/utils/LinuxScreenShareAudio.ts', () => ({}));
vi.mock('../../../fluxer_app/src/features/voice/utils/NativeAudioCaptureBridge.ts', () => ({}));
vi.mock('../../../fluxer_app/src/features/voice/utils/NativeHardwareEncoderCapabilities.ts', () => ({
	loadNativeHardwareEncoderCapabilities: async () => null,
}));
vi.mock('../../../fluxer_app/src/features/voice/utils/ScreenShareAudioCaptureError.ts', () => ({
	ScreenShareAudioCaptureError: class extends Error {},
}));
vi.mock('../../../fluxer_app/src/features/voice/utils/ScreenShareLifecycleLog.ts', () => ({}));
vi.mock('../../../fluxer_app/src/features/voice/utils/ScreenShareOptions.ts', () => ({}));
vi.mock('../../../fluxer_app/src/features/voice/utils/ScreenShareRollbackIncompleteError.ts', () => ({
	ScreenShareRollbackIncompleteError: class extends Error {},
}));
vi.mock('../../../fluxer_app/src/features/voice/utils/ScreenShareUtils.tsx', () => ({}));
vi.mock('../../../fluxer_app/src/features/voice/utils/VideoDecoderCapabilities.ts', () => ({
	getRtcReceiverCodecSupport: () => true,
	getScreenShareDecodeFailures: () => [],
	getVideoDecoderExclusionsSync: () => [],
	loadVideoDecoderExclusions: async () => [],
}));
vi.mock('../../../fluxer_app/src/features/voice/utils/VoiceParticipantIdentity.ts', () => ({
	parseVoiceParticipantIdentity: (identity: string) => ({connectionId: identity}),
}));

import {
	NativeFrames,
	nativePublishOptions,
	setNativeFrames,
} from '../../../fluxer_app/pkgs/livekit-client/src/nativeFrames/NativeFrames.ts';
import {watchShareViewers} from '../../../fluxer_app/src/features/voice/engine/livekit/ShareViewers.ts';
import negotiation from '../../../fluxer_app/src/features/voice/engine/ScreenShareCodecNegotiation.ts';
import adapter from '../../../fluxer_app/src/features/voice/engine/v2/VoiceEngineV2AppScreenShareExecutionAdapter.tsx';
import voiceStates from '../../../fluxer_app/src/features/voice/engine/v2/VoiceEngineV2AppVoiceStateAdapter.ts';
import {buildScreenShareCodecAdvertisements} from '../../../fluxer_app/src/features/voice/utils/ScreenShareCodecSelection.ts';

const TOPIC = 'fluxer.rtc.codec-negotiation.v1';
const EVERYTHING = ['av1', 'h265', 'h264', 'vp9', 'vp8'];
const NO_AV1 = ['h264', 'vp9', 'vp8'];

type Listener = (...args: Array<unknown>) => void;
let ownConnectionId: string | null = null;
let steps: Array<string>;

const mediaTrack = () => ({readyState: 'live', stop: () => {}}) as unknown as MediaStreamTrack;

function nativeTrack(codec: 'h264' | 'av1') {
	const track = mediaTrack();
	const options = {width: 1920, height: 1080, maxBitrateBps: 8_000_000, codec};
	setNativeFrames(
		track,
		new NativeFrames({
			...options,
			port: {} as never,
			placeholder: {} as never,
			onCodec: (next) => steps.push(`engine ${next}`),
		}),
	);
	return track;
}

const voiceState = (id: string, watching: boolean) => ({
	guild_id: 'g',
	channel_id: 'c',
	connection_id: id,
	user_id: `user-${id}`,
	viewer_stream_keys: watching ? ['my-stream'] : [],
});

/** A running share in a call with a viewer who can play everything. */
async function sharing({track = nativeTrack('av1'), server = {picks: null as string | null}, on = true} = {}) {
	const listeners = new Map<string, Listener>();
	const remoteParticipants = new Map<string, {identity: string}>();
	const published = (mediaStreamTrack: MediaStreamTrack, videoCodec: string) => {
		const videoTrack = {
			mediaStreamTrack,
			sender: {codec: videoCodec},
			stageTrackReplacement: async (next: MediaStreamTrack) => {
				videoTrack.mediaStreamTrack = next;
			},
			commitStagedTrackReplacement: async () => {},
		};
		return {trackSid: `sid-${steps.length}`, options: {videoCodec}, videoTrack};
	};
	const participant = {
		identity: 'me',
		publishData: async () => {},
		publications: [] as Array<ReturnType<typeof published>>,
		get isScreenShareEnabled() {
			return participant.publications.length > 0;
		},
		getTrackPublication: (source: string) => (source === 'screen' ? participant.publications[0] : undefined),
		unpublishTrack: async () => {
			steps.push('unpublish');
			participant.publications = [];
		},
		publishTrack: async (next: MediaStreamTrack, options: {videoCodec: string}) => {
			const codec = server.picks ?? (nativePublishOptions(next, options as never).videoCodec as string);
			steps.push(`publish ${codec}`);
			participant.publications = [published(next, codec)];
		},
	};
	const room = {
		localParticipant: participant,
		remoteParticipants,
		on: (event: string, listener: Listener) => listeners.set(event, listener),
		off: (event: string) => listeners.delete(event),
	};
	const settle = () => vi.advanceTimersByTimeAsync(0);
	const call = {
		participant,
		room: room as never,
		settle,
		get codec() {
			return participant.publications[0]?.options.videoCodec;
		},
		join: async (identity: string, plays: Array<string>) => {
			remoteParticipants.set(identity, {identity});
			listeners.get('joined')?.({identity});
			await settle();
			const decode = Object.fromEntries(EVERYTHING.map((codec) => [codec, plays.includes(codec)]));
			const d = {
				protocol: 'livekit',
				data: {mode: 'livekit-sfu'},
				codecs: buildScreenShareCodecAdvertisements(['h264'], decode as never),
				rtc_connection_id: null,
				experiments: [],
			};
			listeners.get('data')?.(new TextEncoder().encode(JSON.stringify({op: 1, d})), {identity}, undefined, TOPIC);
			await settle();
		},
		watch: async (identity: string, watching = true) => {
			voiceStates.handleGatewayVoiceStateUpdate('g', voiceState(identity, watching) as never);
			await settle();
		},
	};
	ownConnectionId = 'me';
	await call.watch('me', false);
	negotiation.bind(room as never);
	await settle();
	await call.join('a', EVERYTHING);
	if (on) participant.publications = [published(track, 'av1')];
	await call.watch('a');
	steps.length = 0;
	return call;
}

mocks.voiceStates = voiceStates;
watchShareViewers(() => ownConnectionId);

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(1_000_000);
	vi.stubGlobal('window', {});
	steps = [];
	mocks.requestedCodec = 'h264';
	for (const method of [
		'applyScreenShareAudioContentHintInternal',
		'applyScreenShareContentHintInternal',
		'applyScreenShareStateInternal',
		'enforceScreenShareSenderParametersInternal',
		'ensureScreenShareKeepAliveSinkInternal',
		'monitorActiveScreenShareEndInternal',
		'setStreamingPriorityInternal',
		'startEncoderVerificationInternal',
		'syncLocalStreamWatchStateInternal',
		'syncPersistedScreenShareAudioPreferenceInternal',
		'updateActiveScreenShareSettings',
	] as const) {
		vi.spyOn(adapter, method).mockImplementation((() => undefined) as never);
	}
	// As MediaEngineFacade does.
	negotiation.setSelectionChangeListener((room, codec) => {
		void adapter.republishActiveScreenShareForNegotiatedCodecInternal(room, codec);
	});
});
afterEach(() => {
	ownConnectionId = null;
	negotiation.dispose();
	voiceStates.clearAllVoiceStates();
	adapter['endScreenShareTracking']();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

/** Switches to a camera that opens when told to. */
function switchToCamera(call: {room: never}) {
	let open = () => {};
	let fail = () => {};
	mocks.openCamera = () =>
		new Promise((resolve, reject) => {
			open = () => resolve({videoTrack: mediaTrack()});
			fail = () => reject(new Error('no camera'));
		});
	const switched = adapter.liveKitFlows.replaceActiveDeviceShare(call.room, {videoDeviceId: 'camera'} as never);
	return {switched, open: () => open(), fail: () => fail()};
}

describe('a codec change that a viewer needs', () => {
	it.each(['open', 'fail'] as const)('comes after a switch to a camera (%s) during which they arrived', async (end) => {
		const call = await sharing();
		const camera = switchToCamera(call);
		await call.settle();
		await call.join('b', NO_AV1);
		await call.watch('b');
		expect(call.codec).toBe('av1');
		camera[end]();
		expect(await camera.switched).toBe(end === 'open');
		await call.settle();
		expect(call.codec).toBe('h264');
		expect(steps.filter((step) => step.startsWith('publish'))).toEqual(['publish h264']);
	});

	it('comes with the next event when it was refused and nothing else followed', async () => {
		const call = await sharing();
		adapter.transitionScreenShareLifecycleInternal({type: 'share.replace', sourceType: 'device'});
		await call.join('b', NO_AV1);
		await call.watch('b');
		expect(negotiation.getSelectedCodec()).toBe('h264');
		adapter.transitionScreenShareLifecycleInternal({type: 'share.reject', active: true, sourceType: 'display'});
		await call.settle();
		expect(call.codec).toBe('av1');
		await call.watch('a');
		expect(call.codec).toBe('h264');
	});

	it('is not tried for ever when the connection keeps choosing AV1', async () => {
		const call = await sharing({track: mediaTrack(), server: {picks: 'av1'}});
		await call.join('b', NO_AV1);
		await call.watch('b');
		await vi.advanceTimersByTimeAsync(30_000);
		const tries = steps.length;
		expect(tries).toBeGreaterThan(0);
		expect(tries).toBeLessThanOrEqual(8);
		for (let event = 0; event < 5; event++) await call.watch('a');
		expect(steps.length).toBe(tries);
	});
});

describe('someone who cannot play AV1 and does not watch', () => {
	const leave = (id: string) =>
		voiceStates.handleGatewayVoiceStateUpdate('g', {...voiceState(id, false), channel_id: null} as never);

	it('does not change the codec when they leave the call', async () => {
		const call = await sharing();
		await call.watch('b', false);
		await call.join('b', NO_AV1);
		leave('b');
		await call.settle();
		expect(voiceStates.getVoiceStateByConnectionId('b')).toBeNull();
		await vi.advanceTimersByTimeAsync(20_000);
		expect(call.codec).toBe('av1');
	});

	it('still counts as watching while their voice state was never known', async () => {
		const call = await sharing();
		await call.join('b', NO_AV1);
		expect(call.codec).toBe('h264');
	});

	it('counts again when they are back and watch', async () => {
		const call = await sharing();
		await call.watch('b', false);
		await call.join('b', NO_AV1);
		leave('b');
		await call.settle();
		await call.watch('b');
		expect(call.codec).toBe('h264');
	});
});

describe('a codec change that did not work', () => {
	it('is tried again after a switch to another source', async () => {
		const server = {picks: 'av1' as string | null};
		const call = await sharing({track: mediaTrack(), server});
		await call.join('b', NO_AV1);
		await call.watch('b');
		await vi.advanceTimersByTimeAsync(30_000);
		expect(call.codec).toBe('av1');
		server.picks = null;
		await call.watch('a');
		expect(call.codec).toBe('av1');
		const camera = switchToCamera(call);
		await call.settle();
		camera.open();
		expect(await camera.switched).toBe(true);
		await call.settle();
		expect(call.codec).toBe('h264');
	});

	it.each(['switch', 'none'] as const)('is not tried for ever when it never works (%s)', async (then) => {
		const call = await sharing({track: mediaTrack(), server: {picks: 'av1'}});
		await call.join('b', NO_AV1);
		await call.watch('b');
		await vi.advanceTimersByTimeAsync(30_000);
		if (then === 'switch') {
			const camera = switchToCamera(call);
			await call.settle();
			camera.open();
			await camera.switched;
			await vi.advanceTimersByTimeAsync(30_000);
		}
		const tries = steps.length;
		expect(tries).toBeLessThanOrEqual(16);
		for (let event = 0; event < 5; event++) await call.watch('a');
		expect(steps.length).toBe(tries);
	});

	it('is tried again by the next event after an error left the old share in place', async () => {
		const call = await sharing({track: mediaTrack()});
		const {unpublishTrack} = call.participant;
		let failures = 0;
		call.participant.unpublishTrack = async () => {
			failures++;
			throw new Error('no connection');
		};
		await call.join('b', NO_AV1);
		await call.watch('b');
		await vi.advanceTimersByTimeAsync(30_000);
		expect(call.codec).toBe('av1');
		expect(failures).toBeGreaterThan(0);
		expect(failures).toBeLessThanOrEqual(4);
		call.participant.unpublishTrack = unpublishTrack;
		await call.watch('a');
		expect(call.codec).toBe('h264');
	});
});

describe('a source switch during AV1', () => {
	it('leaves the codec alone when everyone can play it', async () => {
		const call = await sharing();
		const camera = switchToCamera(call);
		await call.settle();
		camera.open();
		expect(await camera.switched).toBe(true);
		await vi.advanceTimersByTimeAsync(20_000);
		expect(call.codec).toBe('av1');
		expect(steps).toEqual([]);
	});

	it('leaves the new native capture able to change for a later viewer', async () => {
		const call = await sharing();
		const next = nativeTrack('av1');
		mocks.captureScreen = async () => ({videoTrack: next});
		expect(await adapter.liveKitFlows.replaceActiveDisplayShare(call.room)).toBe(true);
		expect(call.participant.publications[0]?.videoTrack.mediaStreamTrack).toBe(next);
		expect(steps).toEqual([]);
		await call.join('b', NO_AV1);
		await call.watch('b');
		expect(steps).toEqual(['unpublish', 'engine h264', 'publish h264']);
	});
});

describe('voice states that arrive in bulk', () => {
	const states = (watching: boolean) => [voiceState('me', false), voiceState('a', true), voiceState('b', watching)];
	const guild = (watching: boolean) => ({id: 'g', voice_states: states(watching)}) as never;

	it.each([
		['the gateway is ready', () => voiceStates.handleGatewayReady([guild(true)])],
		['the server is created', () => voiceStates.handleGuildCreate(guild(true))],
		[
			'passive states come',
			() => {
				for (const state of states(true)) voiceStates.handleGatewayVoiceStateUpdate('g', state as never);
			},
		],
	])('change the codec for a new viewer when %s', async (_name, arrive) => {
		const call = await sharing();
		await call.watch('b', false);
		await call.join('b', NO_AV1);
		await vi.advanceTimersByTimeAsync(20_000);
		expect(call.codec).toBe('av1');
		arrive();
		await call.settle();
		expect(call.codec).toBe('h264');
	});

	it('count nobody as a viewer while the server is gone', async () => {
		const call = await sharing();
		await call.watch('b', false);
		await call.join('b', NO_AV1);
		voiceStates.handleGuildDelete('g');
		await call.settle();
		expect(call.codec).toBe('av1');
	});

	it('cost nothing while nobody shares', async () => {
		const call = await sharing({on: false});
		const evaluate = vi.spyOn(negotiation as never, 'updateSelection');
		voiceStates.handleGatewayReady([guild(true)]);
		await call.settle();
		expect(evaluate).not.toHaveBeenCalled();
	});
});

describe('a reconnect during a native AV1 share', () => {
	it.each([
		['h264', ['engine h264', 'publish h264']],
		['av1', ['publish av1']],
	])('publishes once when %s is asked for', async (requested, expected) => {
		const track = nativeTrack('av1');
		const call = await sharing({track, on: false});
		if (requested === 'h264') {
			await call.join('b', NO_AV1);
			await call.watch('b');
		}
		mocks.requestedCodec = requested;
		const snapshot = {videoTrack: track, audioMuted: false, contentSource: 'display', source: {}};
		expect(await adapter.liveKitFlows.restoreReconnect(call.room, snapshot as never)).toBe(true);
		await call.settle();
		expect(steps).toEqual(expected);
	});
});
