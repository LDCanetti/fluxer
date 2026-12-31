// SPDX-License-Identifier: AGPL-3.0-or-later

import {Nagbar} from '@app/features/app/components/layout/Nagbar';
import {NagbarButton} from '@app/features/app/components/layout/NagbarButton';
import {NagbarContent} from '@app/features/app/components/layout/NagbarContent';
import {NAGBAR_TONES, NagbarToneKind} from '@app/features/app/components/layout/NagbarTones';
import MobileLayout from '@app/features/ui/state/MobileLayout';
import * as VoiceSettingsCommands from '@app/features/voice/commands/VoiceSettingsCommands';
import {pushActiveStreamSettings} from '@app/features/voice/components/StreamSettingsMenuContent';
import ActiveScreenShareSource from '@app/features/voice/state/ActiveScreenShareSource';
import ScreenShareAdviceState from '@app/features/voice/state/ScreenShareAdviceState';
import VoiceSettings, {type ScreenshareResolution} from '@app/features/voice/state/VoiceSettings';
import {getDisplayShareEnvironment} from '@app/features/voice/utils/ScreenShareEnvironment';
import {resolveScreenShareFrameRate, resolveScreenShareQualityPick} from '@app/features/voice/utils/ScreenShareOptions';
import {getVideoQualityCaps} from '@app/features/voice/utils/VideoQualityEntitlement';
import {Trans} from '@lingui/react/macro';
import {observer} from 'mobx-react-lite';

async function switchResolution(resolution: ScreenshareResolution): Promise<void> {
	const context = ActiveScreenShareSource.getShareContext() ?? 'display';
	const patch = resolveScreenShareQualityPick(
		{
			mode: VoiceSettings.getStreamingMode(),
			storedResolution: VoiceSettings.getScreenshareResolution(),
			storedFrameRate: resolveScreenShareFrameRate(VoiceSettings.getVideoFrameRate()),
			caps: getVideoQualityCaps(),
			context,
		},
		{axis: 'resolution', resolution},
	);
	ScreenShareAdviceState.hide();
	if (patch === null) return;
	VoiceSettingsCommands.update(patch);
	await pushActiveStreamSettings(context, await getDisplayShareEnvironment());
}

export const ScreenShareAdviceNagbar = observer(() => {
	const isMobile = MobileLayout.isMobileLayout();
	const {suggestion} = ScreenShareAdviceState;
	if (suggestion === null) return null;
	const {height, frameRate, resolution, suggestedHeight} = suggestion;
	return (
		<Nagbar
			isMobile={isMobile}
			backgroundColor={NAGBAR_TONES[NagbarToneKind.ENCODER].backgroundColor}
			textColor={NAGBAR_TONES[NagbarToneKind.ENCODER].textColor}
			dismissible
			onDismiss={ScreenShareAdviceState.dismiss}
			data-flx="voice.screen-share-advice-nagbar.nagbar"
		>
			<NagbarContent
				isMobile={isMobile}
				message={
					<Trans>
						<strong data-flx="voice.screen-share-advice-nagbar.strong">
							Your PC can't keep up with {height}p at {frameRate} FPS.
						</strong>{' '}
						Try {suggestedHeight}p for a smoother stream.
					</Trans>
				}
				onDismiss={ScreenShareAdviceState.dismiss}
				actions={
					<>
						<NagbarButton
							isMobile={isMobile}
							onClick={() => void switchResolution(resolution)}
							data-flx="voice.screen-share-advice-nagbar.switch"
						>
							<Trans>Switch to {suggestedHeight}p</Trans>
						</NagbarButton>
						<NagbarButton
							isMobile={isMobile}
							onClick={ScreenShareAdviceState.dismiss}
							data-flx="voice.screen-share-advice-nagbar.dismiss"
						>
							<Trans>Not now</Trans>
						</NagbarButton>
					</>
				}
				data-flx="voice.screen-share-advice-nagbar.content"
			/>
		</Nagbar>
	);
});
