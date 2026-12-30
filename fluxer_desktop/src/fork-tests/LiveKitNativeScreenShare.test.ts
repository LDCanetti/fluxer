// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
	carrierTarget,
	nativeFramesOf,
	nativePublishOptions,
	nativeSize,
	nativeTrackStats,
} from '../../../fluxer_app/pkgs/livekit-client/src/nativeFrames/NativeFrames.ts';
import {previewTrackOf} from '../../../fluxer_app/pkgs/livekit-client/src/nativeFrames/previewTracks.ts';
import {
	LiveKitNativeScreenShares,
	type NativeCaptureConditions,
	nativeCaptureBlocker,
} from '../../../fluxer_app/src/features/voice/engine/livekit/LiveKitNativeScreenShare.ts';
import {
	createNativeScreenShare,
	type NativeScreenShareEnvironment,
	nativeScreenShareOf,
} from '../../../fluxer_voice/client/src/media/NativeScreenShare.ts';

class FakeTrack extends EventTarget {
	static made = 0;
	readonly id = `track-${++FakeTrack.made}`;
	readyState = 'live';
	readonly writable = {};
	constructor(readonly kind = 'video') {
		super();
	}
	stop(): void {
		this.readyState = 'ended';
	}
}

class FakeStream {
	constructor(readonly tracks: Array<FakeTrack>) {}
	getTracks() {
		return this.tracks;
	}
	getVideoTracks() {
		return this.tracks.filter(({kind}) => kind === 'video');
	}
	getAudioTracks() {
		return this.tracks.filter(({kind}) => kind === 'audio');
	}
}

class FakePort extends EventTarget {
	onmessage: ((event: {data: unknown}) => void) | null = null;
	readonly sent: Array<Record<string, unknown>> = [];
	closed = false;
	postMessage(message: Record<string, unknown>): void {
		this.sent.push(message);
	}
	close(): void {
		this.closed = true;
	}
	receive(data: unknown): void {
		this.onmessage?.({data});
	}
	die(): void {
		this.dispatchEvent(new Event('close'));
	}
}

const CAPTURE = {
	sourceId: 'screen:1:0',
	cursor: 'auto' as const,
	target: {fps: 60, bitrateBps: 13_000_000, maxWidth: 3440, maxHeight: 1440},
	sourceSize: {width: 3440, height: 1440},
};
const STATS = {encoder: 'h264_nvenc', hardware: true, fps: 60, offeredFps: 60, encodeMs: 4, width: 3440, height: 1440};

