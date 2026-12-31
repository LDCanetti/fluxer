# AV1 for native screen shares (Windows, LiveKit calls)

Status: part 1 of the approved capture upgrades (`2026-12-31-capture-upgrades-design.md`). Comparison and prototype done.

## Why

At the same bitrate AV1 looks better than H.264, most of all in fast motion and at low bitrates. VMAF average / worst 5%, 3440x1440 at 60 fps, NVENC with the engine's settings, moving game artwork (not game footage):

| Clip | Mbps | H.264 | H.265 | AV1 |
|---|---|---|---|---|
| Camera swings | 6 | 84 / 69 | 85 / 73 | 86 / 77 |
| Camera swings | 12 | 93 / 85 | 93 / 85 | 94 / 89 |
| Turning camera | 6 | 72 / 62 | 82 / 72 | 83 / 76 |
| Turning camera | 12 | 84 / 80 | 88 / 84 | 90 / 87 |

## Goals

1. A native share uses AV1 when AV1 sharing is on in the sharer's settings, the sharer's card encodes it in hardware, and every viewer's app says it can play it. Otherwise H.264, as today.
2. When someone who can't play AV1 joins or starts watching, the running share changes to H.264 by itself, without waiting for the 10-second hold.
3. H.264 shares behave exactly as today.

## Non-goals

- H.265: AV1 did better in every case, and there is no software H.265 encoder for the placeholder.
- Going back up to AV1 during a share. Fluxer never upgrades a running share.
- Turning AV1 sharing on by default. Upstream keeps it off for compatibility.
- Changing the bitrate.

## What would make this a failure

- A viewer sees nothing, or a frozen picture, because of the format.
- H.264 shares get slower, later or less reliable.
- Weekly merges get much harder.

## Approaches

| | Trade-off |
|---|---|
| AV1 placeholder, engine frames swapped in (chosen) | Same connection, encryption and viewers as today |
| Second track just for AV1 | Twice the upload, and viewers must choose |
| Let Chromium encode AV1 | Loses the engine's low cost |

## Rules from the prototype

1. A placeholder key frame waits for an engine key frame, and older waiting engine frames are thrown away.
2. For AV1 a placeholder is never dropped. It waits for the next engine frame.
3. No keep-alive placeholders are written while one waits.
4. The temporal delimiter is removed. With encryption on, viewers can't decrypt the video otherwise.
5. Every key frame starts with a sequence header.
6. One layer, no simulcast, no backup codec.

## Known risks

- One of 54 AV1 runs stalled for about 7 s in the server. It did not come back in 18 AV1 and 18 H.264 runs side by side. Watch for it.
- Only NVIDIA was tested.
