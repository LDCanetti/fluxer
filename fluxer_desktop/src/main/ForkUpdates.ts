// SPDX-License-Identifier: AGPL-3.0-or-later

import {FORK_RELEASE, readFeedVersion} from '@electron/common/ForkRelease';
import {createChildLogger} from '@electron/common/Logger';
import type {ModulePollPlan} from '@electron/common/ModulePollPlan';
import {armDesktopUpdate, checkDesktopUpdateNow} from '@electron/main/DesktopUpdateGate';
import {armDesktopUpdatePoll, stopDesktopUpdatePoll} from '@electron/main/DesktopUpdatePoll';
import {type DesktopUpdateProbe, DesktopUpdateRun} from '@electron/main/DesktopUpdateRun';
import {shouldDisableModuleUpdatesForLaunch} from '@electron/main/LaunchOptions';
import {hasQuitStarted, observeRendererLaunchConfirmed} from '@electron/main/ModuleBootHandoff';
import {compareShellVersions} from '@electron/main/ModuleVersion';
import {resolveShellUpdatePlan} from '@electron/main/ShellUpdateCapability';
import {app, net, shell} from 'electron';

const FEED_TIMEOUT_MS = 30_000;
const POLL_PLAN: ModulePollPlan = {
	intervalMs: 30 * 60_000,
	hiddenIntervalMs: 2 * 60 * 60_000,
	jitterRatio: 0.15,
};

async function probeFeed(feedUrl: string): Promise<DesktopUpdateProbe> {
	const response = await net.fetch(`${feedUrl}/releases.win.json`, {
		cache: 'no-store',
		signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
	});
	if (!response.ok) {
		throw new Error(`The release feed answered ${response.status}`);
	}
	const latest = readFeedVersion(await response.json(), compareShellVersions);
	return {
		shellLatestVersion: latest,
		shellNewer: compareShellVersions(latest, app.getVersion()) > 0,
		modulesChanged: false,
	};
}

/**
 * Fork builds turn the module system off, so the module updater that normally looks for new versions never runs.
 * This looks for them on the fork's GitHub releases and hands them to the same download and restart code.
 */
export function armForkUpdates(isWindowShown: () => boolean): void {
	const release = FORK_RELEASE;
	if (release === null || shouldDisableModuleUpdatesForLaunch()) {
		return;
	}
	const logger = createChildLogger('ForkUpdates');
	const shellUpdatePlan = resolveShellUpdatePlan();
	if (!('updater' in shellUpdatePlan) || shellUpdatePlan.updater !== 'velopack') {
		logger.info('This copy was not installed with the setup file, so it does not update itself');
		return;
	}
	const run = new DesktopUpdateRun({
		probe: () => probeFeed(release.feed),
		stageModules: async () => false,
		activateStagedModules: async () => null,
		shellUpdatePlan,
		takeover: {reloadInPlace: async () => {}},
		openDownloadsPage: () => shell.openExternal(release.page),
		reportFailure: (failure) => {
			void import('@electron/main/DesktopUpdatePrompt')
				.then(({reportDesktopUpdateFailure}) => reportDesktopUpdateFailure(failure))
				.catch((error: unknown) => {
					logger.error('Failed to report the update failure', error);
				});
		},
		logger,
	});
	armDesktopUpdate({
		check: (manual) => run.check({manual}),
		start: () => run.start(),
	});
	const stopObserving = observeRendererLaunchConfirmed(() => {
		stopObserving();
		run.markLaunchSettled();
		if (hasQuitStarted()) {
			return;
		}
		armDesktopUpdatePoll({plan: POLL_PLAN, check: () => checkDesktopUpdateNow(), isWindowShown, logger});
	});
	app.once('before-quit', stopDesktopUpdatePoll);
}
