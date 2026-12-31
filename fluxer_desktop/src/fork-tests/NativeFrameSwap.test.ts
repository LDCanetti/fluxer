// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {KEY_PROVIDER_DEFAULTS} from '../../../fluxer_app/pkgs/livekit-client/src/e2ee/constants.ts';
import {createKeyMaterialFromString} from '../../../fluxer_app/pkgs/livekit-client/src/e2ee/utils.ts';
import {
	encryptionEnabledMap,
	FrameCryptor,
} from '../../../fluxer_app/pkgs/livekit-client/src/e2ee/worker/FrameCryptor.ts';
import {ParticipantKeyHandler} from '../../../fluxer_app/pkgs/livekit-client/src/e2ee/worker/ParticipantKeyHandler.ts';
import {
	NativeFrameSwap,
	placeholderShade,
} from '../../../fluxer_app/pkgs/livekit-client/src/nativeFrames/NativeFrameSwap.ts';
import {
	BitrateSteps,
	encryptedFeed,
	type NativeCodec,
	NativeFrames,
	nativePublishOptions,
	nativeSize,
	prepareSender,
	replaceSenderTrack,
	sendBitrate,
	setNativeFrames,
	setSharedWorker,
	settleNativeCodec,
} from '../../../fluxer_app/pkgs/livekit-client/src/nativeFrames/NativeFrames.ts';
import {
	handleNativeFramesMessage,
	withNativeFrames,
} from '../../../fluxer_app/pkgs/livekit-client/src/nativeFrames/nativeFrameSwaps.ts';
import {
	previewTrackOf,
	setPreviewTrack,
} from '../../../fluxer_app/pkgs/livekit-client/src/nativeFrames/previewTracks.ts';
import {applyVideoStartBitrate} from '../../../fluxer_app/pkgs/livekit-client/src/room/PCTransport.ts';

class FakePort {
	onmessage: ((event: {data: unknown}) => void) | null = null;
	readonly sent: Array<{kind: string; paused?: boolean; bitrateBps?: number}> = [];
	closed = false;

	postMessage(message: {kind: string}): void {
		this.sent.push(message);
	}

	close(): void {
		this.closed = true;
	}

	frame(name: string, key = false, codec?: NativeCodec): void {
		this.onmessage?.({data: {kind: 'frame', data: new TextEncoder().encode(name), key, codec}});
	}

	count(kind: string): number {
		return this.sent.filter((message) => message.kind === kind).length;
	}
}

interface FakeEncodedFrame {
	type: 'key' | 'delta';
	data: ArrayBuffer;
}

vi.stubGlobal(
	'VideoFrame',
	class {
		close() {}
	},
);

let lastId = 0;
const post = (kind: string, data: unknown) => expect(handleNativeFramesMessage({kind, data})).toBe(true);

function harness(codec?: NativeCodec) {
	const port = new FakePort();
	const written: Array<unknown> = [];
	const placeholder = new WritableStream<unknown>({
		write(frame) {
			written.push(frame);
		},
	});
	const swap = `swap-${++lastId}`;
	post('nativeFrames', {id: swap, port, placeholder, codec});
	return {port, written, swap};
}

function sender(swap: string | undefined) {
	const feed = `feed-${++lastId}`;
	post('routeNativeFrames', {feed, id: swap});
	let push: ReadableStreamDefaultController<FakeEncodedFrame> | undefined;
	const encoded = new ReadableStream<FakeEncodedFrame>({
		start(controller) {
			push = controller;
		},
	});
	const out: Array<string> = [];
	void withNativeFrames(encoded as never, feed)
		.pipeTo(
			new WritableStream({
				write(frame: FakeEncodedFrame) {
					out.push(new TextDecoder().decode(frame.data));
				},
			}) as never,
		)
		.catch(() => {});
	return {
		out,
		feed,
		async placeholder(type: 'key' | 'delta' = 'delta', name = 'placeholder') {
			push?.enqueue({type, data: new TextEncoder().encode(name).buffer as ArrayBuffer});
			await vi.advanceTimersByTimeAsync(0);
		},
	};
}

