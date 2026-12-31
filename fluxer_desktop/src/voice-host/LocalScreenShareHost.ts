// SPDX-License-Identifier: AGPL-3.0-or-later

import {errorMessage} from '@electron/common/ErrorMessage';
import {FluxerVoiceHostExitCode} from '@fluxer/desktop_ipc/src/FluxerVoiceContract';
import {
	LOCAL_SCREEN_SHARE_SNAPSHOT_EDGE_MAX,
	type LocalScreenShareCodec,
	type LocalScreenShareRequest,
	type LocalScreenShareSnapshot,
	type LocalScreenShareStats,
	type LocalScreenShareTarget,
	type LocalScreenShareToApp,
	readLocalScreenShareTarget,
} from '@fluxer/desktop_ipc/src/LocalScreenShareContract';

const STATS_INTERVAL_MS = 1000;

// Leaves time for the last message to reach the app before the process exits.
const EXIT_DELAY_MS = 250;

export interface LocalScreenShareEngine {
	setTarget(bitrateBps: number): void;
	requestKeyFrame(): void;
	setPaused(paused: boolean): void;
	retarget(target: LocalScreenShareTarget): void;
	snapshot(id: number, maxEdge: number): void;
	stats(): LocalScreenShareStats | null;
	stop(): void;
}

export interface LocalScreenShareEngineEvents {
	readonly onFrame: (frame: {
		readonly data: Uint8Array;
		readonly key: boolean;
		readonly timestampUs: number;
		readonly width: number;
		readonly height: number;
		/** An older installed engine sends none. */
		readonly codec?: LocalScreenShareCodec;
	}) => void;
	readonly onSnapshot: (snapshot: LocalScreenShareSnapshot) => void;
	readonly onNotice: (notice: {readonly kind: 'started' | 'failed' | 'ended'; readonly detail?: string | null}) => void;
}

export interface LocalScreenSharePort {
	postMessage(message: unknown): void;
	onMessage(listener: (data: unknown) => void): void;
	onClose(listener: () => void): void;
	start(): void;
	close(): void;
}

export interface LocalScreenShareHostDependencies {
	readonly startEngine: (
		request: LocalScreenShareRequest,
		events: LocalScreenShareEngineEvents,
	) => LocalScreenShareEngine;
	readonly exit: (code: number) => void;
	readonly log: (message: string, detail?: unknown) => void;
}

function readRecord(data: unknown): Record<string, unknown> {
	return typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};
}

/** Runs one native share in this process. The process ends with the share. */
export function serveLocalScreenShare(
	control: LocalScreenSharePort,
	video: LocalScreenSharePort,
	request: LocalScreenShareRequest,
	deps: LocalScreenShareHostDependencies,
): void {
	let engine: LocalScreenShareEngine | null = null;
	let statsTimer: ReturnType<typeof setInterval> | null = null;
	let ended = false;

	const send = (message: LocalScreenShareToApp): void => control.postMessage(message);
	const end = (last: LocalScreenShareToApp | null): void => {
		if (ended) return;
		ended = true;
		if (statsTimer !== null) clearInterval(statsTimer);
		try {
			engine?.stop();
		} catch (error) {
			deps.log('The native screen share failed to stop', errorMessage(error));
		}
		if (last === null) {
			video.close();
			deps.exit(FluxerVoiceHostExitCode.CLEAN);
			return;
		}
		send(last);
		setTimeout(() => {
			video.close();
			deps.exit(FluxerVoiceHostExitCode.CLEAN);
		}, EXIT_DELAY_MS);
	};
	const command = (run: (running: LocalScreenShareEngine) => void): void => {
		if (engine === null || ended) return;
		try {
			run(engine);
		} catch (error) {
			end({kind: 'failed', detail: errorMessage(error)});
		}
	};

	control.onClose(() => end(null));
	control.onMessage((data) => {
		const message = readRecord(data);
		if (message.kind === 'stop') {
			end(null);
			return;
		}
		if (message.kind === 'snapshot' && Number.isInteger(message.id)) {
			command((running) => running.snapshot(message.id as number, LOCAL_SCREEN_SHARE_SNAPSHOT_EDGE_MAX));
			return;
		}
		const target = message.kind === 'retarget' ? readLocalScreenShareTarget(message) : null;
		if (target !== null) command((running) => running.retarget(target));
	});
	video.onMessage((data) => {
		const {kind, bitrateBps, paused} = readRecord(data);
		if (kind === 'keyFrame') {
			command((running) => running.requestKeyFrame());
		} else if (kind === 'paused' && typeof paused === 'boolean') {
			command((running) => running.setPaused(paused));
		} else if (kind === 'target' && typeof bitrateBps === 'number' && Number.isFinite(bitrateBps) && bitrateBps > 0) {
			command((running) => running.setTarget(Math.round(bitrateBps)));
		}
	});

	try {
		engine = deps.startEngine(request, {
			onFrame: ({data, key, codec = 'h264'}) => {
				if (!ended) video.postMessage({kind: 'frame', data, key, codec});
			},
			onSnapshot: (snapshot) => {
				if (!ended) send({kind: 'snapshot', snapshot});
			},
			onNotice: ({kind, detail}) => {
				if (ended) return;
				if (kind === 'failed') {
					end({kind, detail: detail ?? 'unknown'});
				} else if (kind === 'ended') {
					end({kind});
				} else {
					send({kind});
				}
			},
		});
	} catch (error) {
		deps.log('The native screen share could not start', errorMessage(error));
		end({kind: 'failed', detail: errorMessage(error)});
		return;
	}
	statsTimer = setInterval(() => {
		command((running) => {
			const stats = running.stats();
			if (stats !== null) send({kind: 'stats', stats});
		});
	}, STATS_INTERVAL_MS);
	control.start();
	video.start();
}
