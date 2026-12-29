// SPDX-License-Identifier: AGPL-3.0-or-later

import {NativeFrameSwap} from './NativeFrameSwap.ts';

export type NativeFramesMessage =
	| {kind: 'nativeFrames'; data: {id: string; port: MessagePort; placeholder: WritableStream<VideoFrame>}}
	| {kind: 'nativeFramesTarget'; data: {id: string; bitrateBps: number}}
	| {kind: 'closeNativeFrames'; data: {id: string}}
	/** Without an id the sender goes back to its track's own video. */
	| {kind: 'routeNativeFrames'; data: {feed: string; id?: string}};

const NOTHING = 'nothing';

const swaps = new Map<string, NativeFrameSwap>();
/** What each sender carries: a swap's id, or no entry for its track's own video. */
const routes = new Map<string, string>();

function route(feed: string, id: string | undefined): void {
	if (id === undefined) {
		routes.delete(feed);
		return;
	}
	// After a reconnect the newest sender gets the video, and the older one gets nothing.
	for (const [other, routed] of routes) {
		if (routed === id && other !== feed) routes.set(other, NOTHING);
	}
	routes.set(feed, id);
	swaps.get(id)?.restart();
}

/** Returns whether the message was for native frames. */
export function handleNativeFramesMessage(message: {kind: string; data?: unknown}): boolean {
	const {kind, data} = message as NativeFramesMessage;
	switch (kind) {
		case 'nativeFrames':
			swaps.set(data.id, new NativeFrameSwap(data.port, data.placeholder));
			return true;
		case 'nativeFramesTarget':
			swaps.get(data.id)?.setTarget(data.bitrateBps);
			return true;
		case 'closeNativeFrames':
			swaps.get(data.id)?.close();
			swaps.delete(data.id);
			return true;
		case 'routeNativeFrames':
			route(data.feed, data.id);
			return true;
		default:
			return false;
	}
}

/** A sender without a feed, such as audio, passes unchanged. */
export function withNativeFrames<T extends ReadableStream>(encoded: T, feed: string | undefined): T {
	if (feed === undefined) return encoded;
	return encoded.pipeThrough(
		new TransformStream<RTCEncodedVideoFrame, RTCEncodedVideoFrame>({
			transform(frame, controller) {
				const id = routes.get(feed);
				// Without its swap nothing is sent, because viewers must never see the placeholder.
				if (id === undefined || swaps.get(id)?.fill(frame)) controller.enqueue(frame);
			},
			flush() {
				routes.delete(feed);
			},
		}),
	) as T;
}