describe('NativeFrameSwap', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('replaces placeholder data with engine data in order', async () => {
		const {port, swap} = harness();
		const {out, placeholder} = sender(swap);
		await placeholder('key');
		port.frame('a', true);
		await placeholder();
		port.frame('b');
		await placeholder();
		port.frame('c');
		await placeholder();
		expect(out).toEqual(['a', 'b', 'c']);
	});

	it('drops engine frames until the first key frame', async () => {
		const {port, swap} = harness();
		const {out, placeholder} = sender(swap);
		await placeholder('key');
		port.frame('a');
		await placeholder();
		port.frame('b', true);
		await placeholder();
		expect(out).toEqual(['b']);
	});

	it('writes one placeholder for each engine frame', async () => {
		const {port, written, swap} = harness();
		const {placeholder} = sender(swap);
		await placeholder('key');
		const before = written.length;
		port.frame('a', true);
		await vi.advanceTimersByTimeAsync(1);
		await placeholder();
		port.frame('b');
		await vi.advanceTimersByTimeAsync(1);
		await placeholder();
		expect(written.length - before).toBe(2);
	});

	it('writes extra placeholders while more than one engine frame waits', async () => {
		const {port, written, swap} = harness();
		const {placeholder} = sender(swap);
		await placeholder('key');
		port.frame('a', true);
		port.frame('b');
		await vi.advanceTimersByTimeAsync(1);
		const before = written.length;
		await vi.advanceTimersByTimeAsync(20);
		expect(written.length).toBeGreaterThan(before);
	});

	it('asks the engine for a key frame when the placeholder makes one', async () => {
		const {port, swap} = harness();
		const {placeholder} = sender(swap);
		await placeholder('key');
		port.frame('a', true);
		await placeholder();
		const before = port.count('keyFrame');
		await placeholder('key');
		expect(port.count('keyFrame')).toBe(before + 1);
	});

	it('asks once while a key frame is on its way, and again if it never comes', async () => {
		const {port, swap} = harness();
		const {placeholder} = sender(swap);
		await placeholder('key');
		port.frame('a', true);
		await placeholder();
		const before = port.count('keyFrame');
		await placeholder('key');
		await placeholder('key');
		expect(port.count('keyFrame')).toBe(before + 1);
		await vi.advanceTimersByTimeAsync(1000);
		await placeholder('key');
		expect(port.count('keyFrame')).toBe(before + 2);
	});

	it('skips to the next key frame when more than 4 frames wait', async () => {
		const {port, swap} = harness();
		const {out, placeholder} = sender(swap);
		await placeholder('key');
		port.frame('a', true);
		await placeholder();
		const before = port.count('keyFrame');
		for (const name of ['b', 'c', 'd', 'e', 'f']) port.frame(name);
		expect(port.count('keyFrame')).toBe(before + 1);
		port.frame('g');
		await placeholder();
		port.frame('h', true);
		await placeholder();
		expect(out).toEqual(['a', 'h']);
	});

	it('goes straight to a key frame that arrives behind waiting frames', async () => {
		const {port, swap} = harness();
		const {out, placeholder} = sender(swap);
		await placeholder('key');
		port.frame('a', true);
		await placeholder();
		port.frame('b');
		port.frame('c', true);
		await placeholder();
		expect(out).toEqual(['a', 'c']);
	});

	it('pauses the engine after 500 ms without placeholder frames, and resumes with a key frame', async () => {
		const {port, swap} = harness();
		const {out, placeholder} = sender(swap);
		await placeholder('key');
		port.frame('a', true);
		await placeholder();
		await vi.advanceTimersByTimeAsync(700);
		expect(port.sent.at(-1)).toEqual({kind: 'paused', paused: true});
		port.frame('late');
		const keysBefore = port.count('keyFrame');
		await placeholder();
		expect(port.sent).toContainEqual({kind: 'paused', paused: false});
		expect(port.count('keyFrame')).toBe(keysBefore + 1);
		port.frame('b');
		await placeholder();
		port.frame('c', true);
		await placeholder();
		expect(out).toEqual(['a', 'c']);
	});

	it('keeps writing placeholders while paused, so it notices the next viewer', async () => {
		const {written, swap} = harness();
		sender(swap);
		await vi.advanceTimersByTimeAsync(1000);
		const before = written.length;
		await vi.advanceTimersByTimeAsync(500);
		expect(written.length - before).toBeGreaterThanOrEqual(4);
	});

	it('passes a new target on while paused, because it may not be sent again', async () => {
		const {port, swap} = harness();
		await vi.advanceTimersByTimeAsync(700);
		expect(port.sent.at(-1)).toEqual({kind: 'paused', paused: true});
		post('nativeFramesTarget', {id: swap, bitrateBps: 5_000_000});
		expect(port.sent.at(-1)).toEqual({kind: 'target', bitrateBps: 5_000_000});
	});

	it('does not pause a share whose picture stands still', async () => {
		const {port, written, swap} = harness();
		const {placeholder} = sender(swap);
		await placeholder('key');
		port.frame('a', true);
		await placeholder();
		for (let i = 0; i < 20; i++) {
			const before = written.length;
			await vi.advanceTimersByTimeAsync(100);
			if (written.length > before) await placeholder();
		}
		expect(port.sent).not.toContainEqual({kind: 'paused', paused: true});
	});

	it('drops the placeholder frame when no engine frame is ready', async () => {
		const {swap} = harness();
		const {out, placeholder} = sender(swap);
		await placeholder('key');
		await placeholder();
		expect(out).toEqual([]);
	});

	it('continues on a new sender after a reconnect, starting with a key frame', async () => {
		const {port, swap} = harness();
		const first = sender(swap);
		await first.placeholder('key');
		port.frame('a', true);
		await first.placeholder();
		await vi.advanceTimersByTimeAsync(1000);
		const before = port.count('keyFrame');
		const second = sender(swap);
		await second.placeholder('key');
		expect(port.count('keyFrame')).toBe(before + 1);
		port.frame('b');
		await second.placeholder();
		port.frame('c', true);
		await first.placeholder();
		await second.placeholder();
		expect(first.out).toEqual(['a']);
		expect(second.out).toEqual(['c']);
	});

	it('switches a live sender from its own video to native frames, and back', async () => {
		const {port, swap} = harness();
		const {out, feed, placeholder} = sender(undefined);
		await placeholder('key', 'chromium 1');
		post('routeNativeFrames', {feed, id: swap});
		await placeholder('delta', 'chromium 2');
		port.frame('native', true);
		await placeholder();
		post('routeNativeFrames', {feed});
		await placeholder('key', 'chromium 3');
		expect(out).toEqual(['chromium 1', 'native', 'chromium 3']);
	});

	it('switches a live sender from one native share to another', async () => {
		const first = harness();
		const second = harness();
		const {out, feed, placeholder} = sender(first.swap);
		await placeholder('key');
		first.port.frame('first', true);
		await placeholder();
		post('routeNativeFrames', {feed, id: second.swap});
		post('closeNativeFrames', {id: first.swap});
		await placeholder();
		second.port.frame('second', true);
		await placeholder();
		expect(out).toEqual(['first', 'second']);
	});

	it('shows viewers nothing, not the placeholder, once the share is closed', async () => {
		const {swap} = harness();
		const {out, placeholder} = sender(swap);
		post('closeNativeFrames', {id: swap});
		await placeholder('key');
		expect(out).toEqual([]);
	});

	it('passes the bitrate on, and stops everything when closed', async () => {
		const {port, written, swap} = harness();
		post('nativeFramesTarget', {id: swap, bitrateBps: 5_000_000});
		expect(port.sent).toContainEqual({kind: 'target', bitrateBps: 5_000_000});
		post('closeNativeFrames', {id: swap});
		expect(port.closed).toBe(true);
		const before = written.length;
		await vi.advanceTimersByTimeAsync(1000);
		expect(written.length).toBe(before);
	});
});

