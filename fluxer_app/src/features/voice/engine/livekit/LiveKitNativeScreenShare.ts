// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	LOCAL_SCREEN_SHARE_WINDOW_PORT_MESSAGE_TYPE,
	type LocalScreenSharePortResult,
	type LocalScreenShareRequest,
	type LocalScreenShareSnapshot,
	type LocalScreenShareTarget,
	type LocalScreenShareToApp,
	type LocalScreenShareToHost,
} from '@fluxer/desktop_ipc/src/LocalScreenShareContract';
import type {
	NativeScreenShare,
	NativeScreenShareEnvironment,
	NativeScreenShareRequest,
	NativeScreenSnapshot,
	NativeScreenStartErrorKind,
} from '@fluxer/voice_client/room';
import {
	type NativeCodec,
	NativeFrames,
	nativeFramesOf,
	setNativeFrames,
} from '@pkgs/livekit-client/src/nativeFrames/NativeFrames';
import {setPreviewTrack} from '@pkgs/livekit-client/src/nativeFrames/previewTracks';

const PORTS_TIMEOUT_MS = 5000;
const START_TIMEOUT_MS = 8000;
const SNAPSHOT_TIMEOUT_MS = 2000;
const TAKEOVER_TRIES = 3;
const TAKEOVER_RETRY_MS = 1000;
const FAILED: NativeScreenStartErrorKind = 'failed';
const SOURCE_PATTERN = /^(?:screen|window):/;
const NATIVE_CODEC_PREFERENCES = ['auto', 'h264', 'av1'];

export interface NativeCaptureConditions {
	readonly platform: string | undefined;
	readonly fluxerVoiceRoom: boolean;
	readonly enabled: boolean;
	readonly available: boolean;
	readonly sourceId: string | null | undefined;
	readonly codecPreference: string;
	readonly encoderMode: string;
	readonly h264Allowed: boolean;
	readonly audioFromChromium: boolean;
	/** The running share that this capture replaces, if any. */
	readonly published: {
		readonly codec: string | undefined;
		readonly layers: number;
		readonly backupCodec: boolean;
		readonly native: boolean;
	} | null;
}

/** Why this capture has to be Chromium's, or null when the native engine can do it. */
export function nativeCaptureBlocker(conditions: NativeCaptureConditions): string | null {
	const {published} = conditions;
	if (conditions.platform !== 'win32') return 'not Windows';
	if (conditions.fluxerVoiceRoom) return 'not a LiveKit call';
	if (!conditions.enabled) return 'turned off in settings';
	if (!conditions.available) return 'this desktop app has no native capture';
	if (!conditions.sourceId || !SOURCE_PATTERN.test(conditions.sourceId)) return 'no screen or window chosen';
	if (!NATIVE_CODEC_PREFERENCES.includes(conditions.codecPreference)) return 'another codec is chosen';
	if (conditions.encoderMode === 'software') return 'software encoding is chosen';
	if (!conditions.h264Allowed) return 'H.264 is not allowed here';
	if (conditions.audioFromChromium) return 'the audio comes from Chromium';
	if (published !== null) {
		const joinable = published.codec === 'h264' || (published.codec === 'av1' && published.native);
		if (!joinable || published.layers !== 1 || published.backupCodec) {
			return 'the running share is not a single H.264 or native AV1 stream';
		}
	}
	return null;
}

/** AV1 only when it was negotiated and this card encodes it; otherwise H.264. */
export function nativeCodecFor(negotiated: string | undefined, av1Hardware: boolean): NativeCodec {
	return negotiated === 'av1' && av1Hardware ? 'av1' : 'h264';
}

/** A switch keeps the running share's codec, because its sender can carry no other. */
export function captureCodec(
	negotiated: string | undefined,
	av1Hardware: boolean,
	published: NativeCaptureConditions['published'],
): NativeCodec {
	return published === null ? nativeCodecFor(negotiated, av1Hardware) : nativeCodecFor(published.codec, true);
}

