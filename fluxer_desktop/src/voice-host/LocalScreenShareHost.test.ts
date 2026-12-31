// SPDX-License-Identifier: AGPL-3.0-or-later

import {LocalScreenShareLauncher, type LocalScreenShareProcess} from '@electron/main/LocalScreenShareLauncher';
import {createFluxerVoicePreloadAPI} from '@electron/preload/FluxerVoicePreload';
import {
	type LocalScreenShareEngine,
	type LocalScreenShareEngineEvents,
	type LocalScreenSharePort,
	serveLocalScreenShare,
} from '@electron/voice-host/LocalScreenShareHost';
import {
	type LocalScreenShareRequest,
	readLocalScreenShareRequest,
	readLocalScreenShareTarget,
} from '@fluxer/desktop_ipc/src/LocalScreenShareContract';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const REQUEST = {
	sourceId: 'window:1234:0',
	fps: 60,
	bitrateBps: 8_000_000,
	maxWidth: 2560,
	maxHeight: 1440,
	cursor: 'auto',
} as const;

class FakePort implements LocalScreenSharePort {
	readonly sent: Array<{kind: string; [key: string]: unknown}> = [];
	closed = false;
	private message: (data: unknown) => void = () => {};
	private closing: () => void = () => {};

	postMessage(message: unknown): void {
		this.sent.push(message as {kind: string});
	}
	onMessage(listener: (data: unknown) => void): void {
		this.message = listener;
	}
	onClose(listener: () => void): void {
		this.closing = listener;
	}
	start(): void {}
	close(): void {
		this.closed = true;
	}
	receive(data: unknown): void {
		this.message(data);
	}
	hangUp(): void {
		this.closing();
	}
	kinds(): Array<string> {
		return this.sent.map((message) => message.kind);
	}
}

const STATS = {encoder: 'h264_nvenc', hardware: true, fps: 60, offeredFps: 66, encodeMs: 2, width: 2560, height: 1440};

function hostHarness(load?: () => never, request: LocalScreenShareRequest = REQUEST) {
	const control = new FakePort();
	const video = new FakePort();
	let events: LocalScreenShareEngineEvents | undefined;
	const engine = {
		setTarget: vi.fn(),
		requestKeyFrame: vi.fn(),
		setPaused: vi.fn(),
		retarget: vi.fn(),
		snapshot: vi.fn(),
		stats: vi.fn(() => STATS),
		stop: vi.fn(),
	} satisfies LocalScreenShareEngine;
	const exit = vi.fn();
	const started: Array<LocalScreenShareRequest> = [];
	serveLocalScreenShare(control, video, request, {
		startEngine: (asked, given) => {
			started.push(asked);
			load?.();
			events = given;
			return engine;
		},
		exit,
		log: () => {},
	});
	return {control, video, engine, exit, started, events: () => events as LocalScreenShareEngineEvents};
}

