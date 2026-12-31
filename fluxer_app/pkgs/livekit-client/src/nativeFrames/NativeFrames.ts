// SPDX-License-Identifier: AGPL-3.0-or-later

import type {TrackPublishOptions, VideoCodec} from '../room/track/options.ts';
import type {NativeCodec} from './NativeFrameSwap.ts';
import type {NativeFramesMessage} from './nativeFrameSwaps.ts';

export type {NativeCodec};

const START_BITRATE_BPS = 4_000_000;
const CONNECTION_SHARE = 0.8;
const FOLLOW_MS = 200;
// The camera and voices share the connection. This much of its limit stays for the screen whatever they send.
const MIN_CONNECTION_SHARE = 0.1;
// Averages the other traffic over about a second.
const OTHER_TRAFFIC_WEIGHT = 0.2;

const MIN_CHANGE = 0.1;
const SMALL_DROP_LASTS_MS = 2000;
const RISE_WAIT_MS = 1000;
// The connection's estimate stops at about 1.5 times what is really sent. When the encoder makes less than its target,
// 80% of that is only a little above the target, so waiting for a big rise would hold the share down for good.
const MIN_SMALL_RISE = 0.02;
// Without this wait, an uneven connection would change the bitrate all the time. It costs up to 10% of the bitrate for
// 30 s after a drop, and more when the encoder makes less than about 92% of its target, because it can't climb then.
const SMALL_RISE_AFTER_DROP_MS = 30_000;

// The placeholder's own limits must never hold the engine's frames back.
const CARRIER_BITRATE_SHARE = 1.5;
const CARRIER_MAX_FPS = 240;

export interface NativeFramesOptions {
	port: MessagePort;
	placeholder: WritableStream<VideoFrame>;
	width: number;
	height: number;
	maxBitrateBps: number;
	codec: NativeCodec;
	/** Tells the engine to change codec. */
	onCodec?: (codec: NativeCodec) => void;
}

interface Size {
	width: number;
	height: number;
}

/** What the engine reports about its own capture and encoder. */
export interface NativeFramesStats {
	encoder: string;
	hardware: boolean;
	fps: number;
	offeredFps: number;
	encodeMs: number;
	width: number;
	height: number;
}

let nextId = 0;

/** The app side of a native share: connects the engine's port to the worker that swaps the frames. */
export class NativeFrames {
	readonly id = `native-${++nextId}`;
	width: number;
	height: number;
	maxBitrateBps: number;
	stats: NativeFramesStats | undefined;
	private currentCodec: NativeCodec;
	private worker: Worker | undefined;
	private following: ReturnType<typeof setInterval> | undefined;
	private closed = false;

	constructor(private readonly options: NativeFramesOptions) {
		this.width = options.width;
		this.height = options.height;
		this.maxBitrateBps = options.maxBitrateBps;
		this.currentCodec = options.codec;
	}

	get codec(): NativeCodec {
		return this.currentCodec;
	}

	setCodec(codec: NativeCodec): void {
		if (this.closed || codec === this.currentCodec) return;
		this.currentCodec = codec;
		this.options.onCodec?.(codec);
		this.post({kind: 'nativeFramesCodec', data: {id: this.id, codec}});
	}

	/** The connection estimate starts here. Starting it below what the engine sends makes it collapse and climb slowly. */
	get startBitrateKbps(): number {
		return Math.round(Math.min(START_BITRATE_BPS / CONNECTION_SHARE, this.maxBitrateBps) / 1000);
	}

	report(stats: NativeFramesStats): void {
		this.stats = stats;
		this.width = stats.width;
		this.height = stats.height;
	}

	get isClosed(): boolean {
		return this.closed;
	}

	/** Safe to call again when a reconnect publishes the track a second time: the port moves only once. */
	private useWorker(worker: Worker): void {
		if (this.worker === worker || this.closed) return;
		if (this.worker !== undefined) throw new Error('native frames cannot move to another worker');
		this.worker = worker;
		const {port, placeholder} = this.options;
		const data = {id: this.id, port, placeholder, codec: this.currentCodec};
		worker.postMessage({kind: 'nativeFrames', data} satisfies NativeFramesMessage, [port, placeholder]);
	}