describe('NativeFrameSwap with AV1', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	/** A share that viewers already see, with nothing waiting on either side. */
	async function running() {
		const {port, written, swap} = harness('av1');
		const viewers = sender(swap);
		await viewers.placeholder('key');
		port.frame('a', true, 'av1');
		await vi.advanceTimersByTimeAsync(0);
		expect(viewers.out).toEqual(['a']);
		return {port, written, swap, ...viewers};
	}

	it('holds a key placeholder until the engine has a new key frame', async () => {
		const {port, out, placeholder} = await running();
		port.frame('old 1', false, 'av1');
		port.frame('old 2', false, 'av1');
		const before = port.count('keyFrame');
		await placeholder('key');
		expect(port.count('keyFrame')).toBe(before + 1);
		port.frame('old 3', false, 'av1');
		await vi.advanceTimersByTimeAsync(0);
		expect(out).toEqual(['a']);
		port.frame('b', true, 'av1');
		await vi.advanceTimersByTimeAsync(0);
		expect(out).toEqual(['a', 'b']);
		port.frame('c', false, 'av1');
		await placeholder();
		expect(out).toEqual(['a', 'b', 'c']);
	});

	it('asks again when the key frame for a waiting placeholder never comes', async () => {
		const {port, placeholder} = await running();
		await placeholder('key');
		const before = port.count('keyFrame');
		await vi.advanceTimersByTimeAsync(1000);
		port.frame('b', false, 'av1');
		expect(port.count('keyFrame')).toBe(before + 1);
	});

	it('never drops a placeholder: it leaves with the next engine frame, in order', async () => {
		const {port, out, placeholder} = await running();
		await placeholder();
		await placeholder();
		expect(out).toEqual(['a']);
		port.frame('b', false, 'av1');
		port.frame('c', false, 'av1');
		port.frame('d', false, 'av1');
		await placeholder();
		expect(out).toEqual(['a', 'b', 'c', 'd']);
	});

	it('writes no keep-alive while a placeholder waits, and does not call that paused', async () => {
		const {port, written, out, placeholder} = await running();
		await placeholder();
		const before = written.length;
		await vi.advanceTimersByTimeAsync(3000);
		expect(written).toHaveLength(before);
		expect(port.count('paused')).toBe(0);
		port.frame('b', false, 'av1');
		await vi.advanceTimersByTimeAsync(400);
		expect(out).toEqual(['a', 'b']);
		expect(port.count('paused')).toBe(0);
		await vi.advanceTimersByTimeAsync(300);
		expect(port.sent.at(-1)).toEqual({kind: 'paused', paused: true});
	});

	it('takes only frames of its own codec, and starts a new codec with a key frame', async () => {
		const {port, swap, out, placeholder} = await running();
		port.frame('early', true, 'h264');
		port.frame('unmarked', true);
		port.frame('stale', false, 'av1');
		const before = port.count('keyFrame');
		post('nativeFramesCodec', {id: swap, codec: 'h264'});
		expect(port.count('keyFrame')).toBe(before + 1);
		port.frame('late', true, 'av1');
		port.frame('delta', false, 'h264');
		await placeholder();
		expect(out).toEqual(['a']);
		port.frame('b', true, 'h264');
		port.frame('c');
		await placeholder();
		await placeholder();
		expect(out).toEqual(['a', 'b', 'c']);
	});

	it('asks for a key frame of the new codec even when one of the old codec is on its way', async () => {
		const {port, swap, placeholder} = await running();
		await placeholder('key');
		const before = port.count('keyFrame');
		post('nativeFramesCodec', {id: swap, codec: 'h264'});
		expect(port.count('keyFrame')).toBe(before + 1);
	});

	it.each<[string, (swap: string, feed: string) => void]>([
		['the share closes', (swap) => post('closeNativeFrames', {id: swap})],
		['a new sender takes the share over', (swap) => sender(swap)],
		['the sender goes back to its own video', (_swap, feed) => post('routeNativeFrames', {feed})],
		['the codec changes', (swap) => post('nativeFramesCodec', {id: swap, codec: 'h264'})],
	])('lets a waiting placeholder go, unseen, when %s', async (_name, happen) => {
		const {swap, feed, out, placeholder} = await running();
		await placeholder();
		happen(swap, feed);
		// The stream moves on: a video frame behind the waiting one still arrives.
		post('routeNativeFrames', {feed});
		await placeholder('key', 'own video');
		expect(out).toEqual(['a', 'own video']);
	});

	it('answers a released placeholder with false', async () => {
		const port = new FakePort();
		const swap = new NativeFrameSwap(port as never, new WritableStream(), 'av1');
		for (const release of [() => swap.restart(), () => swap.release(), () => swap.close()]) {
			const filled = swap.fill({type: 'delta', data: new ArrayBuffer(1)} as never);
			expect(filled).toBeInstanceOf(Promise);
			release();
			expect(await filled).toBe(false);
		}
		expect(swap.fill({type: 'key', data: new ArrayBuffer(1)} as never)).toBe(false);
	});

	it("keeps the new sender's placeholder when the older sender's is let go", async () => {
		const {port, swap, placeholder, feed, out} = await running();
		await placeholder();
		const second = sender(swap);
		await second.placeholder('key');
		await placeholder();
		post('routeNativeFrames', {feed});
		port.frame('b', true, 'av1');
		await vi.advanceTimersByTimeAsync(0);
		expect(out).toEqual(['a']);
		expect(second.out).toEqual(['b']);
	});

	it('keeps a waiting placeholder when the same share is routed to its sender again', async () => {
		const {port, swap, feed, out, placeholder} = await running();
		await placeholder();
		const asked = port.count('keyFrame');
		post('routeNativeFrames', {feed, id: swap});
		expect(port.count('keyFrame')).toBe(asked + 1);
		port.frame('old', false, 'av1');
		await vi.advanceTimersByTimeAsync(0);
		expect(out).toEqual(['a']);
		port.frame('b', true, 'av1');
		await vi.advanceTimersByTimeAsync(0);
		port.frame('c', false, 'av1');
		await placeholder();
		expect(out).toEqual(['a', 'b', 'c']);
	});

	it('starts over with a key frame when nothing waits while its share is routed again', async () => {
		const {port, swap, feed, out, placeholder} = await running();
		post('routeNativeFrames', {feed, id: swap});
		await placeholder();
		port.frame('old', false, 'av1');
		port.frame('b', true, 'av1');
		await vi.advanceTimersByTimeAsync(0);
		expect(out).toEqual(['a', 'b']);
	});

	it('carries a waiting placeholder over to another share on the same sender', async () => {
		const {swap, feed, out, placeholder} = await running();
		const next = harness('av1');
		await placeholder();
		post('routeNativeFrames', {feed, id: next.swap});
		post('closeNativeFrames', {id: swap});
		await vi.advanceTimersByTimeAsync(0);
		next.port.frame('b', true, 'av1');
		await vi.advanceTimersByTimeAsync(0);
		expect(out).toEqual(['a', 'b']);
	});

	it('answers at once for H.264', () => {
		const port = new FakePort();
		const swap = new NativeFrameSwap(port as never, new WritableStream());
		const placeholder = (type: string) => ({type, data: new ArrayBuffer(1)}) as never;
		expect(swap.fill(placeholder('key'))).toBe(false);
		port.frame('a', true, 'h264');
		expect(swap.fill(placeholder('delta'))).toBe(true);
		expect(swap.fill(placeholder('delta'))).toBe(false);
		swap.close();
	});
});

