// SPDX-License-Identifier: AGPL-3.0-or-later

import {Logger} from '@app/features/platform/utils/AppLogger';
import {safeReaction} from '@app/features/platform/utils/SafeReaction';
import {getElectronAPI} from '@app/features/ui/utils/NativeUtils';
import {isActiveRoomFluxerVoice} from '@app/features/voice/engine/fluxer_voice/FluxerVoiceRoomRegistry';
import {
	captureCodec,
	LiveKitNativeScreenShares,
	type NativeCaptureConditions,
	nativeCaptureBlocker,
} from '@app/features/voice/engine/livekit/LiveKitNativeScreenShare';
import MediaEngine from '@app/features/voice/engine/MediaEngineFacade';
import VoiceSettings from '@app/features/voice/state/VoiceSettings';
import {
	getCodecCapabilityReport,
	resolveVideoPublishCodecPolicy,
} from '@app/features/voice/utils/CodecCapabilityDetector';
import type {ScreenShareTarget} from '@app/features/voice/utils/ScreenShareOptions';
import Window from '@app/features/window/state/Window';
import {createNativeScreenShare, windowShownNativeScreenEnvironment} from '@fluxer/voice_client/room';
import {type NativeCodec, nativeFramesOf, setSharedWorker} from '@pkgs/livekit-client/src/nativeFrames/NativeFrames';
import {type LocalVideoTrack, Track} from 'livekit-client';

const logger = new Logger('LiveKitNativeCapture');

type TrackGenerator = new (init: {kind: 'video'}) => MediaStreamTrack & {readonly writable: WritableStream<VideoFrame>};

let shares: LiveKitNativeScreenShares | null = null;
let worker: Worker | null = null;

function nativeCaptureApi() {
	const api = getElectronAPI()?.fluxerVoice;
	return typeof api?.requestLocalScreenShare === 'function' ? api : null;
}

export function supportsNativeScreenCapture(): boolean {
	return getElectronAPI()?.platform === 'win32' && nativeCaptureApi() !== null;
}

/**
 * Has to run before native audio wraps getDisplayMedia, because that adds its audio track to the stream made here.
 */
export function installNativeCapture(restartWithChromium: (stillNeeded: () => boolean) => Promise<boolean>): void {
	const api = nativeCaptureApi();
	if (shares !== null || api === null || !supportsNativeScreenCapture()) return;
	if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getDisplayMedia) return;
	setSharedWorker(() => {
		worker ??= new Worker(
			new URL(/* webpackChunkName: "native-frames.worker" */ 'livekit-client/native-frames-worker', import.meta.url),
			{type: 'module', name: 'native-frames-worker'},
		);
		return worker;
	});
	const native = new LiveKitNativeScreenShares({
		page: window,
		request: (request) => api.requestLocalScreenShare(request),
		createPlaceholder: () => {
			const {MediaStreamTrackGenerator} = globalThis as unknown as {MediaStreamTrackGenerator: TrackGenerator};
			return new MediaStreamTrackGenerator({kind: 'video'});
		},
		createShare: createNativeScreenShare,
		// No preview pictures while the window is hidden, for example behind a game.
		environment: windowShownNativeScreenEnvironment({
			hosts: (element) => element.ownerDocument === document,
			shown: () => Window.onScreen,
			subscribe: (listener) => safeReaction(() => Window.onScreen, listener),
		}),
		restartWithChromium,
		log: (message, detail) => logger.warn(message, detail),
	});
	const chromium = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
	navigator.mediaDevices.getDisplayMedia = (constraints) => native.getDisplayMedia(constraints, chromium);
	shares = native;
}

function publishedShare(): NativeCaptureConditions['published'] {
	const publication = MediaEngine.room?.localParticipant?.getTrackPublication(Track.Source.ScreenShare);
	const track = publication?.videoTrack as LocalVideoTrack | undefined;
	const options = (publication as {options?: {videoCodec?: string; backupCodec?: unknown}} | undefined)?.options;
	return {
		codec: options?.videoCodec,
		layers: track?.sender?.getParameters().encodings?.length ?? 0,
		backupCodec: Boolean(options?.backupCodec),
		native: track !== undefined && nativeFramesOf(track.mediaStreamTrack) !== undefined,
	};
}

export interface NativeCaptureOptions {
	readonly sourceId: string | null | undefined;
	readonly sourceSize: {readonly width: number; readonly height: number} | null;
	readonly target: ScreenShareTarget;
	readonly audioFromChromium: boolean;
	readonly mode: 'start' | 'switch';
}

/** The codec the next capture must be published with, or null when Chromium captures. */
export function armNativeCapture({
	sourceId,
	sourceSize,
	target,
	audioFromChromium,
	mode,
	codec: negotiated,
}: NativeCaptureOptions & {codec: string | undefined}): NativeCodec | null {
	const published = mode === 'switch' ? publishedShare() : null;
	const blocker = nativeCaptureBlocker({
		platform: getElectronAPI()?.platform,
		fluxerVoiceRoom: isActiveRoomFluxerVoice(),
		enabled: VoiceSettings.nativeScreenCapture,
		available: shares !== null,
		sourceId,
		codecPreference: VoiceSettings.getPreferredScreenShareCodec(),
		encoderMode: VoiceSettings.getScreenShareEncoderMode(),
		h264Allowed: resolveVideoPublishCodecPolicy('h264').primary === 'h264',
		audioFromChromium,
		published,
	});
	if (blocker !== null || shares === null || !sourceId) {
		logger.debug('Sharing through Chromium', {reason: blocker});
		return null;
	}
	const av1Hardware = getCodecCapabilityReport().av1.hardwareAccelerated === 'hardware';
	const codec = captureCodec(negotiated, av1Hardware, published);
	const armed = shares.arm(
		{
			sourceId,
			sourceSize,
			cursor: 'auto',
			target: {
				codec,
				fps: target.frameRate,
				bitrateBps: Math.round(target.maxBitrate),
				maxWidth: target.width,
				maxHeight: target.height,
			},
		},
		mode,
	);
	return armed ? codec : null;
}

export function disarmNativeCapture(): void {
	shares?.disarm();
}
