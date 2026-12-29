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
	NativeFrames,
	publishedSize,
	sendBitrate,
} from '../../../fluxer_app/pkgs/livekit-client/src/nativeFrames/NativeFrames.ts';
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

	frame(name: string, key = false): void {
		this.onmessage?.({data: {kind: 'frame', data: new TextEncoder().encode(name), key}});
	}

	count(kind: string): number {
		return this.sent.filter((message) => message.kind === kind).length;
	}
}

interface FakeEncodedFrame {
	type: 'key' | 'delta';
	data: ArrayBuffer;
}

function harness() {
	const port = new FakePort();
	const written: Array<unknown> = [];
	const placeholder = new WritableStream<unknown>({
		write(frame) {
			written.push(frame);
		},
	});
	const swap = new NativeFrameSwap(port as never, placeholder as never, () => ({close() {}}) as never);
	return {port, written, swap};
}

function sender(swap: NativeFrameSwap) {
	let push: ReadableStreamDefaultController<FakeEncodedFrame> | undefined;
	const encoded = new ReadableStream<FakeEncodedFrame>({
		start(controller) {
			push = controller;
		},
	});
	const out: Array<string> = [];
	void swap
		.attach(encoded as never)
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
		async placeholder(type: 'key' | 'delta' = 'delta') {
			push?.enqueue({type, data: new TextEncoder().encode('placeholder').buffer as ArrayBuffer});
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

	it('passes the bitrate on, and stops everything when closed', async () => {
		const {port, written, swap} = harness();
		swap.setTarget(5_000_000);
		expect(port.sent).toContainEqual({kind: 'target', bitrateBps: 5_000_000});
		swap.close();
		expect(port.closed).toBe(true);
		const before = written.length;
		await vi.advanceTimersByTimeAsync(1000);
		expect(written.length).toBe(before);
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
		sending.setupTransform('encode', swap.attach(encoded as never) as never, network.writable, 'share', 'h264');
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
		swap.close();
	});
});

describe('publishing', () => {
	const make = () => {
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
		const frames = new NativeFrames({
			port: port as never,
			placeholder: placeholder as never,
			width: 3440,
			height: 1440,
			maxBitrateBps: 13_000_000,
			createWorker: () => worker as never,
		});
		return {frames, worker, port, placeholder};
	};

	it("announces the engine's size instead of the placeholder's", () => {
		const {frames} = make();
		expect(publishedSize({nativeFrames: frames}, {width: 128, height: 72})).toEqual({width: 3440, height: 1440});
		expect(publishedSize({}, {width: 1280, height: 720})).toEqual({width: 1280, height: 720});
		frames.close();
	});

	it('hands its port to the worker once, also when the track is published again', () => {
		const {frames, worker, port, placeholder} = make();
		frames.useWorker(worker as never);
		frames.useWorker(worker as never);
		expect(worker.posted).toHaveLength(1);
		expect(worker.posted[0].message.kind).toBe('nativeFrames');
		expect(worker.posted[0].transfer).toEqual([port, placeholder]);
		frames.close();
		expect(worker.posted.at(-1)?.message.kind).toBe('closeNativeFrames');
		expect(worker.terminated).toBe(false);
	});

	it('ends the worker it made itself', () => {
		const {frames, worker} = make();
		class FakeTransform {}
		vi.stubGlobal('RTCRtpScriptTransform', FakeTransform);
		const rtpSender = {} as {transform?: unknown};
		frames.attachUnencrypted(rtpSender as never);
		expect(rtpSender.transform).toBeInstanceOf(FakeTransform);
		frames.close();
		expect(worker.terminated).toBe(true);
		vi.unstubAllGlobals();
	});

	it('follows the connection: 4 Mbps at first, then 80% of its limit up to the chosen bitrate', () => {
		expect(sendBitrate(undefined, 13_000_000)).toBe(4_000_000);
		expect(sendBitrate(undefined, 3_000_000)).toBe(3_000_000);
		expect(sendBitrate(10_000_000, 13_000_000)).toBe(8_000_000);
		expect(sendBitrate(50_000_000, 13_000_000)).toBe(13_000_000);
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

	it('sends the new bitrate to the worker every 200 ms', async () => {
		vi.useFakeTimers();
		const {frames, worker} = make();
		frames.useWorker(worker as never);
		const stats = new Map<string, unknown>([
			['pair', {type: 'candidate-pair', id: 'pair', availableOutgoingBitrate: 10_000_000}],
			['old', {type: 'candidate-pair', id: 'old', availableOutgoingBitrate: 1}],
			['transport', {type: 'transport', id: 'transport', selectedCandidatePairId: 'pair'}],
		]);
		frames.follow({getStats: async () => stats} as never);
		await vi.advanceTimersByTimeAsync(250);
		expect(worker.posted.at(-1)?.message).toMatchObject({kind: 'nativeFramesTarget', data: {bitrateBps: 8_000_000}});
		frames.close();
		const sent = worker.posted.length;
		await vi.advanceTimersByTimeAsync(1000);
		expect(worker.posted).toHaveLength(sent);
		vi.useRealTimers();
	});
});