	start(sender: RTCRtpSender, state: SenderState): void {
		if (this.closed) return;
		const worker = state.encryptionWorker ?? state.sharedWorker;
		if (worker === undefined) throw new Error('this sender cannot carry native frames');
		this.useWorker(worker);
		this.post({kind: 'routeNativeFrames', data: {feed: state.feed, id: this.id}});
		this.follow(sender);
	}

	unfollow(): void {
		clearInterval(this.following);
		this.following = undefined;
	}

	private follow(sender: Pick<RTCRtpSender, 'getStats'>): void {
		this.unfollow();
		if (this.closed) return;
		this.sendTarget(sendBitrate(undefined, this.maxBitrateBps));
		const steps = new BitrateSteps();
		let previous: ConnectionSample | undefined;
		let othersBps = 0;
		const following = setInterval(async () => {
			const sample = connectionSample(await sender.getStats().catch(() => undefined));
			if (sample === undefined || this.following !== following) return;
			const seconds = previous === undefined ? 0 : (sample.atMs - previous.atMs) / 1000;
			if (previous !== undefined && seconds > 0) {
				const bps = ((sample.otherBytes - previous.otherBytes) * 8) / seconds;
				othersBps += (bps - othersBps) * OTHER_TRAFFIC_WEIGHT;
			}
			previous = sample;
			// Before the share sends anything, the estimate may only be about a microphone.
			if (!sample.shareStarted) return;
			const wantedBps = sendBitrate(sample.limitBps, this.maxBitrateBps, Math.max(0, othersBps));
			const bitrateBps = steps.next(wantedBps, this.maxBitrateBps, performance.now());
			if (bitrateBps !== undefined) this.sendTarget(bitrateBps);
		}, FOLLOW_MS);
		this.following = following;
	}

	close(): void {
		if (this.closed) return;
		this.unfollow();
		this.post({kind: 'closeNativeFrames', data: {id: this.id}});
		this.closed = true;
		if (this.worker === undefined) this.options.port.close();
	}

	private sendTarget(bitrateBps: number): void {
		this.post({kind: 'nativeFramesTarget', data: {id: this.id, bitrateBps}});
	}

	private post(message: NativeFramesMessage): void {
		if (!this.closed) this.worker?.postMessage(message);
	}
}

/** Sending more than the connection's own estimate is what builds up delay, so this stays below it. */
export function sendBitrate(connectionLimitBps: number | undefined, maxBitrateBps: number, othersBps = 0): number {
	const wanted =
		connectionLimitBps === undefined
			? START_BITRATE_BPS
			: Math.max(connectionLimitBps * CONNECTION_SHARE - othersBps, connectionLimitBps * MIN_CONNECTION_SHARE);
	return Math.round(Math.min(wanted, maxBitrateBps));
}

/** Decides which targets reach the engine: on NVIDIA every bitrate change costs a key frame, however small it is. */
export class BitrateSteps {
	private sentBps: number | undefined;
	private changedAt = Number.NEGATIVE_INFINITY;
	private droppedAt = Number.NEGATIVE_INFINITY;
	private belowSince: number | undefined;

	/** Returns the target to send now, if any. */
	next(wantedBps: number, maxBps: number, nowMs: number): number | undefined {
		const {sentBps} = this;
		if (sentBps === undefined) {
			this.sentBps = wantedBps;
			return wantedBps;
		}
		const drop = wantedBps < sentBps;
		this.belowSince = drop ? (this.belowSince ?? nowMs) : undefined;
		const change = Math.abs(wantedBps - sentBps) / sentBps;
		const smallRise = change >= MIN_SMALL_RISE || wantedBps >= maxBps;
		const due = drop
			? change >= MIN_CHANGE || nowMs - (this.belowSince ?? nowMs) >= SMALL_DROP_LASTS_MS
			: nowMs - this.changedAt >= RISE_WAIT_MS &&
				(change >= MIN_CHANGE || (smallRise && nowMs - this.droppedAt >= SMALL_RISE_AFTER_DROP_MS));
		if (!due || wantedBps === sentBps) return undefined;
		this.sentBps = wantedBps;
		this.changedAt = nowMs;
		// At the maximum it was the user who lowered it, not the connection.
		if (drop && wantedBps < maxBps) this.droppedAt = nowMs;
		this.belowSince = undefined;
		return wantedBps;
	}
}

interface ConnectionSample {
	readonly atMs: number;
	readonly limitBps: number;
	/** Everything the connection has sent except this share's video. */
	readonly otherBytes: number;
	readonly shareStarted: boolean;
}

