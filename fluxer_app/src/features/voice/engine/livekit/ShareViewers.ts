// SPDX-License-Identifier: AGPL-3.0-or-later

import ScreenShareCodecNegotiation from '@app/features/voice/engine/ScreenShareCodecNegotiation';
import voiceStates from '@app/features/voice/engine/v2/VoiceEngineV2AppVoiceStateAdapter';

/** Voice states come one by one, but also in bulk after a gateway reconnect. */
export function watchShareViewers(ownConnectionId: () => string | null): void {
	voiceStates.subscribe(() => {
		const own = ownConnectionId();
		// When the server's states are gone, everyone would count as a viewer.
		if (own !== null && voiceStates.getVoiceStateByConnectionId(own) !== null) {
			ScreenShareCodecNegotiation.checkViewers();
		}
	});
}
