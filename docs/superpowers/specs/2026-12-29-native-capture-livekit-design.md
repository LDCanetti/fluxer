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