/**
 * Takes a share off the air to publish it again with another codec. A native share changes right after its old sender
 * is removed, before the server confirms that: sooner would put the new codec's frames in the old track, and later
 * would make viewers wait longer.
 */
export async function unpublishForCodec(
	unpublish: () => Promise<unknown>,
	track: MediaStreamTrack,
	codec: string,
): Promise<void> {
	const unpublished = unpublish();
	nativeFramesOf(track)?.setCodec(nativeCodecFor(codec, true));
	await unpublished;
}

export interface NativeCapture {
	readonly sourceId: string;
	readonly cursor: LocalScreenShareRequest['cursor'];
	readonly target: LocalScreenShareTarget;
	readonly sourceSize: {readonly width: number; readonly height: number} | null;
}

type Placeholder = MediaStreamTrack & {readonly writable: WritableStream<VideoFrame>};

export interface LiveKitNativeScreenSharesDependencies {
	/** The window that receives the engine's ports. */
	readonly page: Pick<Window, 'addEventListener' | 'removeEventListener'>;
	readonly request: (request: LocalScreenShareRequest) => Promise<LocalScreenSharePortResult>;
	readonly createPlaceholder: () => Placeholder;
	readonly createShare: (
		request: NativeScreenShareRequest,
		environment: NativeScreenShareEnvironment,
	) => NativeScreenShare;
	readonly environment: NativeScreenShareEnvironment;
	/**
	 * Captures the running share's source again, after any change to the share that is still under way. Asks right
	 * before that whether it is still needed. Resolves to false when the share still has no working capture.
	 */
	readonly restartWithChromium: (stillNeeded: () => boolean) => Promise<boolean>;
	readonly log: (message: string, detail: Record<string, unknown>) => void;
}

interface SharePorts {
	readonly control: MessagePort;
	readonly video: MessagePort;
}

/** Captures screens for LiveKit calls with Fluxer's own engine, and leaves the capture to Chromium when that fails. */
export class LiveKitNativeScreenShares {
	private armed: {readonly capture: NativeCapture; readonly mode: 'start' | 'switch'} | null = null;
	/** Set when the engine failed, until the user starts another share. */
	private failed = false;

	constructor(private readonly deps: LiveKitNativeScreenSharesDependencies) {}

	/** Returns false when the engine already failed during this share. */
	arm(capture: NativeCapture, mode: 'start' | 'switch'): boolean {
		if (mode === 'start') this.failed = false;
		this.armed = this.failed ? null : {capture, mode};
		return !this.failed;
	}

	disarm(): void {
		this.armed = null;
	}

	async getDisplayMedia(
		constraints: DisplayMediaStreamOptions | undefined,
		chromium: (constraints?: DisplayMediaStreamOptions) => Promise<MediaStream>,
	): Promise<MediaStream> {
		const {armed} = this;
		this.armed = null;
		if (armed === null || constraints?.audio) return chromium(constraints);
		try {
			return new MediaStream([await this.start(armed.capture, armed.mode)]);
		} catch (error) {
			this.failed = true;
			this.deps.log('Native screen capture did not start, sharing through Chromium', {
				reason: error instanceof Error ? error.message : String(error),
			});
			return chromium(constraints);
		}
	}

	/**
	 * A new share goes on air at once and gets its pictures when the engine has them, so that the user is not kept
	 * waiting. A switch waits for the engine, so that viewers keep the old picture until then.
	 */
	private async start(capture: NativeCapture, mode: 'start' | 'switch'): Promise<MediaStreamTrack> {
		const {target} = capture;
		const {control, video} = await this.openPorts({...target, sourceId: capture.sourceId, cursor: capture.cursor});
		const running = new RunningShare(control, video, capture, this.deps, (reason) => this.replace(running, reason));
		if (mode === 'start') running.share.settleStart(null, null);
		try {
			await running.share.whenStarted();
		} catch (error) {
			running.share.track.stop();
			throw error;
		}
		return running.share.track;
	}

