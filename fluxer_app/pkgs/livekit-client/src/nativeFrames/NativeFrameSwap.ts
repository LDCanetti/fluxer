// SPDX-License-Identifier: AGPL-3.0-or-later

export const PLACEHOLDER_WIDTH = 128;
export const PLACEHOLDER_HEIGHT = 72;

const FRAMES_WAITING_MAX = 4;
const EXTRA_PLACEHOLDER_MS = 8;
const KEEP_ALIVE_MS = 100;
const PAUSE_AFTER_MS = 500;
const KEY_FRAME_RETRY_MS = 1000;

export type NativeCodec = 'h264' | 'av1';

export type ToEngine = {kind: 'keyFrame'} | {kind: 'paused'; paused: boolean} | {kind: 'target'; bitrateBps: number};

export interface FromEngine {
	kind: 'frame';
	data: Uint8Array;
	key: boolean;
	/** H.264 when missing. */
	codec?: NativeCodec;
}

interface HeldPlaceholder {
	readonly frame: RTCEncodedVideoFrame;
	readonly settle: (filled: boolean) => void;
}

/**
 * Puts finished video from the native capture engine into a LiveKit track. The track itself encodes a tiny
 * placeholder, and each encoded placeholder frame leaves with an engine frame's data in place of its own.
 *
 * AV1 viewers count the placeholder's frames, and lose the picture when one is missing or when a key frame isn't one.
 * So an AV1 placeholder waits for its engine frame, where an H.264 one is dropped.
 */
export class NativeFrameSwap {
	private readonly waiting: Array<FromEngine> = [];
	private readonly writer: WritableStreamDefaultWriter<VideoFrame>;
	private readonly keepAlive: ReturnType<typeof setInterval>;
	private held: HeldPlaceholder | undefined;
	private extra: ReturnType<typeof setTimeout> | undefined;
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
		private codec: NativeCodec = 'h264',
	) {
		this.writer = placeholder.getWriter();
		this.writer.closed.catch(() => {});
		port.onmessage = (event: MessageEvent<FromEngine>) => this.onEngineFrame(event.data);
		this.keepAlive = setInterval(() => this.onKeepAlive(), KEEP_ALIVE_MS);
	}

	/** The next frame may go to a different sender, so its viewers need a key frame first. */
	restart(sameSender = false): void {
		if (sameSender && this.held !== undefined) {
			this.startOver();
			return;
		}
		this.live = false;
		this.release();
	}

	/** The waiting placeholder's sender no longer carries this video. */
	release(): void {
		this.settleHeld(false);
	}

	setCodec(codec: NativeCodec): void {
		if (this.closed || codec === this.codec) return;
		this.codec = codec;
		this.release();
		// A key frame asked for earlier would still be one of the old codec.
		this.keyAskedAt = undefined;
		this.startOver();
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
		this.release();
		this.port.onmessage = null;
		this.port.close();
		this.writer.close().catch(() => {});
	}

	/** Gives false when there is nothing to send in place of this frame. For AV1 the answer may have to wait. */
	fill(placeholder: RTCEncodedVideoFrame): boolean | Promise<boolean> {
		if (this.closed) return false;
		this.lastSentAt = performance.now();
		if (!this.live || this.paused) {
			this.resume();
		} else if (placeholder.type === 'key') {
			// Chromium makes a key frame when a viewer asked for one.
			if (this.codec === 'av1') this.startOver();
			else this.askForKeyFrame();
		}
		const next = this.waiting.shift();
		if (next === undefined) return this.codec === 'av1' && this.hold(placeholder);
		placeholder.data = exactBuffer(next.data);
		return true;
	}

	private hold(frame: RTCEncodedVideoFrame): Promise<boolean> {
		this.release();
		return new Promise((settle) => {
			this.held = {frame, settle};
		});
	}

	private settleHeld(filled: boolean): void {
		const {held} = this;
		if (held === undefined) return;
		this.held = undefined;
		// The wait itself must not count as time without viewers.
		this.lastSentAt = performance.now();
		held.settle(filled);
	}

	private resume(): void {
		this.live = true;
		this.keyAskedAt = undefined;
		if (this.paused) {
			this.paused = false;
			this.tell({kind: 'paused', paused: false});
		}
		this.startOver();
	}

	/** Nothing leaves before the engine's next key frame. */
	private startOver(): void {
		this.waiting.length = 0;
		this.needsKey = true;
		this.askForKeyFrame();
	}

	private onEngineFrame(frame: FromEngine): void {
		if (this.closed || !this.live || this.paused || (frame.codec ?? 'h264') !== this.codec) return;
		if (frame.key) {
			this.waiting.length = 0;
			this.needsKey = false;
			this.keyAskedAt = undefined;
		} else if (this.needsKey) {
			this.askForKeyFrame();
			return;
		} else if (this.waiting.length >= FRAMES_WAITING_MAX) {
			this.startOver();
			return;
		}
		if (this.held === undefined) {
			this.waiting.push(frame);
		} else {
			this.held.frame.data = exactBuffer(frame.data);
			this.settleHeld(true);
		}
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
		if (this.held !== undefined) return;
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
		const frame = makePlaceholder();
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
