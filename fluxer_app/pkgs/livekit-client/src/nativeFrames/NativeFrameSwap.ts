// SPDX-License-Identifier: AGPL-3.0-or-later

export const PLACEHOLDER_WIDTH = 128;
export const PLACEHOLDER_HEIGHT = 72;

const FRAMES_WAITING_MAX = 4;
const EXTRA_PLACEHOLDER_MS = 8;
const KEEP_ALIVE_MS = 100;
const PAUSE_AFTER_MS = 500;
const KEY_FRAME_RETRY_MS = 1000;

export type ToEngine = {kind: 'keyFrame'} | {kind: 'paused'; paused: boolean} | {kind: 'target'; bitrateBps: number};

export interface FromEngine {
	kind: 'frame';
	data: Uint8Array;
	key: boolean;
}

/**
 * Puts finished video from the native capture engine into a LiveKit track. The track itself encodes a tiny
 * placeholder, and each encoded placeholder frame leaves with an engine frame's data in place of its own.
 */
export class NativeFrameSwap {
	private readonly waiting: Array<FromEngine> = [];
	private readonly writer: WritableStreamDefaultWriter<VideoFrame>;
	private readonly keepAlive: ReturnType<typeof setInterval>;
	private extra: ReturnType<typeof setTimeout> | undefined;
	private sender = 0;
	private needsKey = true;
	private keyAskedAt: number | undefined;
	private live = false;
	private paused = false;
	private closed = false;
	private lastSentAt = performance.now();
	private lastPlaceholderAt = Number.NEGATIVE_INFINITY;

	constructor(
		private readonly port: MessagePort,
		placeholder: WritableStream<VideoFrame>,
		private readonly makeFrame: () => VideoFrame = makePlaceholder,
	) {
		this.writer = placeholder.getWriter();
		this.writer.closed.catch(() => {});
		port.onmessage = (event: MessageEvent<FromEngine>) => this.onEngineFrame(event.data);
		this.keepAlive = setInterval(() => this.onKeepAlive(), KEEP_ALIVE_MS);
	}

	/** Called again after a reconnect. The newest sender gets the video, and any older one gets nothing. */
	attach(encoded: ReadableStream<RTCEncodedVideoFrame>): ReadableStream<RTCEncodedVideoFrame> {
		const sender = ++this.sender;
		this.live = false;
		return encoded.pipeThrough(
			new TransformStream<RTCEncodedVideoFrame, RTCEncodedVideoFrame>({
				transform: (frame, controller) => {
					if (sender === this.sender && !this.closed && this.fill(frame)) controller.enqueue(frame);
				},
			}),
		);
	}

	setTarget(bitrateBps: number): void {
		this.tell({kind: 'target', bitrateBps});
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		clearInterval(this.keepAlive);
		clearTimeout(this.extra);
		this.waiting.length = 0;
		this.port.onmessage = null;
		this.port.close();
		this.writer.close().catch(() => {});
	}

	private fill(placeholder: RTCEncodedVideoFrame): boolean {
		this.lastSentAt = performance.now();
		if (!this.live || this.paused) {
			this.resume();
		} else if (placeholder.type === 'key') {
			// Chromium makes a key frame when a viewer asked for one.
			this.askForKeyFrame();
		}
		const next = this.waiting.shift();
		if (next === undefined) return false;
		placeholder.data = exactBuffer(next.data);
		return true;
	}

	private resume(): void {
		this.live = true;
		this.waiting.length = 0;
		this.needsKey = true;
		this.keyAskedAt = undefined;
		if (this.paused) {
			this.paused = false;
			this.tell({kind: 'paused', paused: false});
		}
		this.askForKeyFrame();
	}

	private onEngineFrame(frame: FromEngine): void {
		if (this.closed || !this.live || this.paused) return;
		if (frame.key) {
			this.waiting.length = 0;
			this.needsKey = false;
			this.keyAskedAt = undefined;
		} else if (this.needsKey) {
			this.askForKeyFrame();
			return;
		} else if (this.waiting.length >= FRAMES_WAITING_MAX) {
			this.waiting.length = 0;
			this.needsKey = true;
			this.askForKeyFrame();
			return;
		}
		this.waiting.push(frame);
		this.writePlaceholder();
		this.scheduleExtra();
	}

	/** A skipped placeholder would otherwise leave every later frame one frame late. */
	private scheduleExtra(): void {
		if (this.extra !== undefined || this.waiting.length < 2) return;
		this.extra = setTimeout(() => {
			this.extra = undefined;
			if (this.closed || this.waiting.length < 2) return;
			this.writePlaceholder();
			this.scheduleExtra();
		}, EXTRA_PLACEHOLDER_MS);
	}

	/** Chromium encodes nothing while nobody watches, so a placeholder that comes out is how a viewer is noticed. */
	private onKeepAlive(): void {
		const now = performance.now();
		if (now - this.lastPlaceholderAt >= KEEP_ALIVE_MS) this.writePlaceholder();
		if (!this.paused && now - this.lastSentAt >= PAUSE_AFTER_MS) {
			this.paused = true;
			this.waiting.length = 0;
			this.tell({kind: 'paused', paused: true});
		}
	}

	private askForKeyFrame(): void {
		const now = performance.now();
		if (this.keyAskedAt !== undefined && now - this.keyAskedAt < KEY_FRAME_RETRY_MS) return;
		this.keyAskedAt = now;
		this.tell({kind: 'keyFrame'});
	}

	private writePlaceholder(): void {
		this.lastPlaceholderAt = performance.now();
		const frame = this.makeFrame();
		this.writer.write(frame).catch(() => frame.close());
	}

	private tell(message: ToEngine): void {
		if (!this.closed) this.port.postMessage(message);
	}
}

function exactBuffer(data: Uint8Array): ArrayBuffer {
	if (data.byteOffset === 0 && data.byteLength === data.buffer.byteLength) return data.buffer as ArrayBuffer;
	return data.slice().buffer as ArrayBuffer;
}

let placeholders = 0;

/** Changes a little each time: a still picture could be skipped, and a jump would make Chromium add a key frame. */
export function placeholderShade(index: number): number {
	const step = index % 400;
	return 16 + (step < 200 ? step : 400 - step);
}

function makePlaceholder(): VideoFrame {
	return new VideoFrame(
		new Uint8Array((PLACEHOLDER_WIDTH * PLACEHOLDER_HEIGHT * 3) / 2).fill(placeholderShade(placeholders++)),
		{
			format: 'I420',
			codedWidth: PLACEHOLDER_WIDTH,
			codedHeight: PLACEHOLDER_HEIGHT,
			timestamp: Math.round(performance.now() * 1000),
		},
	);
}
