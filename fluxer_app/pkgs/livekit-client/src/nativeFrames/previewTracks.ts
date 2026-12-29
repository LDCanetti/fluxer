// SPDX-License-Identifier: AGPL-3.0-or-later

const previews = new WeakMap<MediaStreamTrack, MediaStreamTrack>();

/** What the sharer sees on their own screen in place of the placeholder. */
export function setPreviewTrack(placeholder: MediaStreamTrack, preview: MediaStreamTrack): void {
	previews.set(placeholder, preview);
}

export function previewTrackOf(track: MediaStreamTrack): MediaStreamTrack {
	return previews.get(track) ?? track;
}
