// SPDX-License-Identifier: AGPL-3.0-or-later

export const LOCAL_SCREEN_SHARE_CHANNELS = Object.freeze({
	request: 'fluxer-local-screen-share:request',
	port: 'fluxer-local-screen-share:port',
} as const);

export const LOCAL_SCREEN_SHARE_WINDOW_PORT_MESSAGE_TYPE = 'fluxer-local-screen-share:port';

export type LocalScreenShareCodec = 'h264' | 'av1';

export interface LocalScreenShareTarget {
	/** The engine uses H.264 when this is missing, also on a retarget of a share that was AV1. */
	readonly codec?: LocalScreenShareCodec;
	readonly fps: number;
	readonly bitrateBps: number;
	readonly maxWidth: number;
	readonly maxHeight: number;
}

export interface LocalScreenShareRequest extends LocalScreenShareTarget {
	readonly sourceId: string;
	readonly cursor: 'always' | 'never' | 'auto';
}

export interface ScreenPoint {
	readonly x: number;
	readonly y: number;
}

/** What the engine gets. For a screen, the point says which one: the engine numbers screens in its own order. */
export interface LocalScreenShareJob extends LocalScreenShareRequest {
	readonly screenPoint?: ScreenPoint;
}

export interface LocalScreenShareStats {
	readonly encoder: string;
	readonly hardware: boolean;
	readonly fps: number;
	readonly offeredFps: number;
	readonly encodeMs: number;
	readonly width: number;
	readonly height: number;
}

/** Without `rgba` there is no picture to show. */
export interface LocalScreenShareSnapshot {
	readonly id: number;
	readonly width: number;
	readonly height: number;
	readonly rgba?: Uint8Array | null;
}

export const LOCAL_SCREEN_SHARE_SNAPSHOT_EDGE_MAX = 640;

/** The control port carries these to the app. Encoded frames use a port of their own, so a worker can own it. */
export type LocalScreenShareToApp =
	| {readonly kind: 'started'}
	| {readonly kind: 'failed'; readonly detail: string}
	| {readonly kind: 'ended'}
	| {readonly kind: 'stats'; readonly stats: LocalScreenShareStats}
	| {readonly kind: 'snapshot'; readonly snapshot: LocalScreenShareSnapshot};

export type LocalScreenShareToHost =
	| ({readonly kind: 'retarget'} & LocalScreenShareTarget)
	| {readonly kind: 'snapshot'; readonly id: number}
	| {readonly kind: 'stop'};

export interface LocalScreenShareWindowPortMessage {
	readonly type: typeof LOCAL_SCREEN_SHARE_WINDOW_PORT_MESSAGE_TYPE;
	readonly portId: number;
}

export type LocalScreenSharePortResult =
	| {readonly ok: true; readonly portId: number}
	| {readonly ok: false; readonly reason: string};

const SOURCE_ID_PATTERN = /^(?:screen|window):(?:0x[0-9a-fA-F]{1,16}|[0-9]{1,20}):[0-9]{1,10}$/;

function readWhole(value: unknown, min: number, max: number): number | null {
	return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : null;
}

export function readLocalScreenShareTarget(value: unknown): LocalScreenShareTarget | null {
	const record = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
	const fps = readWhole(record.fps, 1, 240);
	const bitrateBps = readWhole(record.bitrateBps, 100_000, 200_000_000);
	const maxWidth = readWhole(record.maxWidth, 2, 16_384);
	const maxHeight = readWhole(record.maxHeight, 2, 16_384);
	if (fps === null || bitrateBps === null || maxWidth === null || maxHeight === null) return null;
	const {codec} = record;
	if (codec !== undefined && codec !== 'h264' && codec !== 'av1') return null;
	return {fps, bitrateBps, maxWidth, maxHeight, ...(codec === undefined ? {} : {codec})};
}

export function readLocalScreenShareRequest(value: unknown): LocalScreenShareRequest | null {
	const target = readLocalScreenShareTarget(value);
	const {sourceId, cursor} = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
	if (target === null || typeof sourceId !== 'string' || !SOURCE_ID_PATTERN.test(sourceId)) return null;
	if (cursor !== 'always' && cursor !== 'never' && cursor !== 'auto') return null;
	return {...target, sourceId, cursor};
}
