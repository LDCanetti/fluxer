# Capture upgrades (Windows, LiveKit calls)

Status: approved by the owner on 2026-12-31. Builds on `2026-12-29-native-capture-livekit-design.md`.

## Why

The engine already keeps up on a fast PC. Three gaps remain: H.264 only, a share that freezes without a word when a game takes the display in exclusive fullscreen, and no check for graphics work that is still unfinished, which hurts slower PCs.

## Goals

1. AV1 or H.265 on LiveKit shares, only if a comparison at 6, 8 and 12 Mbps shows a clear gain. Used only while every viewer can decode it. H.264 returns when someone who can't joins or starts watching.
2. A full-screen share keeps moving while a game holds the display in exclusive fullscreen.
3. A capture is skipped, before any graphics work is submitted for it, while earlier capture work is unfinished.

## Non-goals

- Game hooks or anything else inside another process.
- GDI capture. Chromium stays the fallback.
- Copying another product's code. Only publicly known Windows interfaces and our own design.

## What would make this a failure

- A window share shows anything outside the chosen window.
- A screen that stops changing right after a skip stays one picture behind for viewers.
- The game loses more fps than today (about 4.5% on the test PC).
- A share that works today stops working.

## Approaches

| | Trade-off |
|---|---|
| Exclusive fullscreen: duplication only while Windows Graphics Capture is stalled (chosen) | Small change, no cost in normal use |
| Duplication always for screens | Needs cursor drawing, rotation and more, for no gain in normal use |
| Skip on unfinished work: event queries on the capture device (chosen) | Sees capture and scaling only, not the encoder's device |
| Skip on overall GPU load | A busy card is normal in games, so it would skip needlessly |

## Limits accepted

- Duplication is for full-screen shares only, never window shares.
- No mouse pointer is drawn during duplication unless Windows includes it in the picture.
- A rotated display stays on Windows Graphics Capture.