describe('placeholder picture', () => {
	it('changes a little every time, so Chromium neither skips it nor sees a new scene', () => {
		for (let i = 0; i < 1000; i++) {
			expect(Math.abs(placeholderShade(i + 1) - placeholderShade(i))).toBe(1);
			expect(placeholderShade(i)).toBeGreaterThanOrEqual(16);
			expect(placeholderShade(i)).toBeLessThanOrEqual(235);
		}
	});
});

describe('encryption', () => {
	it("a swapped frame decrypts to the engine's bytes", async () => {
		const {port, swap} = harness();
		const makeCryptor = async (identity: string) => {
			const keys = new ParticipantKeyHandler(identity, {...KEY_PROVIDER_DEFAULTS, sharedKey: true});
			await keys.setKey(await createKeyMaterialFromString('a shared key for the test'));
			encryptionEnabledMap.set(identity, true);
			return new FrameCryptor({participantIdentity: identity, keys, keyProviderOptions: KEY_PROVIDER_DEFAULTS});
		};
		const sending = await makeCryptor('sender');
		const receiving = await makeCryptor('viewer');
		// A start code, an IDR slice header and a payload.
		const picture = Uint8Array.from([0, 0, 0, 1, 0x65, ...Array.from({length: 400}, (_, i) => (i * 7) % 251)]);

		let push: ReadableStreamDefaultController<unknown> | undefined;
		const encoded = new ReadableStream({
			start(controller) {
				push = controller;
			},
		});
		const network = new TransformStream();
		const seen: Array<Uint8Array> = [];
		const wire: Array<Uint8Array> = [];
		post('routeNativeFrames', {feed: 'encrypted', id: swap});
		sending.setupTransform(
			'encode',
			withNativeFrames(encoded as never, 'encrypted') as never,
			network.writable,
			'share',
			'h264',
		);
		const tapped = network.readable.pipeThrough(
			new TransformStream({
				transform(frame: {data: ArrayBuffer}, controller) {
					wire.push(new Uint8Array(frame.data.slice(0)));
					controller.enqueue(frame);
				},
			}),
		);
		receiving.setupTransform(
			'decode',
			tapped,
			new WritableStream({
				write(frame: {data: ArrayBuffer}) {
					seen.push(new Uint8Array(frame.data));
				},
			}),
			'share',
			'h264',
		);
		const frame = (type: string) => ({
			type,
			timestamp: 1000,
			data: new Uint8Array(40).buffer,
			getMetadata: () => ({synchronizationSource: 1, payloadType: 96}),
		});
		push?.enqueue(frame('key'));
		await vi.waitFor(() => expect(port.count('keyFrame')).toBeGreaterThan(0));
		port.onmessage?.({data: {kind: 'frame', data: picture, key: true}});
		push?.enqueue(frame('delta'));
		await vi.waitFor(() => expect(seen).toHaveLength(1));
		expect(Buffer.from(seen[0])).toEqual(Buffer.from(picture));
		expect(Buffer.from(wire[0]).includes(Buffer.from(picture.slice(100, 200)))).toBe(false);
		post('closeNativeFrames', {id: swap});
	});
});

describe('encryption with AV1', () => {
	it("a key frame and a delta decrypt to the engine's bytes", async () => {
		const {port, swap} = harness('av1');
		const makeCryptor = async (identity: string) => {
			const keys = new ParticipantKeyHandler(identity, {...KEY_PROVIDER_DEFAULTS, sharedKey: true});
			await keys.setKey(await createKeyMaterialFromString('a shared key for the test'));
			encryptionEnabledMap.set(identity, true);
			return new FrameCryptor({participantIdentity: identity, keys, keyProviderOptions: KEY_PROVIDER_DEFAULTS});
		};
		const sending = await makeCryptor('av1 sender');
		const receiving = await makeCryptor('av1 viewer');
		const payload = (seed: number) => Array.from({length: 300}, (_, i) => (i * seed) % 251);
		// Each unit is a header, its size (300 takes two bytes) and its content.
		const frameUnit = (seed: number) => [0x32, 0xac, 0x02, ...payload(seed)];
		const key = Uint8Array.from([0x0a, 0x04, 0x00, 0x00, 0x00, 0x2a, ...frameUnit(7)]);
		const delta = Uint8Array.from(frameUnit(11));

		let push: ReadableStreamDefaultController<unknown> | undefined;
		const encoded = new ReadableStream({
			start(controller) {
				push = controller;
			},
		});
		const network = new TransformStream();
		const wire: Array<Uint8Array> = [];
		const seen: Array<Uint8Array> = [];
		post('routeNativeFrames', {feed: 'encrypted av1', id: swap});
		sending.setupTransform(
			'encode',
			withNativeFrames(encoded as never, 'encrypted av1') as never,
			network.writable,
			'share',
			'av1',
		);
		const tapped = network.readable.pipeThrough(
			new TransformStream({
				transform(frame: {data: ArrayBuffer}, controller) {
					wire.push(new Uint8Array(frame.data.slice(0)));
					controller.enqueue(frame);
				},
			}),
		);
		receiving.setupTransform(
			'decode',
			tapped,
			new WritableStream({
				write(frame: {data: ArrayBuffer}) {
					seen.push(new Uint8Array(frame.data));
				},
			}),
			'share',
			'av1',
		);
		const frame = (type: string, timestamp: number) => ({
			type,
			timestamp,
			data: new Uint8Array(40).buffer,
			getMetadata: () => ({synchronizationSource: 1, payloadType: 45}),
		});
		push?.enqueue(frame('key', 1000));
		await vi.waitFor(() => expect(port.count('keyFrame')).toBeGreaterThan(0));
		port.onmessage?.({data: {kind: 'frame', data: key, key: true, codec: 'av1'}});
		port.onmessage?.({data: {kind: 'frame', data: delta, key: false, codec: 'av1'}});
		push?.enqueue(frame('delta', 2000));
		await vi.waitFor(() => expect(seen).toHaveLength(2));
		expect(seen.map((data) => Buffer.from(data))).toEqual([Buffer.from(key), Buffer.from(delta)]);
		expect(Buffer.from(wire[0]).includes(Buffer.from(key.slice(100, 200)))).toBe(false);
		expect(Buffer.from(wire[1]).includes(Buffer.from(delta.slice(100, 200)))).toBe(false);
		post('closeNativeFrames', {id: swap});
	});
});

