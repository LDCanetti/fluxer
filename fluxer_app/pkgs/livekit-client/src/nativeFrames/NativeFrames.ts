// SPDX-License-Identifier: AGPL-3.0-or-later

import type {NativeFramesMessage} from './nativeFrameSwaps.ts';

const START_BITRATE_BPS = 4_000_000;
const CONNECTION_SHARE = 0.8;
const FOLLOW_MS = 200;

export interface NativeFramesOptions {
	port: MessagePort;
	placeholder: WritableStream<VideoFrame>;
	width: number;
	height: number;
	maxBitrateBps: number;
	createWorker: () => Worker;
}

interface Size {
	width: number;
	height: number;
}

let nextId = 0;

/** The app side of a native share: connects the engine's port to the worker that swaps the frames. */
export class NativeFrames {
	readonly id = `native-${++nextId}`;
	readonly width: number;
	readonly height: number;
	maxBitrateBps: number;
	private worker: Worker | undefined;
	private ownWorker: Worker | undefined;
	private following: ReturnType<typeof setInterval> | undefined;
	private closed = false;

	constructor(private readonly options: NativeFramesOptions) {
		this.width = options.width;
		this.height = options.height;
		this.maxBitrateBps = options.maxBitrateBps;
	}

	/** The connection estimate starts here. Starting it below what the engine sends makes it collapse and climb slowly. */
	get startBitrateKbps(): number {
		return Math.round(Math.min(START_BITRATE_BPS / CONNECTION_SHARE, this.maxBitrateBps) / 1000);
	}

	/** Safe to call again when a reconnect publishes the track a second time: the port moves only once. */
	useWorker(worker: Worker): void {
		if (this.worker === worker || this.closed) return;
		if (this.worker !== undefined) throw new Error('native frames cannot move to another worker');
		this.worker = worker;
		const {port, placeholder} = this.options;
		const message: NativeFramesMessage = {kind: 'nativeFrames', data: {id: this.id, port, placeholder}};
		worker.postMessage(message, [port, placeholder]);
	}

	attachUnencrypted(sender: RTCRtpSender): void {
		if (this.closed) return;
		this.ownWorker ??= this.options.createWorker();
		this.useWorker(this.ownWorker);
		sender.transform = new RTCRtpScriptTransform(this.ownWorker, {nativeFramesId: this.id});
	}

	follow(sender: Pick<RTCRtpSender, 'getStats'>): void {
		clearInterval(this.following);
		if (this.closed) return;
		this.sendTarget(sendBitrate(undefined, this.maxBitrateBps));
		this.following = setInterval(async () => {
			const limit = connectionLimit(await sender.getStats().catch(() => undefined));
			if (limit !== undefined) this.sendTarget(sendBitrate(limit, this.maxBitrateBps));
		}, FOLLOW_MS);
	}

	close(): void {
		if (this.closed) return;
		clearInterval(this.following);
		this.post({kind: 'closeNativeFrames', data: {id: this.id}});
		this.closed = true;
		this.ownWorker?.terminate();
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
export function sendBitrate(connectionLimitBps: number | undefined, maxBitrateBps: number): number {
	const wanted = connectionLimitBps === undefined ? START_BITRATE_BPS : connectionLimitBps * CONNECTION_SHARE;
	return Math.round(Math.min(wanted, maxBitrateBps));
}

function connectionLimit(stats: RTCStatsReport | undefined): number | undefined {
	let selected: string | undefined;
	stats?.forEach((entry) => {
		if (entry.type === 'transport' && entry.selectedCandidatePairId) selected = entry.selectedCandidatePairId;
	});
	if (selected === undefined) return undefined;
	let limit: number | undefined;
	stats?.forEach((entry) => {
		if (entry.type === 'candidate-pair' && entry.id === selected) limit = entry.availableOutgoingBitrate;
	});
	return limit;
}

export function publishedSize(options: {nativeFrames?: NativeFrames}, track: Size): Size {
	const {nativeFrames} = options;
	return nativeFrames ? {width: nativeFrames.width, height: nativeFrames.height} : track;
}