function harness() {
	const page = new EventTarget();
	const shares: Array<{control: FakePort; video: FakePort; request: unknown}> = [];
	const painted: Array<unknown> = [];
	const chromium = new FakeStream([new FakeTrack()]);
	const original = vi.fn(async () => chromium);
	const log = vi.fn();
	const restart = vi.fn(async (stillNeeded: () => boolean) => {
		stillNeeded();
		return true;
	});
	const preview = new FakeTrack();
	const environment: NativeScreenShareEnvironment = {
		createSurface: () => ({
			track: preview as never,
			paint: (snapshot) => painted.push(snapshot),
			present: async () => {},
			dispose: () => preview.stop(),
		}),
		createAudioTrack: () => new FakeTrack('audio') as never,
		timers: {
			setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
			clearTimeout: (handle) => clearTimeout(handle as never),
			now: () => performance.now(),
		},
		visibility: {
			observe: (_element, onChange) => {
				onChange(true);
				return () => {};
			},
		},
	};
	let refuse: string | null = null;
	const native = new LiveKitNativeScreenShares({
		page: page as never,
		request: async (request) => {
			if (refuse !== null) return {ok: false, reason: refuse};
			const ports = {control: new FakePort(), video: new FakePort(), request};
			const portId = shares.push(ports);
			// The ports come in a window message that can arrive before the answer does.
			const event = new Event('message');
			Object.assign(event, {
				source: page,
				data: {type: 'fluxer-local-screen-share:port', portId},
				ports: [ports.control, ports.video],
			});
			page.dispatchEvent(event);
			return {ok: true, portId};
		},
		createPlaceholder: () => new FakeTrack() as never,
		createShare: (request, env) => createNativeScreenShare(request, env),
		environment,
		restartWithChromium: restart,
		log,
	});
	const capture = async (audio: unknown = false) =>
		(await native.getDisplayMedia({video: true, audio} as never, original as never)) as unknown as FakeStream;
	const start = async (mode: 'start' | 'switch' = 'start') => {
		native.arm(CAPTURE, mode);
		const pending = capture();
		await vi.advanceTimersByTimeAsync(0);
		const ports = shares.at(-1);
		ports?.control.receive({kind: 'started'});
		const stream = await pending;
		return {stream, track: stream.getVideoTracks()[0], ...(ports as (typeof shares)[number])};
	};
	return {
		native,
		shares,
		chromium,
		original,
		log,
		restart,
		painted,
		preview,
		capture,
		start,
		refuse: (reason: string) => {
			refuse = reason;
		},
	};
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal('MediaStream', FakeStream);
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe('when native capture is used', () => {
	const good: NativeCaptureConditions = {
		platform: 'win32',
		fluxerVoiceRoom: false,
		enabled: true,
		available: true,
		sourceId: 'screen:1:0',
		codecPreference: 'auto',
		encoderMode: 'auto',
		h264Allowed: true,
		audioFromChromium: false,
		published: null,
	};

	it('is used only on Windows LiveKit calls with the setting on', () => {
		expect(nativeCaptureBlocker(good)).toBeNull();
		for (const change of [
			{platform: 'linux'},
			{platform: 'darwin'},
			{fluxerVoiceRoom: true},
			{enabled: false},
			{available: false},
			{sourceId: null},
			{sourceId: 'portal:any:0'},
			{codecPreference: 'av1'},
			{encoderMode: 'software'},
			{h264Allowed: false},
			{audioFromChromium: true},
		] as Array<Partial<NativeCaptureConditions>>) {
			expect(nativeCaptureBlocker({...good, ...change})).toEqual(expect.any(String));
		}
	});

	it('joins a running share only when that share is one plain H.264 stream', () => {
		const published = {codec: 'h264', layers: 1, backupCodec: false};
		expect(nativeCaptureBlocker({...good, published})).toBeNull();
		expect(nativeCaptureBlocker({...good, published: {...published, codec: 'av1'}})).toEqual(expect.any(String));
		expect(nativeCaptureBlocker({...good, published: {...published, layers: 2}})).toEqual(expect.any(String));
		expect(nativeCaptureBlocker({...good, published: {...published, backupCodec: true}})).toEqual(expect.any(String));
	});
});

describe('LiveKitNativeScreenShares', () => {
	it('starts, switches source and stops', async () => {
		const {start, original, preview} = harness();
		const first = await start();
		expect(original).not.toHaveBeenCalled();
		expect(first.request).toEqual({...CAPTURE.target, sourceId: 'screen:1:0', cursor: 'auto'});
		expect(nativeFramesOf(first.track as never)).toBeDefined();
		expect(previewTrackOf(first.track as never)).toBe(preview);
		const second = await start('switch');
		first.track.stop();
		expect(first.control.sent.at(-1)).toEqual({kind: 'stop'});
		expect(second.track.readyState).toBe('live');
		second.track.stop();
		expect(second.control.closed).toBe(true);
		expect(nativeScreenShareOf(second.track as never)).toBeNull();
	});

	it('leaves captures alone that were not armed', async () => {
		const {native, capture, chromium, shares} = harness();
		expect(await capture()).toBe(chromium);
		native.arm(CAPTURE, 'start');
		native.disarm();
		expect(await capture()).toBe(chromium);
		expect(shares).toHaveLength(0);
	});

	it('hands over the track at once, while the engine is still starting', async () => {
		const {native, capture, shares, original, restart} = harness();
		native.arm(CAPTURE, 'start');
		const stream = await capture();
		expect(nativeFramesOf(stream.getVideoTracks()[0] as never)).toBeDefined();
		shares[0].control.receive({kind: 'started'});
		await vi.advanceTimersByTimeAsync(10_000);
		expect(original).not.toHaveBeenCalled();
		expect(restart).not.toHaveBeenCalled();
	});

	it.each(['failed', 'died', 'ended', 'silent'])(
		'lets Chromium take over when the engine does not get to its first picture (%s)',
		async (how) => {
			const {native, capture, shares, restart, log, chromium} = harness();
			native.arm(CAPTURE, 'start');
			const track = (await capture()).getVideoTracks()[0];
			const ended = vi.fn();
			track.addEventListener('ended', ended);
			if (how === 'failed') shares[0].control.receive({kind: 'failed', detail: 'no encoder'});
			if (how === 'died') shares[0].control.die();
			if (how === 'ended') shares[0].control.receive({kind: 'ended'});
			await vi.advanceTimersByTimeAsync(10_000);
			expect(restart).toHaveBeenCalledTimes(1);
			expect(log).toHaveBeenCalledTimes(1);
			expect(ended).not.toHaveBeenCalled();
			native.arm(CAPTURE, 'switch');
			expect(await capture()).toBe(chromium);
		},
	);

	it('forgets a share that is stopped before its first picture', async () => {
		const {native, capture, shares, restart} = harness();
		native.arm(CAPTURE, 'start');
		(await capture()).getVideoTracks()[0].stop();
		shares[0].control.die();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(shares[0].control.closed).toBe(true);
		expect(restart).not.toHaveBeenCalled();
	});

	it('knows the size of a native share without waiting for a picture', async () => {
		const {native, capture} = harness();
		native.arm(CAPTURE, 'start');
		const track = (await capture()).getVideoTracks()[0];
		expect(nativeSize(track as never)).toEqual({width: 3440, height: 1440});
		expect(nativeSize(new FakeTrack() as never)).toBeUndefined();
	});

	// A switch waits, so that viewers keep the old picture until the new one is there.
	it.each(['refused', 'failed', 'died', 'silent'])(
		'falls back to Chromium when a switch fails to start (%s)',
		async (how) => {
			const {native, capture, chromium, shares, log, refuse, start} = harness();
			if (how === 'refused') refuse('unavailable');
			native.arm(CAPTURE, 'switch');
			const pending = capture();
			await vi.advanceTimersByTimeAsync(0);
			if (how === 'failed') shares[0].control.receive({kind: 'failed', detail: 'no encoder'});
			if (how === 'died') shares[0].control.die();
			await vi.advanceTimersByTimeAsync(10_000);
			expect(await pending).toBe(chromium);
			expect(log).toHaveBeenCalledTimes(1);
			if (how === 'failed') expect(JSON.stringify(log.mock.calls)).toContain('no encoder');
			// The same share does not try again, but the next one does.
			native.arm(CAPTURE, 'switch');
			expect(await capture()).toBe(chromium);
			if (how !== 'refused') expect((await start()).track).not.toBe(chromium.tracks[0]);
		},
	);

	it.each(['died', 'failed'])('falls back to Chromium when the voice host dies mid-share (%s)', async (how) => {
		const {native, start, restart, capture, chromium, log} = harness();
		const {control, track} = await start();
		if (how === 'died') control.die();
		else control.receive({kind: 'failed', detail: 'device lost'});
		if (how === 'failed') control.die();
		await vi.advanceTimersByTimeAsync(0);
		expect(restart).toHaveBeenCalledTimes(1);
		expect(log).toHaveBeenCalledTimes(1);
		// The restart arms like any switch, and must get Chromium.
		native.arm(CAPTURE, 'switch');
		expect(await capture()).toBe(chromium);
		expect(track.readyState).toBe('live');
	});

	it('leaves the share to Chromium when the engine has no hardware encoder', async () => {
		const {start, restart, log} = harness();
		const {control} = await start();
		control.receive({kind: 'stats', stats: {...STATS, encoder: 'libopenh264', hardware: false}});
		control.receive({kind: 'stats', stats: {...STATS, encoder: 'libopenh264', hardware: false}});
		await vi.advanceTimersByTimeAsync(0);
		expect(restart).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(log.mock.calls)).toContain('libopenh264');
	});

	it('ends the share when Chromium cannot take over either', async () => {
		const {start, restart} = harness();
		restart.mockResolvedValue(false);
		const {control, track} = await start();
		const ended = vi.fn();
		track.addEventListener('ended', ended);
		control.die();
		await vi.advanceTimersByTimeAsync(0);
		// Another change to the share can be in the way for a moment.
		expect(ended).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(5000);
		expect(restart).toHaveBeenCalledTimes(3);
		expect(ended).toHaveBeenCalledTimes(1);
	});

	it('takes over at the second try when another change was in the way', async () => {
		const {start, restart} = harness();
		restart.mockResolvedValueOnce(false);
		const {control, track} = await start();
		control.die();
		await vi.advanceTimersByTimeAsync(5000);
		expect(restart).toHaveBeenCalledTimes(2);
		expect(track.readyState).toBe('live');
	});

	it('does not take over when the old engine dies during a switch to another source', async () => {
		const {native, start, restart, shares, capture} = harness();
		const queued: Array<() => boolean> = [];
		restart.mockImplementation(async (stillNeeded) => {
			queued.push(stillNeeded);
			return true;
		});
		const first = await start();
		native.arm(CAPTURE, 'switch');
		const pending = capture();
		await vi.advanceTimersByTimeAsync(0);
		first.control.die();
		shares[1].control.receive({kind: 'started'});
		const second = (await pending).getVideoTracks()[0];
		first.track.stop();
		// The queue gets to the takeover only now, after the switch.
		expect(queued.map((stillNeeded) => stillNeeded())).toEqual([false]);
		await vi.advanceTimersByTimeAsync(5000);
		expect(second.readyState).toBe('live');
		expect(native.arm(CAPTURE, 'switch')).toBe(true);
	});

	it('does not restart a share that the user stopped', async () => {
		const {start, restart} = harness();
		const {control, track} = await start();
		track.stop();
		control.die();
		await vi.advanceTimersByTimeAsync(0);
		expect(restart).not.toHaveBeenCalled();
	});

	it('ends the share when the shared window closes', async () => {
		const {start, restart} = harness();
		const {control, track} = await start();
		const ended = vi.fn();
		track.addEventListener('ended', ended);
		control.receive({kind: 'ended'});
		control.die();
		await vi.advanceTimersByTimeAsync(0);
		expect(ended).toHaveBeenCalledTimes(1);
		expect(track.readyState).toBe('ended');
		expect(restart).not.toHaveBeenCalled();
	});

	it('updates the announced size when the window is resized', async () => {
		const {start} = harness();
		const {control, track} = await start();
		expect(nativeSize(track as never)).toEqual({width: 3440, height: 1440});
		control.receive({kind: 'stats', stats: {...STATS, width: 1280, height: 800}});
		expect(nativeSize(track as never)).toEqual({width: 1280, height: 800});
	});

	it('passes a new resolution, frame rate and bitrate on to the engine', async () => {
		const {start} = harness();
		const {control, track} = await start();
		nativeScreenShareOf(track as never)?.retarget({fps: 30, maxBitrate: 6_000_000, maxWidth: 1920, maxHeight: 1080});
		expect(control.sent).toEqual([{kind: 'retarget', fps: 30, bitrateBps: 6_000_000, maxWidth: 1920, maxHeight: 1080}]);
		expect(nativeFramesOf(track as never)?.maxBitrateBps).toBe(6_000_000);
	});

	it('never changes codec', async () => {
		const {start} = harness();
		const {track} = await start();
		const wanted = {
			videoCodec: 'av1',
			simulcast: true,
			backupCodec: {codec: 'h264'},
			scalabilityMode: 'L1T3',
			name: 'x',
		};
		expect(nativePublishOptions(track as never, wanted as never)).toEqual({
			name: 'x',
			videoCodec: 'h264',
			simulcast: false,
			backupCodec: false,
			scalabilityMode: undefined,
			screenShareEncoding: {maxBitrate: 19_500_000, maxFramerate: 240, priority: 'high'},
		});
		const camera = new FakeTrack();
		expect(nativePublishOptions(camera as never, wanted as never)).toBe(wanted);
		const target = {maxBitrate: 10_000_000, frameRate: 60, width: 1920};
		expect(carrierTarget(track as never, target)).toEqual({maxBitrate: 15_000_000, frameRate: 240, width: 1920});
		expect(carrierTarget(camera as never, target)).toBe(target);
	});

	it('a share with audio publishes one video and one audio track', async () => {
		const {native, start, capture, chromium} = harness();
		// Native audio is added to this stream by the audio bridge, which wraps this capture.
		const {stream} = await start();
		expect(stream.getVideoTracks()).toHaveLength(1);
		expect(stream.getAudioTracks()).toHaveLength(0);
		// Audio that only Chromium can capture needs Chromium's stream.
		native.arm(CAPTURE, 'start');
		expect(await capture(true)).toBe(chromium);
	});

	it('shows the sharer a picture of the share', async () => {
		const {start, painted} = harness();
		const {control, track} = await start();
		nativeScreenShareOf(track as never)?.observeSelfView({
			attachedElements: [{} as never],
			onElementsChanged: () => () => {},
		});
		await vi.advanceTimersByTimeAsync(0);
		const id = control.sent.at(-1)?.id;
		expect(control.sent.at(-1)).toEqual({kind: 'snapshot', id: expect.any(Number)});
		const rgba = new Uint8Array(4);
		control.receive({kind: 'snapshot', snapshot: {id, width: 1, height: 1, rgba}});
		await vi.advanceTimersByTimeAsync(0);
		expect(painted).toEqual([{width: 1, height: 1, rgba}]);
		// 5 pictures a second, and an unanswered one does not stop them.
		await vi.advanceTimersByTimeAsync(200);
		expect(control.sent).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(2200);
		expect(control.sent.length).toBeGreaterThan(2);
	});

	it("reports the engine's numbers instead of the placeholder's", async () => {
		const {start} = harness();
		const {control, track} = await start();
		const placeholder = {
			trackIdentifier: track.id,
			frameWidth: 128,
			framesEncoded: 100,
			encoderImplementation: 'OpenH264',
		};
		expect(nativeTrackStats(placeholder)).toBe(placeholder);
		control.receive({kind: 'stats', stats: STATS});
		expect(nativeTrackStats(placeholder)).toMatchObject({
			frameWidth: 3440,
			frameHeight: 1440,
			framesPerSecond: 60,
			encoderImplementation: 'h264_nvenc',
			encoderAcceleration: 'hardware',
			totalEncodeTimeMs: 400,
		});
		track.stop();
		expect(nativeTrackStats(placeholder)).toBe(placeholder);
	});
});
