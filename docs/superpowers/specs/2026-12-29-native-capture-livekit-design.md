# Low-overhead screen capture on LiveKit calls (Windows)

Status: approach approved by the owner on 2026-12-29. The A or B decision is made by the prototype below.

## Why

Screen sharing on a LiveKit call uses Chromium's capture. Measured on an RTX 5080 PC, sharing a 60fps game at 1440p gave 32-39fps, with Fluxer's main processes using about 65% of one CPU core. The encoder, network and total GPU load weren't the limit. Many users have much weaker PCs, so the goal is low overhead for everyone, not only 60fps on a fast PC.

## Goals

- The stream follows the game's fps, up to the fps the user picked (15, 30, 60 or 120).
- Capturing and encoding cost as little CPU and GPU time as possible.
- When the PC can't keep up, Fluxer advises the user to lower the resolution.

| Target | Value |
|---|---|
| Stream fps | At least 95% of the game's fps, up to the chosen limit |
| Fluxer CPU while sharing | At most half of today's |
| Game fps lost to sharing | 5% or less |

## Non-goals

- Replacing LiveKit. It relays the video and delivered every frame with 0% loss.
- Changing anything for viewers or on the server.
- macOS and Linux. They keep the current path.
- Matching ShadowPlay's picture quality at 6 Mbps. That depends on bitrate.

## What would make this a failure

- It's fast on the owner's PC but slower than today on a weak one.
- It attaches to or injects into games. Anti-cheat software may react.
- A share fails where Chromium's capture would have worked.
- The resolution changes without the user agreeing.

## Approaches

| | How | Trade-off |
|---|---|---|
| A | Fluxer's native engine captures. Frames go to Chromium as shared GPU textures, and Chromium encodes and sends | Smaller change. Passing every frame through the app's processes may cost too much |
| B | The native engine captures, encodes and sends to LiveKit | Lowest overhead. Much larger: needs its own LiveKit connection, and stats and stream controls must be rebuilt on it |
| C | Move to Fluxer's own voice server | Rejected. Not available to self-hosted instances yet, and it replaces LiveKit |

The owner chose to start with A and switch to B if A costs too much. The prototype decides:

- **A** if it meets the stream fps target and at most half of today's CPU use.
- **B** if either is missed and the native capture on its own meets both.
- **Stop and rethink** if the native capture on its own misses them.

## Behaviour

- Sharing screens and windows works as it does now.
- A setting turns native capture on or off. If native capture can't start or fails during a share, Fluxer uses Chromium's capture and logs why.
- The newest frame always wins. Frames are never queued up behind a slow encoder.
- Frames stay on the GPU. A path that copies them through the CPU is a fallback only.

### Advice when the PC can't keep up

> **Your PC can't keep up with 1440p at 60 FPS.** Try 1080p for a smoother stream. [Switch to 1080p] [Not now]

- Shown only after several seconds of capture or encoding falling behind.
- Not shown when the game itself is slow or the network is the limit. Frames offered by Windows are compared with frames delivered, so a slow game isn't mistaken for a slow PC.
- Suggests one step down at a time. Nothing changes until the user clicks.
- "Not now" hides it for the rest of that share.

## Constraints

- Windows Graphics Capture, through the repo's existing engine in `fluxer_voice/desktop/src/capture/win`. No game hooks.
- The test app installs next to the official Fluxer, with its own data folder and no automatic updates.
- The code stays under AGPL-3.0 in the public fork.

## Testing

- The same measurements as the baseline: server fps, frame gaps, game fps, CPU and GPU by process.
- 1440p60 and 1080p60, with the game capped at 60 and at 120.
- The AMD built-in graphics as a rough stand-in for a weak PC. This doesn't replace a real one: a modest PC must be tested before the work is called done.

## Builder's choices

Thresholds for the advice, the texture hand-off details, file layout and how the setting is named.

## Prototype results (2026-12-29)

