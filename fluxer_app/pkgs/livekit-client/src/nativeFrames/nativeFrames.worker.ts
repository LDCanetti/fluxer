// SPDX-License-Identifier: AGPL-3.0-or-later

import {handleNativeFramesMessage, withNativeFrames} from './nativeFrameSwaps.ts';

/** For calls without encryption. Encrypted calls swap frames in the encryption worker instead. */
self.addEventListener('message', (event) => {
	handleNativeFramesMessage(event.data);
});

self.onrtctransform = (event: RTCTransformEvent) => {
	const {readable, writable, options} = event.transformer;
	withNativeFrames(readable, (options as {nativeFramesFeed: string}).nativeFramesFeed)
		.pipeTo(writable)
		.catch(() => {});
};