describe('publishing', () => {
	const make = (codec: NativeCodec = 'h264', onCodec?: (codec: NativeCodec) => void) => {
		const port = new FakePort();
		const placeholder = new WritableStream();
		const worker = {
			posted: [] as Array<{message: {kind: string; data: Record<string, unknown>}; transfer: Array<unknown>}>,
			terminated: false,
			postMessage(message: never, transfer: Array<unknown> = []) {
				this.posted.push({message, transfer});
			},
			terminate() {
				this.terminated = true;
			},
		};
		setSharedWorker(() => worker as never);
		const frames = new NativeFrames({
			port: port as never,
			placeholder: placeholder as never,
			width: 3440,
			height: 1440,
			maxBitrateBps: 13_000_000,
			codec,
			onCodec,
		});
		return {frames, worker, port, placeholder};
	};

	const encryptedFeedFor = (frames: NativeFrames, worker: unknown) => {
		const track = {};
		setNativeFrames(track as never, frames);
		const rtpSender = makeSender();
		encryptedFeed(rtpSender as never, worker as never);
		prepareSender(rtpSender as never, track as never, true);
	};

	const makeSender = () => ({
		transform: undefined as unknown,
		calls: [] as Array<string>,
		getParameters: () => ({encodings: [{}]}),
		async setParameters(_parameters: unknown, options?: {encodingOptions?: Array<{keyFrame?: boolean}>}) {
			if (options?.encodingOptions?.[0]?.keyFrame) this.calls.push('key frame');
		},
		async replaceTrack(track: {name: string} | null) {
			this.calls.push(`track ${track?.name}`);
		},
		getStats: async () => new Map(),
	});

	it("announces the engine's size instead of the placeholder's", () => {
		const {frames} = make();
		const track = {};
		expect(nativeSize(track as never)).toBeUndefined();
		setNativeFrames(track as never, frames);
		expect(nativeSize(track as never)).toEqual({width: 3440, height: 1440});
		frames.close();
	});

	it.each<NativeCodec>(['h264', 'av1'])('publishes a %s share as one layer', (codec) => {
		const {frames} = make(codec);
		const track = {};
		setNativeFrames(track as never, frames);
		const asked = {videoCodec: 'vp9', simulcast: true, backupCodec: true, scalabilityMode: 'L3T3_KEY'} as const;
		expect(nativePublishOptions(track as never, asked)).toMatchObject({
			videoCodec: codec,
			simulcast: false,
			backupCodec: false,
			scalabilityMode: undefined,
		});
		frames.close();
	});

	it('tells the engine about a new codec first, then the worker, and only when it changes', () => {
		const order: Array<string> = [];
		const {frames, worker} = make('av1', (codec) => order.push(`engine ${codec}`));
		encryptedFeedFor(frames, worker);
		expect(worker.posted[0].message).toMatchObject({kind: 'nativeFrames', data: {codec: 'av1'}});
		worker.postMessage = (message: never) => {
			const {kind, data} = message as {kind: string; data: {codec?: string}};
			order.push(`${kind} ${data.codec}`);
		};
		frames.setCodec('av1');
		expect(order).toEqual([]);
		frames.setCodec('h264');
		frames.setCodec('h264');
		expect(frames.codec).toBe('h264');
		expect(order).toEqual(['engine h264', 'nativeFramesCodec h264']);
		frames.close();
	});

	it('starts the worker with a codec that changed before publishing', () => {
		const {frames, worker} = make('av1');
		frames.setCodec('h264');
		encryptedFeedFor(frames, worker);
		expect(worker.posted[0].message).toMatchObject({kind: 'nativeFrames', data: {codec: 'h264'}});
		frames.close();
	});

	it('follows the codec that was settled on, and refuses one the engine cannot make', () => {
		const onCodec = vi.fn();
		const {frames} = make('av1', onCodec);
		const track = {};
		setNativeFrames(track as never, frames);
		settleNativeCodec(track as never, 'av1');
		expect(onCodec).not.toHaveBeenCalled();
		settleNativeCodec(track as never, 'h264');
		expect(onCodec.mock.calls).toEqual([['h264']]);
		expect(() => settleNativeCodec(track as never, 'vp8')).toThrow('a native share cannot be published as vp8');
		expect(frames.codec).toBe('h264');
		settleNativeCodec({} as never, 'vp8');
		frames.close();
	});

	it('hands its port to the worker once, also when the track is published again', () => {
		const {frames, worker, port, placeholder} = make();
		const track = {};
		setNativeFrames(track as never, frames);
		const feeds = [makeSender(), makeSender()].map((rtpSender) => {
			const feed = encryptedFeed(rtpSender as never, worker as never);
			prepareSender(rtpSender as never, track as never, true);
			return feed;
		});
		const kinds = worker.posted.map(({message}) => message.kind);
		expect(kinds.filter((kind) => kind === 'nativeFrames')).toHaveLength(1);
		expect(worker.posted[0].transfer).toEqual([port, placeholder]);
		const routes = worker.posted.filter(({message}) => message.kind === 'routeNativeFrames');
		expect(routes.map(({message}) => message.data)).toEqual(feeds.map((feed) => ({feed, id: frames.id})));
		frames.close();
		expect(worker.posted.at(-1)?.message.kind).toBe('closeNativeFrames');
		expect(worker.terminated).toBe(false);
	});

	it('waits for the encryption worker when the sender is published first', () => {
		const {frames, worker} = make();
		const track = {};
		setNativeFrames(track as never, frames);
		const rtpSender = makeSender();
		prepareSender(rtpSender as never, track as never, true);
		expect(rtpSender.transform).toBeUndefined();
		const feed = encryptedFeed(rtpSender as never, worker as never);
		expect(worker.posted.map(({message}) => message)).toContainEqual({
			kind: 'routeNativeFrames',
			data: {feed, id: frames.id},
		});
		frames.close();
	});

	it('uses the shared worker when the call is not encrypted, and leaves it running', () => {
		const {frames, worker} = make();
		class FakeTransform {}
		vi.stubGlobal('RTCRtpScriptTransform', FakeTransform);
		const track = {};
		setNativeFrames(track as never, frames);
		const rtpSender = makeSender();
		prepareSender(rtpSender as never, track as never, false);
		expect(rtpSender.transform).toBeInstanceOf(FakeTransform);
		frames.close();
		expect(worker.posted.at(-1)?.message.kind).toBe('closeNativeFrames');
		expect(worker.terminated).toBe(false);
	});

	it('refuses to switch a sender that was made without a transform, instead of showing the placeholder', async () => {
		const {frames} = make();
		const native = {name: 'native'};
		setNativeFrames(native as never, frames);
		const rtpSender = makeSender();
		await expect(replaceSenderTrack(rtpSender as never, native as never)).rejects.toThrow('cannot carry native frames');
		expect(rtpSender.calls).toEqual([]);
		frames.close();
	});

	it('leaves ordinary tracks alone', async () => {
		const rtpSender = makeSender();
		await replaceSenderTrack(rtpSender as never, {name: 'camera'} as never);
		expect(rtpSender.transform).toBeUndefined();
		expect(rtpSender.calls).toEqual(['track camera']);
	});

	it.each([true, false])(
		'never shows the placeholder when a live share switches (encrypted: %s)',
		async (encrypted) => {
			const {frames, worker} = make();
			vi.stubGlobal('RTCRtpScriptTransform', class {});
			const rtpSender = makeSender();
			// It starts as an ordinary share, because Chromium ignores a transform that comes later.
			prepareSender(rtpSender as never, {name: 'chromium'} as never, encrypted);
			if (encrypted) encryptedFeed(rtpSender as never, worker as never);
			const native = {name: 'native'};
			setNativeFrames(native as never, frames);
			const routed = () =>
				worker.posted.findLast(({message}) => message.kind === 'routeNativeFrames')?.message.data.id === frames.id;
			const seen: Array<string> = [];
			rtpSender.replaceTrack = async (track) => {
				seen.push(`${track?.name} ${routed()}`);
			};
			await replaceSenderTrack(rtpSender as never, native as never);
			await replaceSenderTrack(rtpSender as never, {name: 'chromium'} as never);
			// Native frames are in place before the placeholder arrives, and stay until it has left.
			expect(seen).toEqual(['native true', 'chromium true']);
			expect(routed()).toBe(false);
			expect(rtpSender.calls).toEqual(['key frame']);
			// Chromium stops sending for good when a transform is removed.
			const {transform} = rtpSender;
			expect(transform === undefined).toBe(encrypted);
			await replaceSenderTrack(rtpSender as never, native as never);
			expect(rtpSender.transform).toBe(transform);
			expect(routed()).toBe(true);
			frames.close();
		},
	);

	it('shows the sharer the preview instead of the placeholder', () => {
		const placeholder = {};
		const preview = {};
		expect(previewTrackOf(placeholder as never)).toBe(placeholder);
		setPreviewTrack(placeholder as never, preview as never);
		expect(previewTrackOf(placeholder as never)).toBe(preview);
	});

	it('follows the connection: 4 Mbps at first, then 80% of its limit up to the chosen bitrate', () => {
		expect(sendBitrate(undefined, 13_000_000)).toBe(4_000_000);
		expect(sendBitrate(undefined, 3_000_000)).toBe(3_000_000);
		expect(sendBitrate(10_000_000, 13_000_000)).toBe(8_000_000);
		expect(sendBitrate(50_000_000, 13_000_000)).toBe(13_000_000);
		// Whatever else the connection carries comes off, but the share never stops completely.
		expect(sendBitrate(10_000_000, 13_000_000, 3_000_000)).toBe(5_000_000);
		expect(sendBitrate(2_000_000, 13_000_000, 3_000_000)).toBe(200_000);
	});

	it('starts the connection at the bitrate the engine starts with, not the 1.5 Mbps cap for other screen shares', () => {
		const start = (startKbps?: number) => {
			const media = {
				msid: [{id: 'share', appdata: 'share'}],
				rtp: [{codec: 'H264', payload: 96}],
				fmtp: [{payload: 96, config: 'packetization-mode=1'}],
			};
			applyVideoStartBitrate(media as never, 'share', 'h264', 20_000, true, startKbps);
			return media.fmtp[0].config;
		};
		expect(start()).toContain('x-google-start-bitrate=1500');
		expect(start(5000)).toContain('x-google-start-bitrate=5000');
		const {frames} = make();
		expect(frames.startBitrateKbps).toBe(5000);
		frames.close();
	});

	it('follows the connection and its other traffic, and stops when closed', async () => {
		vi.useFakeTimers();
		const {frames, worker} = make();
		const track = {};
		setNativeFrames(track as never, frames);
		const rtpSender = makeSender();
		encryptedFeed(rtpSender as never, worker as never);
		const stats = new Map<string, unknown>([
			['pair', {type: 'candidate-pair', id: 'pair', availableOutgoingBitrate: 10_000_000}],
			['old', {type: 'candidate-pair', id: 'old', availableOutgoingBitrate: 1}],
			['video', {type: 'outbound-rtp', id: 'video', bytesSent: 1, headerBytesSent: 0}],
			['transport', {type: 'transport', id: 'transport', selectedCandidatePairId: 'pair'}],
		]);
		rtpSender.getStats = async () => stats;
		prepareSender(rtpSender as never, track as never, true);
		await vi.advanceTimersByTimeAsync(250);
		expect(worker.posted.at(-1)?.message).toMatchObject({kind: 'nativeFramesTarget', data: {bitrateBps: 8_000_000}});
		// A camera on the same connection sends 3 Mbps next to the share's 5.
		const pair = stats.get('pair') as Record<string, unknown>;
		const sample = {pair, video: {type: 'outbound-rtp', id: 'video', bytesSent: 1, headerBytesSent: 0}};
		stats.set('video', sample.video);
		Object.assign(pair, {timestamp: 0, bytesSent: 0});
		for (let step = 1; step <= 25; step++) {
			await vi.advanceTimersByTimeAsync(200);
			Object.assign(pair, {timestamp: step * 200, bytesSent: step * 200_000});
			Object.assign(sample.video, {bytesSent: step * 120_000, headerBytesSent: step * 5_000});
		}
		await vi.advanceTimersByTimeAsync(200);
		const {bitrateBps} = (worker.posted[worker.posted.length - 1].message as {data: {bitrateBps: number}}).data;
		expect(bitrateBps).toBeGreaterThan(4_900_000);
		expect(bitrateBps).toBeLessThan(5_200_000);
		frames.close();
		const sent = worker.posted.length;
		await vi.advanceTimersByTimeAsync(1000);
		expect(worker.posted).toHaveLength(sent);
		vi.useRealTimers();
	});

	describe('with a connection of its own', () => {
		beforeEach(() => {
			vi.useFakeTimers();
		});
		afterEach(() => {
			vi.useRealTimers();
		});

		const statsAt = (availableOutgoingBitrate: number, bytesSent = 1, headerBytesSent = 0) =>
			new Map<string, unknown>([
				['pair', {type: 'candidate-pair', id: 'pair', availableOutgoingBitrate}],
				['transport', {type: 'transport', id: 'transport', selectedCandidatePairId: 'pair'}],
				['video', {type: 'outbound-rtp', id: 'video', bytesSent, headerBytesSent}],
			]);

		const share = () => {
			const {frames, worker} = make();
			const track = {};
			setNativeFrames(track as never, frames);
			return {
				frames,
				publish(getStats: () => Promise<Map<string, unknown>>) {
					const rtpSender = {...makeSender(), getStats};
					encryptedFeed(rtpSender as never, worker as never);
					prepareSender(rtpSender as never, track as never, true);
				},
				targets: () =>
					worker.posted
						.filter(({message}) => message.kind === 'nativeFramesTarget')
						.map(({message}) => message.data.bitrateBps),
			};
		};

		it('starts over with a new sender, and ignores the old connection from then on', async () => {
			const {frames, publish, targets} = share();
			let answerLate: (stats: Map<string, unknown>) => void = () => {};
			publish(() => new Promise((resolve) => (answerLate = resolve)));
			await vi.advanceTimersByTimeAsync(200);
			publish(async () => statsAt(5_000_000));
			answerLate(statsAt(15_000_000));
			await vi.advanceTimersByTimeAsync(5000);
			expect(new Set(targets())).toEqual(new Set([4_000_000]));
			const before = targets().length;
			publish(async () => statsAt(10_000_000));
			await vi.advanceTimersByTimeAsync(5000);
			expect(targets().slice(before)).toEqual([4_000_000, 8_000_000]);
			frames.close();
		});

		it('keeps the start bitrate until the share itself has sent something, however late that is', async () => {
			const {frames, publish, targets} = share();
			// Only a microphone so far, and padding does not count as video.
			let stats = statsAt(300_000, 0, 500);
			publish(async () => stats);
			await vi.advanceTimersByTimeAsync(60_000);
			expect(targets()).toEqual([4_000_000]);
			stats = statsAt(6_000_000);
			await vi.advanceTimersByTimeAsync(200);
			expect(targets()).toEqual([4_000_000, 4_800_000]);
			stats = statsAt(10_000_000);
			await vi.advanceTimersByTimeAsync(1000);
			expect(targets()).toEqual([4_000_000, 4_800_000, 8_000_000]);
			frames.close();
		});

		it('follows a low first estimate at once, and climbs from there in small steps too', async () => {
			const {frames, publish, targets} = share();
			let stats = statsAt(1_000_000);
			publish(async () => stats);
			await vi.advanceTimersByTimeAsync(200);
			expect(targets()).toEqual([4_000_000, 800_000]);
			stats = statsAt(1_050_000);
			await vi.advanceTimersByTimeAsync(1000);
			expect(targets()).toEqual([4_000_000, 800_000, 840_000]);
			frames.close();
		});
	});
});