function connectionSample(stats: RTCStatsReport | undefined): ConnectionSample | undefined {
	let selected: string | undefined;
	stats?.forEach((entry) => {
		if (entry.type === 'transport' && entry.selectedCandidatePairId) selected = entry.selectedCandidatePairId;
	});
	if (selected === undefined) return undefined;
	let pair: RTCIceCandidatePairStats | undefined;
	let shareBytes = 0;
	let shareStarted = false;
	stats?.forEach((entry) => {
		if (entry.type === 'candidate-pair' && entry.id === selected) pair = entry;
		if (entry.type !== 'outbound-rtp') return;
		shareBytes += (entry.bytesSent ?? 0) + (entry.headerBytesSent ?? 0);
		// Not the header bytes: they include padding, which can go out before any video.
		shareStarted ||= (entry.bytesSent ?? 0) > 0;
	});
	if (pair?.availableOutgoingBitrate === undefined) return undefined;
	return {
		atMs: pair.timestamp,
		limitBps: pair.availableOutgoingBitrate,
		otherBytes: (pair.bytesSent ?? 0) - shareBytes,
		shareStarted,
	};
}

const framesOfTracks = new WeakMap<MediaStreamTrack, NativeFrames>();
let newest: {trackId: string; frames: NativeFrames} | undefined;

/** Whatever publishes or replaces this track then sends the engine's video in its place. */
export function setNativeFrames(placeholder: MediaStreamTrack, frames: NativeFrames): void {
	framesOfTracks.set(placeholder, frames);
	newest = {trackId: placeholder.id, frames};
}

export function nativeFramesOf(track: MediaStreamTrack): NativeFrames | undefined {
	return framesOfTracks.get(track);
}

/** A placeholder has no size of its own before its first picture, so nobody should wait for one. */
export function nativeSize(track: MediaStreamTrack): Size | undefined {
	const frames = nativeFramesOf(track);
	return frames && {width: frames.width, height: frames.height};
}

/** One layer in the engine's codec, whatever was asked for: the engine makes nothing else. */
export function nativePublishOptions(track: MediaStreamTrack, options: TrackPublishOptions): TrackPublishOptions {
	const frames = nativeFramesOf(track);
	if (frames === undefined) return options;
	return {
		...options,
		videoCodec: frames.codec,
		simulcast: false,
		backupCodec: false,
		scalabilityMode: undefined,
		screenShareEncoding: {
			maxBitrate: frames.maxBitrateBps * CARRIER_BITRATE_SHARE,
			maxFramerate: CARRIER_MAX_FPS,
			priority: 'high',
		},
	};
}

/** The engine makes only H.264 and AV1, and LiveKit may pick any other codec that the server allows. */
export function enabledNativeCodec(
	track: MediaStreamTrack,
	chosen: VideoCodec,
	enabled: ReadonlyArray<{mime: string}>,
): VideoCodec {
	if (nativeFramesOf(track) === undefined || chosen === 'h264' || chosen === 'av1') return chosen;
	const mimes = enabled.map(({mime}) => mime.toLowerCase());
	if (mimes.length === 0 || mimes.includes('video/h264')) return 'h264';
	if (mimes.includes('video/av1')) return 'av1';
	throw new Error('a native share cannot be published: the server allows neither H.264 nor AV1');
}

/** LiveKit or the server may choose another codec than the one asked for, and viewers expect that one. */
export function settleNativeCodec(track: MediaStreamTrack, codec: string | undefined): void {
	const frames = nativeFramesOf(track);
	if (frames === undefined) return;
	if (codec !== 'h264' && codec !== 'av1') throw new Error(`a native share cannot be published as ${codec}`);
	frames.setCodec(codec);
}

/** The limits for a sender whose track is only a placeholder. */
export function carrierTarget<T extends {maxBitrate: number; frameRate: number}>(
	track: MediaStreamTrack,
	target: T,
): T {
	if (nativeFramesOf(track) === undefined) return target;
	return {...target, maxBitrate: target.maxBitrate * CARRIER_BITRATE_SHARE, frameRate: CARRIER_MAX_FPS};
}