B was chosen. Sharing a 60fps game, B reached 60fps with 4-7% of one core, A reached 54-55fps with 45-47%, and Chromium 33-37fps with 67%.

With the game uncapped and the GPU about 96% busy, B cost 5.7% and 6.5% of the game's fps in two runs, over the 5% target. About four-fifths of that is capture and resize. Asking Windows for fewer frames (`SPIKE_UPDATE_PERCENT=90`) gave 4.9% in a single run. Still to test: capture without the resize.

## How B sends (approved by the owner on 2026-12-29)

The engine can't open its own LiveKit connection. The API gives each voice connection one identity (`user_<user>_<connection>`), LiveKit drops the older connection when an identity joins twice, and a second identity would need a server change.

Instead, the existing connection publishes a tiny placeholder video, and the engine's finished H.264 frames replace its frames in the sender's encoded transform, before end-to-end encryption.

Loopback test in Electron 44.10.0 (`fluxer-spike/carrier`, software H.264 encoder as a stand-in for the engine, 2966x1242 at 60fps and 6 Mbps, 12 s): 60fps received, none skipped or out of order, 22 ms median delay, and requests for a new key frame worked.

What the test showed the build needs:

- The connection must start at the share's bitrate (`x-google-start-bitrate`). Without it the delay grew to over a second.
- The placeholder must stay tiny (320x180). 1280x720 stalled.
- The engine must follow the connection's target bitrate. Oversending builds up delay.
- A key frame request on the placeholder must reach the engine. When frames pile up, skip to the next key frame.

Not tested yet: a real LiveKit server, encryption on, a poor network, the engine's own encoder as the source, and the CPU cost of passing frames to the renderer.

Later the same day: 3440x1440 at 6 Mbps also worked (59.4fps, 16 ms median delay). At 9 Mbps and above the delay grew to 149 ms or more, at 1080p too, so bitrate is the limit and not picture size. The build plan solves this first: `docs/superpowers/plans/2026-12-29-native-capture-livekit.md`.

### Above 6 Mbps (Task 1 of the build plan, 2026-12-29)

Tested through a local LiveKit 1.12.0 server with encryption on, using Fluxer's own LiveKit client. The video was a 3440x1440 recording at 60fps, padded to the wanted bitrate as a stand-in for the engine.

| Run (20 s, the 6 Mbps one 12 s) | Received | Median delay | Slowest second's 95th percentile |
|---|---|---|---|
| 13 Mbps, run 1 | 60fps or more every second | 28 ms | 39 ms |
| 13 Mbps, run 2 | 60fps or more every second | 29 ms | 37 ms |
| 13 Mbps, run 3 | 60fps or more every second | 29 ms | 38 ms |
| 6 Mbps | 60fps or more every second | 12 ms | 19 ms |

The first 4 seconds of each run are left out. The bitrate starts near 5 Mbps and reaches 13 after about 14 s, so the first seconds of a share are less sharp.

What made it work, all needed in the app:

- **Follow the connection's estimate.** Start at 4 Mbps, then every 200 ms set the engine to 80% of `availableOutgoingBitrate`, never above the user's bitrate. Sending above the estimate is what built up delay.
- **Use a 128x72 placeholder.** At 320x180 Chromium picked the graphics card's encoder, which stopped producing frames in most runs through the server. At 128x72 it picks the CPU encoder for that track only.
- **Write an extra placeholder frame** when more than one engine frame is waiting, so a skipped placeholder doesn't add delay for the rest of the share.
- **Make a new key frame** when a viewer asks for one.

Not tested: a real network, and the engine's own encoder, which has larger key frames than this recording. Runs made while a game was using the graphics card could not be judged: the frames arrived and were decoded at 60fps, but the test's own frame reader fell behind.

The finished code was then run the same way, with and without encryption: 60fps at 10 to 18 ms, and about a second's gap on a full reconnect. It also needs the connection to start at 5 Mbps. LiveKit's own 1.5 Mbps start let one share drop to 1.3 Mbps and climb for half a minute.
