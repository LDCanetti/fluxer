// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {KEY_PROVIDER_DEFAULTS} from '../../../fluxer_app/pkgs/livekit-client/src/e2ee/constants.ts';
import {createKeyMaterialFromString} from '../../../fluxer_app/pkgs/livekit-client/src/e2ee/utils.ts';
import {
	encryptionEnabledMap,
	FrameCryptor,
} from '../../../fluxer_app/pkgs/livekit-client/src/e2ee/worker/FrameCryptor.ts';
import {ParticipantKeyHandler} from '../../../fluxer_app/pkgs/livekit-client/src/e2ee/worker/ParticipantKeyHandler.ts';
import {placeholderShade} from '../../../fluxer_app/pkgs/livekit-client/src/nativeFrames/NativeFrameSwap.ts';
import {
	encryptedFeed,
	NativeFrames,
	prepareSender,
	publishedSize,
	replaceSenderTrack,
	sendBitrate,
	setNativeFrames,
	setSharedWorker,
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

vi.stubGlobal(
	'VideoFrame',
	class {
		close() {}
	},
);

let lastId = 0;
const post = (kind: string, data: unknown) => expect(handleNativeFramesMessage({kind, data})).toBe(true);

function harness() {
	const port = new FakePort();
	const written: Array<unknown> = [];
	const placeholder = new WritableStream<unknown>({
		write(frame) {
			written.push(frame);
		},
	});
	const swap = `swap-${++lastId}`;
	post('nativeFrames', {id: swap, port, placeholder});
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
		setSharedWorker(() => worker as never);
		const frames = new NativeFrames({
			port: port as never,
			placeholder: placeholder as never,
			width: 3440,
			height: 1440,
			maxBitrateBps: 13_000_000,
		});
		return {frames, worker, port, placeholder};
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
		expect(publishedSize(track as never, {width: 1280, height: 720})).toEqual({width: 1280, height: 720});
		setNativeFrames(track as never, frames);
		expect(publishedSize(track as never, {width: 128, height: 72})).toEqual({width: 3440, height: 1440});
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

	it('sends the new bitrate to the worker every 200 ms', async () => {
		vi.useFakeTimers();
		const {frames, worker} = make();
		const track = {};
		setNativeFrames(track as never, frames);
		const rtpSender = makeSender();
		encryptedFeed(rtpSender as never, worker as never);
		const stats = new Map<string, unknown>([
			['pair', {type: 'candidate-pair', id: 'pair', availableOutgoingBitrate: 10_000_000}],
			['old', {type: 'candidate-pair', id: 'old', availableOutgoingBitrate: 1}],
			['transport', {type: 'transport', id: 'transport', selectedCandidatePairId: 'pair'}],
		]);
		rtpSender.getStats = async () => stats;
		prepareSender(rtpSender as never, track as never, true);
		await vi.advanceTimersByTimeAsync(250);
		expect(worker.posted.at(-1)?.message).toMatchObject({kind: 'nativeFramesTarget', data: {bitrateBps: 8_000_000}});
		// A camera on the same connection sends 3 Mbps next to the share's 5.
		const pair = stats.get('pair') as Record<string, unknown>;
		const sample = {pair, video: {type: 'outbound-rtp', id: 'video', bytesSent: 0, headerBytesSent: 0}};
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
});
