// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {SignalConnectionState} from '../../../fluxer_app/pkgs/livekit-client/src/api/SignalClient.ts';
import {
	type NativeCodec,
	NativeFrames,
	setNativeFrames,
	setSharedWorker,
} from '../../../fluxer_app/pkgs/livekit-client/src/nativeFrames/NativeFrames.ts';
import LocalParticipant from '../../../fluxer_app/pkgs/livekit-client/src/room/participant/LocalParticipant.ts';
import LocalVideoTrack from '../../../fluxer_app/pkgs/livekit-client/src/room/track/LocalVideoTrack.ts';
import {Track} from '../../../fluxer_app/pkgs/livekit-client/src/room/track/Track.ts';

// The real client publishes here. Only its connection is made up.

interface AddTrackRequest {
	simulcastCodecs: Array<{codec: string}>;
}

class FakeMediaTrack extends EventTarget {
	readonly kind = 'video';
	readonly id = `track-${Math.random()}`;
	enabled = true;
	readyState = 'live';
	getSettings = () => ({width: 1920, height: 1080});
	getConstraints = () => ({});
	stop() {}
}

function connection(enabled: Array<string>, serverPicks?: string) {
	const steps: Array<string> = [];
	const engine = {
		on: () => engine,
		logContext: {},
		isClosed: false,
		client: {currentState: SignalConnectionState.CONNECTED},
		pcManager: {
			currentState: 0,
			publisher: {getTransceivers: () => [], setTrackCodecBitrate() {}, removeTrack() {}},
		},
		addTrack: async (request: AddTrackRequest) => {
			const asked = request.simulcastCodecs[0].codec;
			steps.push(`ask ${asked}`);
			return {sid: 'sid', name: '', codecs: [{mimeType: `video/${serverPicks ?? asked}`}], audioFeatures: []};
		},
		createSender: async (_track: unknown, options: {videoCodec: string}) => {
			steps.push(`send ${options.videoCodec}`);
			return {getParameters: () => ({encodings: [{}]}), setParameters: async () => {}, getStats: async () => new Map()};
		},
		removeTrack: () => {
			steps.push('remove sender');
			return true;
		},
		negotiate: async () => {},
	};
	const none = {} as never;
	const participant = new LocalParticipant('me', 'me', engine as never, {} as never, none, none, none, none);
	(participant as unknown as {permissions: unknown}).permissions = {canPublish: true, canPublishSources: []};
	participant.setEnabledPublishCodecs(enabled.map((codec) => ({mime: `video/${codec}`, fmtpLine: ''})) as never);
	return {participant, steps};
}

function screen(native?: NativeCodec) {
	const media = new FakeMediaTrack();
	const onCodec = vi.fn();
	const frames =
		native &&
		new NativeFrames({
			port: {close() {}} as never,
			placeholder: {} as never,
			width: 1920,
			height: 1080,
			maxBitrateBps: 8_000_000,
			codec: native,
			onCodec,
		});
	if (frames) setNativeFrames(media as never, frames);
	return {track: new LocalVideoTrack(media as never), onCodec, frames};
}

const publish = (participant: LocalParticipant, track: LocalVideoTrack, videoCodec: string) =>
	participant.publishTrack(track, {videoCodec: videoCodec as never, source: Track.Source.ScreenShare});

beforeEach(() => {
	vi.stubGlobal(
		'MediaStream',
		class {
			constructor(readonly tracks: Array<unknown> = []) {}
			getVideoTracks = () => this.tracks;
			getTracks = () => this.tracks;
		},
	);
	vi.stubGlobal('MediaStreamTrack', FakeMediaTrack);
	vi.stubGlobal('RTCRtpScriptTransform', class {});
	vi.stubGlobal('RTCRtpSender', {
		getCapabilities: () => ({codecs: ['VP8', 'H264', 'AV1', 'VP9'].map((codec) => ({mimeType: `video/${codec}`}))}),
	});
	setSharedWorker(() => ({postMessage() {}}) as never);
});
afterEach(() => {
	vi.unstubAllGlobals();
});

describe('publishing a native share', () => {
	it.each([
		{path: 'the list is known', enabled: ['h264', 'av1'], serverPicks: undefined, wanted: 'av1', engine: []},
		{path: 'the list lacks AV1', enabled: ['vp8', 'h264'], serverPicks: undefined, wanted: 'h264', engine: ['h264']},
		{path: 'the server picks', enabled: [], serverPicks: 'H264', wanted: 'av1', engine: ['h264']},
	])('tells the engine which codec it became when $path', async ({enabled, serverPicks, wanted, engine}) => {
		const {participant, steps} = connection(enabled, serverPicks);
		const {track, onCodec, frames} = screen('av1');
		await publish(participant, track, 'av1');
		expect(steps[0]).toBe(`ask ${wanted}`);
		expect(steps[1]).toBe(`send ${engine[0] ?? wanted}`);
		expect(onCodec.mock.calls).toEqual(engine.map((codec) => [codec]));
		frames?.close();
	});

	it('uses AV1 when it is the only one of the two that the server allows', async () => {
		const {participant, steps} = connection(['vp8', 'av1']);
		const {track, frames} = screen('h264');
		await publish(participant, track, 'h264');
		expect(steps).toEqual(['ask av1', 'send av1']);
		frames?.close();
	});

	it('asks for nothing when the server allows neither codec', async () => {
		const {participant, steps} = connection(['vp8', 'vp9']);
		const {track, frames} = screen('av1');
		await expect(publish(participant, track, 'av1')).rejects.toThrow('the server allows neither H.264 nor AV1');
		expect(steps).toEqual([]);
		frames?.close();
	});

	it('leaves the choice for any other share as it was', async () => {
		const {participant, steps} = connection(['vp8', 'h264']);
		await publish(participant, screen().track, 'av1');
		expect(steps).toEqual(['ask vp8', 'send vp8']);
	});

	it('removes the old sender before the first wait of an unpublish', async () => {
		const {participant, steps} = connection(['av1']);
		const {track, frames} = screen('av1');
		await publish(participant, track, 'av1');
		steps.length = 0;
		// The codec change that follows in the same tick would otherwise reach viewers on the old track.
		const unpublished = participant.unpublishTrack(track, false);
		expect(steps).toEqual(['remove sender']);
		await unpublished;
		frames?.close();
	});
});
