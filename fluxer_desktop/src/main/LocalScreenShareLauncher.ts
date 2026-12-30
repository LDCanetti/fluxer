// SPDX-License-Identifier: AGPL-3.0-or-later

import type {MainToFluxerVoiceHostMessage} from '@electron/voice-host/FluxerVoiceHostProtocol';
import {
	type LocalScreenShareJob,
	type LocalScreenSharePortResult,
	readLocalScreenShareRequest,
	type ScreenPoint,
} from '@fluxer/desktop_ipc/src/LocalScreenShareContract';

export interface LocalScreenShareProcess {
	postMessage(message: MainToFluxerVoiceHostMessage, transfer?: ReadonlyArray<unknown>): void;
	onExit(listener: () => void): void;
	onSpawn(listener: () => void): void;
	pid(): number | null;
	kill(): void;
}

export interface LocalScreenShareLink {
	/** Each side gets its control port, then its video port. */
	createPorts(): {readonly host: ReadonlyArray<unknown>; readonly renderer: ReadonlyArray<unknown>};
	deliver(ports: ReadonlyArray<unknown>, portId: number): boolean;
	watchInvalidation(onInvalidated: () => void): {dispose(): void};
}

export interface LocalScreenShareLauncherDependencies {
	readonly fork: () => LocalScreenShareProcess;
	readonly nativeAvailable: () => Promise<boolean>;
	/** A point on the screen with this source id, or null when it is not certain which screen it is. */
	readonly screenPoint: (sourceId: string) => ScreenPoint | null;
	readonly processesChanged: (processIds: ReadonlyArray<number>, exitedProcessIds: ReadonlyArray<number>) => void;
}

/** Windows refuses GPU priority to a process that does not use the GPU yet, which takes the engine about a second. */
const PRIORITY_RETRIES_MS = [1000, 2000, 4000];

interface RunningShare {
	readonly process: LocalScreenShareProcess;
	readonly timers: Array<ReturnType<typeof setTimeout>>;
	watcher: {dispose(): void} | null;
	processId: number | null;
	exited: boolean;
}

/** Gives each native share a process of its own, so a crash in capture can't end a call. */
export class LocalScreenShareLauncher {
	private readonly live = new Set<RunningShare>();
	private current: RunningShare | null = null;
	private lastPortId = 0;
	private generation = 0;

	constructor(private readonly deps: LocalScreenShareLauncherDependencies) {}

	async request(link: LocalScreenShareLink, value: unknown): Promise<LocalScreenSharePortResult> {
		const request = readLocalScreenShareRequest(value);
		if (request === null) return {ok: false, reason: 'invalid_request'};
		let job: LocalScreenShareJob = request;
		if (request.sourceId.startsWith('screen:')) {
			const screenPoint = this.deps.screenPoint(request.sourceId);
			if (screenPoint === null) return {ok: false, reason: 'unknown_screen'};
			job = {...request, screenPoint};
		}
		const generation = ++this.generation;
		if (!(await this.deps.nativeAvailable())) return {ok: false, reason: 'unavailable'};
		if (generation !== this.generation) return {ok: false, reason: 'replaced'};
		// The running share stays on air until the app has the next one, and then stops it.
		for (const share of this.live) if (share !== this.current) this.end(share);

		let child: LocalScreenShareProcess;
		try {
			child = this.deps.fork();
		} catch {
			return {ok: false, reason: 'fork_failed'};
		}
		const share: RunningShare = {process: child, timers: [], watcher: null, processId: null, exited: false};
		this.current = share;
		this.live.add(share);
		child.onSpawn(() => {
			if (share.exited) return;
			share.processId = child.pid();
			this.reportProcesses([]);
			for (const delay of PRIORITY_RETRIES_MS) share.timers.push(setTimeout(() => this.reportProcesses([]), delay));
		});
		child.onExit(() => {
			share.exited = true;
			for (const timer of share.timers) clearTimeout(timer);
			share.watcher?.dispose();
			this.live.delete(share);
			if (this.current === share) this.current = null;
			this.reportProcesses(share.processId === null ? [] : [share.processId]);
		});
		share.watcher = link.watchInvalidation(() => this.end(share));

		const {host, renderer} = link.createPorts();
		child.postMessage({type: 'localScreenShare', request: job}, host);
		const portId = ++this.lastPortId;
		if (!link.deliver(renderer, portId)) {
			this.end(share);
			return {ok: false, reason: 'stale_document'};
		}
		return {ok: true, portId};
	}

	stop(): void {
		this.generation++;
		for (const share of this.live) this.end(share);
	}

	private end(share: RunningShare | null): void {
		if (share === null || share.exited) return;
		if (this.current === share) this.current = null;
		share.watcher?.dispose();
		share.watcher = null;
		share.process.kill();
	}

	private reportProcesses(exited: ReadonlyArray<number>): void {
		const processIds = [...this.live].flatMap(({processId}) => (processId === null ? [] : [processId]));
		this.deps.processesChanged(processIds, exited);
	}
}