describe('BitrateSteps', () => {
	const MAX = 20_000_000;
	const TICK_MS = 200;

	/** The changes after the first target, as [ms, Mbps]. */
	const changes = (seconds: number, wantedMbps: (ms: number) => number, max = MAX) => {
		const steps = new BitrateSteps();
		const sent: Array<[number, number]> = [];
		for (let ms = 0; ms <= seconds * 1000; ms += TICK_MS) {
			const bps = steps.next(Math.min(max, Math.round(wantedMbps(ms) * 1e6)), max, ms);
			if (bps !== undefined) sent.push([ms, bps / 1e6]);
		}
		expect(sent[0]?.[0]).toBe(0);
		return sent.slice(1);
	};

	it('sends the first target at once', () => {
		expect(new BitrateSteps().next(4_000_000, MAX, 0)).toBe(4_000_000);
	});

	it('sends a drop of 10% at once, also right after another change', () => {
		expect(changes(1, (ms) => [10, 9][ms / TICK_MS] ?? 8.1)).toEqual([
			[200, 9],
			[400, 8.1],
		]);
	});

	it('sends a smaller drop only when it lasts for 2 s', () => {
		expect(changes(10, (ms) => (ms < 1000 ? 10 : 9.5))).toEqual([[3000, 9.5]]);
		expect(changes(10, (ms) => (ms % 2000 === 0 ? 10 : 9.5))).toEqual([]);
	});

	it('sends rises at most once a second, and none under 2%', () => {
		expect(changes(10, (ms) => (ms < 1000 ? 10 : 10.19))).toEqual([]);
		expect(changes(10, (ms) => (ms < 1000 ? 10 : 10.2))).toEqual([[1000, 10.2]]);
		expect(changes(1.8, (ms) => 5 + ms / 200)).toEqual([
			[200, 6],
			[1200, 11],
		]);
	});

	it('sends an even smaller rise when it reaches the maximum', () => {
		expect(changes(10, (ms) => (ms < 1000 ? 19.8 : 25))).toEqual([[1000, 20]]);
	});

	it('sends only rises of 10% within 30 s after a drop', () => {
		const wanted = (ms: number) => [10, 5][ms / TICK_MS] ?? (ms < 10_000 ? 5.4 : 5.5);
		expect(changes(20, wanted)).toEqual([
			[200, 5],
			[10_000, 5.5],
		]);
		expect(changes(60, (ms) => [10, 5][ms / TICK_MS] ?? 5.4)).toEqual([
			[200, 5],
			[30_200, 5.4],
		]);
	});

	it('waits a second after a drop before it rises again', () => {
		expect(changes(5, (ms) => (ms === 1000 ? 5 : 10))).toEqual([
			[1000, 5],
			[2000, 10],
		]);
	});

	it.each([
		{where: 'below the maximum', mbps: 12, most: 4},
		{where: 'around the maximum', mbps: 20, most: 0},
		{where: 'above the maximum', mbps: 25, most: 0},
	])('changes little while the connection swings by 4% $where', ({mbps, most}) => {
		const swing = (ms: number) => mbps * (1 + 0.04 * Math.sin((ms / 3000) * 2 * Math.PI));
		expect(changes(60, swing).length).toBeLessThanOrEqual(most);
	});

	it('returns to the maximum 30 s after a small drop, so that a slow wave costs little', () => {
		expect(changes(60, (ms) => (ms >= 1000 && ms < 4000 ? 19 : 20))).toEqual([
			[3000, 19],
			[33_000, 20],
		]);
	});

	it('follows a maximum that the user changes', () => {
		const steps = new BitrateSteps();
		steps.next(20_000_000, 20_000_000, 0);
		expect(steps.next(6_000_000, 6_000_000, 200)).toBe(6_000_000);
		expect(steps.next(20_000_000, 20_000_000, 1200)).toBe(20_000_000);
	});

	it('still takes small rises after the user lowers the maximum, because the connection did not drop', () => {
		const steps = new BitrateSteps();
		steps.next(20_000_000, 20_000_000, 0);
		expect(steps.next(6_000_000, 6_000_000, 200)).toBe(6_000_000);
		expect(steps.next(6_300_000, 20_000_000, 1200)).toBe(6_300_000);
	});

	it.each([
		{output: 1, seconds: 22},
		{output: 0.9, seconds: 22},
		{output: 0.87, seconds: 40},
		{output: 0.85, seconds: 80},
	])('reaches the maximum within $seconds s when the encoder makes $output of its target', ({output, seconds}) => {
		// WebRTC raises its estimate by 8% a second, up to 1.5 times what arrived plus 10 kbps.
		let estimate = 5e6;
		let target = 4e6;
		const steps = new BitrateSteps();
		steps.next(target, MAX, 0);
		let ms = 0;
		while (target < MAX && ms < 300_000) {
			ms += TICK_MS;
			const limit = 1.5 * output * target + 10_000;
			if (estimate < limit) estimate = Math.min(limit, estimate * 1.08 ** (TICK_MS / 1000));
			target = steps.next(sendBitrate(estimate, MAX), MAX, ms) ?? target;
		}
		expect(ms).toBeLessThanOrEqual(seconds * 1000);
	});

	it.each([
		{name: '8% a second', estimate: (ms: number) => 5 * 1.08 ** (ms / 1000), lateMs: 400, most: 23},
		{name: 'at a jump', estimate: (ms: number) => (ms < 1000 ? 5 : 30), lateMs: 0, most: 1},
		{
			name: 'in the second after a rise',
			estimate: (ms: number) => [5, 5, 5, 5, 5, 10][ms / TICK_MS] ?? 30,
			lateMs: 800,
			most: 2,
		},
	])('climbs from 4 to 20 Mbps about as fast as an estimate that grows $name', ({estimate, lateMs, most}) => {
		const wanted = (ms: number) => estimate(ms) * 0.8;
		let allowedAt = 0;
		while (wanted(allowedAt) < 20) allowedAt += TICK_MS;
		const sent = changes(60, wanted);
		expect(sent.at(-1)).toEqual([allowedAt + lateMs, 20]);
		expect(sent.length).toBeLessThanOrEqual(most);
	});

	it.each([
		{where: 'below the maximum', mbps: 12, average: 6},
		{where: 'around the maximum', mbps: 20, average: 4},
	])('turns noisy minutes $where into a few changes each', ({mbps, average}) => {
		let seed = 1;
		const random = () => {
			seed = (seed * 48_271) % 2_147_483_647;
			return seed / 2_147_483_647;
		};
		const minutes = 100;
		let before = 0;
		let now = 0;
		for (let minute = 0; minute < minutes; minute++) {
			// Neighbouring estimates resemble each other, and most stay within 4%.
			let drift = 0;
			const noisy = Array.from({length: 301}, () => {
				drift = drift * 0.8 + (random() - 0.5) * 0.045;
				return Math.min(20, mbps * (1 + drift));
			});
			before += noisy.filter((value, i) => i > 0 && value !== noisy[i - 1]).length;
			const sent = changes(60, (ms) => noisy[ms / TICK_MS]).length;
			expect(sent).toBeLessThanOrEqual(12);
			now += sent;
		}
		expect(before / minutes).toBeGreaterThan(100);
		expect(now / minutes).toBeLessThanOrEqual(average);
	});
});
