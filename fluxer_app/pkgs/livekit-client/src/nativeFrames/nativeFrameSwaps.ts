// SPDX-License-Identifier: AGPL-3.0-or-later

import {NativeFrameSwap} from './NativeFrameSwap.ts';

export type NativeFramesMessage =
	| {kind: 'nativeFrames'; data: {id: string; port: MessagePort; placeholder: WritableStream<VideoFrame>}}
	| {kind: 'nativeFramesTarget'; data: {id: string; bitrateBps: number}}
	| {kind: 'closeNativeFrames'; data: {id: string}};

const swaps = new Map<string, NativeFrameSwap>();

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
		default:
			return false;
	}
}

/** Without an id this is an ordinary track, and its frames pass unchanged. */
export function withNativeFrames<T extends ReadableStream>(encoded: T, id: string | undefined): T {
	if (id === undefined) return encoded;
	const swap = swaps.get(id);
	// Nothing at all is better than showing viewers the placeholder.
	if (swap === undefined) return encoded.pipeThrough(new TransformStream({transform() {}})) as T;
	return swap.attach(encoded) as T;
}