/** Statistics about the placeholder say nothing useful, so the engine's own take their place. */
export function nativeTrackStats<T extends {trackIdentifier?: string; framesEncoded?: number}>(track: T): T {
	if (newest === undefined || newest.trackId !== track.trackIdentifier || newest.frames.isClosed) return track;
	const {stats} = newest.frames;
	if (stats === undefined) return track;
	return {
		...track,
		framesPerSecond: stats.fps,
		sourceFramesPerSecond: stats.offeredFps,
		frameWidth: stats.width,
		frameHeight: stats.height,
		sourceFrameWidth: stats.width,
		sourceFrameHeight: stats.height,
		encoderImplementation: stats.encoder,
		encoderAcceleration: stats.hardware ? 'hardware' : 'software',
		powerEfficientEncoder: stats.hardware,
		totalEncodeTimeMs: Math.round(stats.encodeMs * (track.framesEncoded ?? 0)),
		qualityLimitationReason: undefined,
	};
}

interface SenderState {
	readonly feed: string;
	encryptionWorker?: Worker;
	/** Set once the sender has the shared worker's transform. */
	sharedWorker?: Worker;
	encrypted?: boolean;
	frames?: NativeFrames;
}

const senders = new WeakMap<RTCRtpSender, SenderState>();
let nextFeed = 0;

function stateOf(sender: RTCRtpSender): SenderState {
	let state = senders.get(sender);
	if (state === undefined) {
		state = {feed: `feed-${++nextFeed}`};
		senders.set(sender, state);
	}
	return state;
}

/** Names the sender in the encryption worker, so that its video can be swapped at any time. */
export function encryptedFeed(sender: RTCRtpSender, worker: Worker): string {
	const state = stateOf(sender);
	state.encryptionWorker = worker;
	state.encrypted = true;
	state.frames?.start(sender, state);
	return state.feed;
}

let sharedWorker: (() => Worker) | undefined;

/** The worker for calls without encryption. It must be the same one every time, and keep running between shares. */
export function setSharedWorker(worker: () => Worker): void {
	sharedWorker = worker;
}

/**
 * For every screen share, directly after its sender is made. Chromium ignores a transform that comes any later, so a
 * share that starts without native frames could not switch to them.
 */
export function prepareSender(sender: RTCRtpSender, track: MediaStreamTrack, encrypted: boolean): void {
	const state = stateOf(sender);
	state.encrypted = encrypted;
	if (!encrypted && state.sharedWorker === undefined && sharedWorker !== undefined) {
		state.sharedWorker = sharedWorker();
		sender.transform = new RTCRtpScriptTransform(state.sharedWorker, {nativeFramesFeed: state.feed});
	}
	const frames = nativeFramesOf(track);
	if (frames !== undefined) connect(sender, state, frames);
}

function connect(sender: RTCRtpSender, state: SenderState, frames: NativeFrames): void {
	if (state.frames !== frames) state.frames?.unfollow();
	state.frames = frames;
	// In an encrypted call the encryption worker may still be on its way. encryptedFeed then finishes this.
	if (!state.encrypted || state.encryptionWorker !== undefined) frames.start(sender, state);
}

/** Replaces a live sender's track. Viewers never see a placeholder, whichever way the share changes. */
export async function replaceSenderTrack(sender: RTCRtpSender, track: MediaStreamTrack): Promise<void> {
	const state = senders.get(sender);
	const frames = nativeFramesOf(track);
	if (frames !== undefined) {
		connect(sender, stateOf(sender), frames);
		await sender.replaceTrack(track);
		return;
	}
	await sender.replaceTrack(track);
	if (state?.frames === undefined) return;
	state.frames.unfollow();
	state.frames = undefined;
	// The transform stays and passes the track's own video on: Chromium stops sending for good when it is removed.
	const message: NativeFramesMessage = {kind: 'routeNativeFrames', data: {feed: state.feed}};
	(state.encryptionWorker ?? state.sharedWorker)?.postMessage(message);
	await askForKeyFrame(sender);
}

/** The first frames of the new track may have been swapped away, its key frame among them. */
async function askForKeyFrame(sender: RTCRtpSender): Promise<void> {
	const parameters = sender.getParameters();
	const options = {encodingOptions: parameters.encodings.map(() => ({keyFrame: true}))};
	const setParameters = sender.setParameters as (
		parameters: RTCRtpSendParameters,
		options: {encodingOptions: Array<{keyFrame: boolean}>},
	) => Promise<void>;
	await setParameters.call(sender, parameters, options).catch(() => {});
}