	private async replace(running: RunningShare, reason: string): Promise<void> {
		this.deps.log('Native screen capture stopped working, sharing through Chromium', {reason});
		const stillNeeded = (): boolean => {
			if (running.stopped) return false;
			this.failed = true;
			return true;
		};
		for (let tries = 1; !running.stopped; tries++) {
			if (await this.deps.restartWithChromium(stillNeeded).catch(() => false)) return;
			if (tries === TAKEOVER_TRIES) break;
			await new Promise((resolve) => setTimeout(resolve, TAKEOVER_RETRY_MS));
		}
		if (!running.stopped) running.share.endedByHost();
	}

	/** The ports come in a window message of their own, before or after the answer. */
	private async openPorts(request: LocalScreenShareRequest): Promise<SharePorts> {
		const {page} = this.deps;
		const arrived = new Map<number, SharePorts>();
		let wanted: {portId: number; resolve: (ports: SharePorts) => void} | null = null;
		const onMessage = (event: MessageEvent): void => {
			const message = event.data as {type?: unknown; portId?: unknown} | null;
			if (event.source !== page || message?.type !== LOCAL_SCREEN_SHARE_WINDOW_PORT_MESSAGE_TYPE) return;
			const [control, video] = event.ports;
			if (control === undefined || video === undefined || typeof message.portId !== 'number') return;
			arrived.set(message.portId, {control, video});
			if (wanted?.portId === message.portId) wanted.resolve({control, video});
		};
		page.addEventListener('message', onMessage as EventListener);
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const result = await this.deps.request(request);
			if (!result.ok) throw new Error(result.reason);
			const {portId} = result;
			return (
				arrived.get(portId) ??
				(await new Promise<SharePorts>((resolve, reject) => {
					wanted = {portId, resolve};
					timer = setTimeout(() => reject(new Error('the ports did not arrive')), PORTS_TIMEOUT_MS);
				}))
			);
		} finally {
			clearTimeout(timer);
			page.removeEventListener('message', onMessage as EventListener);
		}
	}
}

class RunningShare {
	readonly share: NativeScreenShare;
	private readonly frames: NativeFrames;
	private readonly snapshots = new Map<number, (snapshot: NativeScreenSnapshot | null) => void>();
	private nextSnapshot = 0;
	private target: LocalScreenShareTarget;
	/** The next numbers from the engine can still be about the old codec. */
	private codecChanged = false;
	private over = false;
	/** The engine has its first picture. */
	private live = false;
	private readonly startTimer = setTimeout(() => this.lose('no answer from the engine'), START_TIMEOUT_MS);
	/** The app no longer uses this share's track. */
	stopped = false;

	constructor(
		private readonly control: MessagePort,
		video: MessagePort,
		capture: NativeCapture,
		deps: LiveKitNativeScreenSharesDependencies,
		private readonly onLost: (reason: string) => void,
	) {
		const {target, sourceId, cursor} = capture;
		const codec = target.codec ?? 'h264';
		this.target = target;
		const placeholder = deps.createPlaceholder();
		const preview = deps.environment.createSurface();
		this.frames = new NativeFrames({
			port: video,
			placeholder: placeholder.writable,
			...fitInside(capture.sourceSize, target),
			maxBitrateBps: target.bitrateBps,
			codec,
			onCodec: () => {
				this.codecChanged = true;
				this.sendTarget();
			},
		});
		setNativeFrames(placeholder, this.frames);
		setPreviewTrack(placeholder, preview.track);
		this.share = deps.createShare(
			{
				sourceId,
				cursor,
				fps: target.fps,
				maxBitrate: target.bitrateBps,
				maxWidth: target.maxWidth,
				maxHeight: target.maxHeight,
				codecs: [codec],
			},
			{
				...deps.environment,
				createSurface: () => ({
					track: placeholder,
					paint: (snapshot) => preview.paint(snapshot),
					present: (frame) => preview.present(frame),
					dispose: () => {
						preview.dispose();
						this.stop();
					},
				}),
			},
		);
		control.onmessage = ({data}) => this.receive(data as LocalScreenShareToApp);
		control.addEventListener('close', () => this.lose('the engine process ended'));
	}