describe('LocalScreenShareHost', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('forwards frames to the port', () => {
		const {control, video, events} = hostHarness();
		const data = Uint8Array.from([1, 2, 3]);
		events().onFrame({data, key: true, timestampUs: 5, width: 2560, height: 1440});
		expect(video.sent).toEqual([{kind: 'frame', data, key: true, codec: 'h264'}]);
		expect(control.sent).toEqual([]);
	});

	it('says which codec each frame is, as the engine does', () => {
		const {video, events} = hostHarness();
		const frame = {data: Uint8Array.from([1]), timestampUs: 5, width: 2560, height: 1440};
		events().onFrame({...frame, key: true, codec: 'av1'});
		events().onFrame({...frame, key: false, codec: 'h264'});
		expect(video.sent.map((message) => message.codec)).toEqual(['av1', 'h264']);
	});

	it('starts the engine with the codec asked for', () => {
		const {started} = hostHarness(undefined, {...REQUEST, codec: 'av1'});
		expect(started).toEqual([{...REQUEST, codec: 'av1'}]);
	});

	it('passes the codec of a quality change to the engine', () => {
		const {control, engine} = hostHarness();
		const target = {fps: 60, bitrateBps: 5_000_000, maxWidth: 1920, maxHeight: 1080};
		control.receive({kind: 'retarget', ...target, codec: 'av1'});
		control.receive({kind: 'retarget', ...target});
		control.receive({kind: 'retarget', ...target, codec: 'vp9'});
		expect(engine.retarget.mock.calls).toStrictEqual([[{...target, codec: 'av1'}], [target]]);
	});

	it('passes bitrate, key frame and pause requests from the worker to the engine', () => {
		const {video, engine} = hostHarness();
		video.receive({kind: 'target', bitrateBps: 5_000_000});
		video.receive({kind: 'keyFrame'});
		video.receive({kind: 'paused', paused: true});
		video.receive({kind: 'target', bitrateBps: 'much'});
		video.receive(null);
		expect(engine.setTarget.mock.calls).toEqual([[5_000_000]]);
		expect(engine.requestKeyFrame).toHaveBeenCalledTimes(1);
		expect(engine.setPaused.mock.calls).toEqual([[true]]);
	});

	it('changes quality on request and ignores a request it cannot read', () => {
		const {control, engine} = hostHarness();
		const target = {fps: 60, bitrateBps: 5_000_000, maxWidth: 1920, maxHeight: 1080};
		control.receive({kind: 'retarget', ...target});
		control.receive({kind: 'retarget', ...target, fps: 0});
		expect(engine.retarget.mock.calls).toEqual([[target]]);
	});

	it('answers a request for a preview picture', () => {
		const {control, engine, events} = hostHarness();
		control.receive({kind: 'snapshot', id: 4});
		control.receive({kind: 'snapshot'});
		expect(engine.snapshot.mock.calls).toEqual([[4, 640]]);
		const snapshot = {id: 4, width: 1, height: 1, rgba: new Uint8Array(4)};
		events().onSnapshot(snapshot);
		expect(control.sent).toEqual([{kind: 'snapshot', snapshot}]);
	});

	it('sends stats once a second while capturing', () => {
		const {control, events} = hostHarness();
		events().onNotice({kind: 'started'});
		vi.advanceTimersByTime(2500);
		expect(control.kinds()).toEqual(['started', 'stats', 'stats']);
		expect(control.sent.at(-1)).toEqual({kind: 'stats', stats: STATS});
	});

	it.each([
		['closing the port', (control: FakePort) => control.hangUp()],
		['asking to stop', (control: FakePort) => control.receive({kind: 'stop'})],
	])('%s stops capture', (_name, end) => {
		const {control, video, engine, exit} = hostHarness();
		end(control);
		expect(engine.stop).toHaveBeenCalledTimes(1);
		expect(video.closed).toBe(true);
		expect(exit).toHaveBeenCalledWith(0);
		const sent = control.sent.length;
		vi.advanceTimersByTime(3000);
		expect(control.sent).toHaveLength(sent);
	});

	it.each([
		[{kind: 'ended'}, {kind: 'ended'}],
		[
			{kind: 'failed', detail: 'no encoder'},
			{kind: 'failed', detail: 'no encoder'},
		],
	] as const)('reports %o, then leaves', (notice, expected) => {
		const {control, exit, events} = hostHarness();
		events().onNotice(notice);
		expect(control.sent.at(-1)).toEqual(expected);
		vi.advanceTimersByTime(1000);
		expect(exit).toHaveBeenCalledWith(0);
	});

	it('an engine that fails to load reports the reason', () => {
		const {control, exit} = hostHarness(() => {
			throw new Error('the addon is missing');
		});
		expect(control.sent.at(-1)).toEqual({kind: 'failed', detail: 'the addon is missing'});
		vi.advanceTimersByTime(1000);
		expect(exit).toHaveBeenCalled();
	});
});

describe('request', () => {
	it("rejects a source id that isn't screen: or window:", () => {
		expect(readLocalScreenShareRequest(REQUEST)).toEqual(REQUEST);
		expect(readLocalScreenShareRequest({...REQUEST, sourceId: 'screen:0:0'})).not.toBeNull();
		for (const sourceId of ['portal:any:0', 'game:1:0', 'window:1:0:1', 'window:1', '', 7]) {
			expect(readLocalScreenShareRequest({...REQUEST, sourceId})).toBeNull();
		}
		expect(readLocalScreenShareRequest({...REQUEST, fps: 1.5})).toBeNull();
		expect(readLocalScreenShareRequest(null)).toBeNull();
	});
});

describe('codec', () => {
	it('is kept by both readers, and left out when missing', () => {
		const {sourceId: _sourceId, cursor: _cursor, ...target} = REQUEST;
		for (const codec of ['h264', 'av1'] as const) {
			expect(readLocalScreenShareRequest({...REQUEST, codec})).toStrictEqual({...REQUEST, codec});
			expect(readLocalScreenShareTarget({...target, codec})).toStrictEqual({...target, codec});
		}
		for (const missing of [{}, {codec: undefined}]) {
			expect(readLocalScreenShareRequest({...REQUEST, ...missing})).toStrictEqual({...REQUEST});
			expect(readLocalScreenShareTarget({...target, ...missing})).toStrictEqual(target);
		}
	});

	it('is refused by both readers when it is not one the engine knows', () => {
		for (const codec of ['vp9', 'AV1', '', null, 1]) {
			expect(readLocalScreenShareRequest({...REQUEST, codec})).toBeNull();
			expect(readLocalScreenShareTarget({...REQUEST, codec})).toBeNull();
		}
	});
});

describe('preload', () => {
	it("asks for a native share even when the server has not granted Fluxer's own voice engine", async () => {
		const invoke = vi.fn(async () => ({ok: true, portId: 3}));
		const api = createFluxerVoicePreloadAPI({invoke, on: () => {}}, false, {postMessage: () => {}});
		expect(await api.fluxerVoice.requestLocalScreenShare(REQUEST)).toEqual({ok: true, portId: 3});
		expect(invoke).toHaveBeenCalledWith('fluxer-local-screen-share:request', REQUEST);
	});
});