	private receive(message: LocalScreenShareToApp): void {
		if (this.over) return;
		switch (message.kind) {
			case 'started':
				this.live = true;
				clearTimeout(this.startTimer);
				this.share.settleStart(null, null);
				this.share.attach({
					snapshotScreenFrame: () => this.snapshot(),
					retargetNativeScreen: ({request}) => this.retarget(request),
				});
				break;
			case 'failed':
				this.lose(message.detail);
				break;
			case 'ended':
				if (!this.live || !this.share.endedByHost()) this.lose('the source ended before its first picture');
				break;
			case 'stats':
				this.frames.report(message.stats);
				// Encoding on the processor would cost the game more than Chromium does.
				if (!message.stats.hardware) this.lose(`no hardware encoder, only ${message.stats.encoder}`);
				// An older desktop app makes H.264 whatever it is asked for, and none of that would reach viewers.
				else if (!this.codecChanged && this.frames.codec === 'av1' && !message.stats.encoder.includes('av1')) {
					this.lose(`asked for AV1, got ${message.stats.encoder}`);
				}
				this.codecChanged = false;
				break;
			case 'snapshot':
				this.snapshots.get(message.snapshot.id)?.(readSnapshot(message.snapshot));
				break;
		}
	}

	private lose(reason: string): void {
		if (this.over) return;
		clearTimeout(this.startTimer);
		if (this.share.started) {
			this.over = true;
			this.onLost(reason);
		} else {
			this.share.settleStart(FAILED, reason);
		}
	}

	private retarget({fps, maxBitrate, maxWidth, maxHeight}: NativeScreenShareRequest): void {
		this.frames.maxBitrateBps = maxBitrate;
		this.target = {fps, bitrateBps: maxBitrate, maxWidth, maxHeight};
		this.sendTarget();
	}

	/** Always names the codec: without one the engine goes back to H.264. */
	private sendTarget(): void {
		this.send({kind: 'retarget', ...this.target, codec: this.frames.codec});
	}

	private snapshot(): Promise<NativeScreenSnapshot | null> {
		const id = ++this.nextSnapshot;
		return new Promise((resolve) => {
			const answer = (snapshot: NativeScreenSnapshot | null): void => {
				clearTimeout(timer);
				this.snapshots.delete(id);
				resolve(snapshot);
			};
			const timer = setTimeout(() => answer(null), SNAPSHOT_TIMEOUT_MS);
			this.snapshots.set(id, answer);
			this.send({kind: 'snapshot', id});
		});
	}

	private stop(): void {
		clearTimeout(this.startTimer);
		this.over = true;
		this.stopped = true;
		this.frames.close();
		this.send({kind: 'stop'});
		this.control.close();
		for (const answer of [...this.snapshots.values()]) answer(null);
	}

	private send(message: LocalScreenShareToHost): void {
		this.control.postMessage(message);
	}
}

function readSnapshot({width, height, rgba}: LocalScreenShareSnapshot): NativeScreenSnapshot | null {
	return rgba ? {width, height, rgba: rgba as Uint8Array<ArrayBuffer>} : null;
}

/** The engine keeps the source's shape. Its own numbers replace this estimate within a second. */
function fitInside(
	source: NativeCapture['sourceSize'],
	{maxWidth, maxHeight}: LocalScreenShareTarget,
): {width: number; height: number} {
	if (source === null) return {width: maxWidth, height: maxHeight};
	const scale = Math.min(1, maxWidth / source.width, maxHeight / source.height);
	return {width: Math.round(source.width * scale), height: Math.round(source.height * scale)};
}