describe('LocalScreenShareLauncher', () => {
	function launcherHarness(available = true) {
		const processes: Array<LocalScreenShareProcess & {killed: boolean; posted: Array<unknown>; exit: () => void}> = [];
		const priorities: Array<ReadonlyArray<number>> = [];
		const launcher = new LocalScreenShareLauncher({
			fork: () => {
				let onExit = () => {};
				let onSpawn = () => {};
				const child = {
					killed: false,
					posted: [] as Array<unknown>,
					postMessage(message: unknown) {
						this.posted.push(message);
					},
					onExit: (listener: () => void) => {
						onExit = listener;
					},
					onSpawn: (listener: () => void) => {
						onSpawn = listener;
					},
					pid: () => 100 + processes.length,
					kill() {
						this.killed = true;
					},
					exit: () => onExit(),
				};
				processes.push(child);
				queueMicrotask(() => onSpawn());
				return child;
			},
			nativeAvailable: async () => available,
			screenPoint: (sourceId) => (sourceId === 'screen:1:0' ? {x: 1720, y: 720} : null),
			processesChanged: (ids) => priorities.push(ids),
		});
		const delivered: Array<number> = [];
		const link = () => {
			let invalidate = () => {};
			return {
				createPorts: () => ({host: ['control', 'video'], renderer: ['control-end', 'video-end']}),
				deliver: (_ports: ReadonlyArray<unknown>, portId: number) => {
					delivered.push(portId);
					return true;
				},
				watchInvalidation: (listener: () => void) => {
					invalidate = listener;
					return {dispose() {}};
				},
				reload: () => invalidate(),
			};
		};
		return {launcher, processes, priorities, delivered, link};
	}

	it('starts a process with the request and gives the window its port', async () => {
		const {launcher, processes, delivered, link} = launcherHarness();
		const result = await launcher.request(link(), REQUEST);
		expect(result).toEqual({ok: true, portId: delivered[0]});
		expect(processes[0].posted).toEqual([{type: 'localScreenShare', request: REQUEST}]);
	});

	it('gives the process the codec asked for', async () => {
		const {launcher, processes, link} = launcherHarness();
		await launcher.request(link(), {...REQUEST, codec: 'av1'});
		expect(processes[0].posted).toEqual([{type: 'localScreenShare', request: {...REQUEST, codec: 'av1'}}]);
	});

	it('keeps the running share alive while the next one starts, and never more than those two', async () => {
		const {launcher, processes, link} = launcherHarness();
		await launcher.request(link(), REQUEST);
		await launcher.request(link(), REQUEST);
		expect(processes.map((child) => child.killed)).toEqual([false, false]);
		await launcher.request(link(), REQUEST);
		expect(processes.map((child) => child.killed)).toEqual([true, false, false]);
		launcher.stop();
		expect(processes.map((child) => child.killed)).toEqual([true, true, true]);
	});

	it('stops when the window reloads or the app quits', async () => {
		const {launcher, processes, link} = launcherHarness();
		const first = link();
		await launcher.request(first, REQUEST);
		first.reload();
		expect(processes[0].killed).toBe(true);
		processes[0].exit();
		await launcher.request(link(), REQUEST);
		launcher.stop();
		expect(processes[1].killed).toBe(true);
	});

	it('gives its process streaming priority until it exits', async () => {
		const {launcher, processes, priorities, link} = launcherHarness();
		await launcher.request(link(), REQUEST);
		await Promise.resolve();
		expect(priorities.at(-1)).toEqual([101]);
		processes[0].exit();
		expect(priorities.at(-1)).toEqual([]);
	});

	it('asks for priority again once the engine uses the GPU, because Windows refuses it before that', async () => {
		vi.useFakeTimers();
		try {
			const {launcher, processes, priorities, link} = launcherHarness();
			await launcher.request(link(), REQUEST);
			await vi.advanceTimersByTimeAsync(0);
			expect(priorities).toEqual([[101]]);
			await vi.advanceTimersByTimeAsync(5000);
			expect(priorities.length).toBeGreaterThan(2);
			expect(priorities.at(-1)).toEqual([101]);
			processes[0].exit();
			const reported = priorities.length;
			await vi.advanceTimersByTimeAsync(20_000);
			expect(priorities).toHaveLength(reported);
		} finally {
			vi.useRealTimers();
		}
	});

	it('tells the engine where the chosen screen is, because it numbers screens in its own order', async () => {
		const {launcher, processes, link} = launcherHarness();
		const request = {...REQUEST, sourceId: 'screen:1:0'};
		await launcher.request(link(), request);
		expect(processes[0].posted).toEqual([
			{type: 'localScreenShare', request: {...request, screenPoint: {x: 1720, y: 720}}},
		]);
	});

	it('never guesses which screen was meant', async () => {
		const {launcher, processes, link} = launcherHarness();
		for (const sourceId of ['screen:0:0', 'screen:0x10001:0']) {
			expect(await launcher.request(link(), {...REQUEST, sourceId})).toEqual({ok: false, reason: 'unknown_screen'});
		}
		expect(processes).toHaveLength(0);
	});

	it('refuses a bad request and a PC without the engine', async () => {
		const good = launcherHarness();
		expect(await good.launcher.request(good.link(), {...REQUEST, sourceId: 'x'})).toEqual({
			ok: false,
			reason: 'invalid_request',
		});
		const bad = launcherHarness(false);
		expect(await bad.launcher.request(bad.link(), REQUEST)).toEqual({ok: false, reason: 'unavailable'});
		expect(bad.processes).toHaveLength(0);
	});
});
