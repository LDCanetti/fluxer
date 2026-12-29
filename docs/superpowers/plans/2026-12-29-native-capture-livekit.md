# Native Capture on LiveKit Calls Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On Windows, screen shares on LiveKit calls are captured and encoded by Fluxer's native engine instead of Chromium, and Fluxer suggests a lower resolution when the PC can't keep up.

**Architecture:** The engine captures and encodes in Fluxer's existing voice host process and sends finished H.264 frames over a message port to a worker in the app window. LiveKit publishes a 128x72 placeholder track. The worker swaps each placeholder frame for an engine frame before encryption. The app's existing native share path (`NativeScreenShareFactory`, now used only on Fluxer's own voice servers) starts, switches, stops and falls back.

**Tech Stack:** Rust, napi-rs, Windows Graphics Capture, NVENC/AMF/QSV through FFmpeg, Electron 44, TypeScript, the vendored `livekit-client` 2.22.3.

**Spec:** `docs/superpowers/specs/2026-12-29-native-capture-livekit-design.md`

## Global Constraints

- Work on branch `native-capture`, created from `fork-updates`. Don't merge the prototype code. Pushing to `main` publishes a release: ask the owner first.
- The owner merges upstream every weekend. Put new code in new files and keep edits to upstream files to a few lines.
- Windows only. macOS, Linux, browsers and Fluxer's own voice servers behave as before.
- No server changes and no game hooks. Don't use `win-game-capture`.
- H.264 only, one layer, no simulcast and no backup codec.
- Targets: stream at least 95% of the game's fps up to the chosen limit; at most half of today's CPU; 5% or less of the game's fps lost.
- The newest frame wins. Frames are never queued behind a slow encoder or connection.
- Nothing about quality changes without the user clicking.
- Advice text, exactly: "**Your PC can't keep up with 1440p at 60 FPS.** Try 1080p for a smoother stream. [Switch to 1080p] [Not now]"
- Upstream publishes no tests for `fluxer_app` or the engine, and `fluxer_app` has no test runner. Tests for new TypeScript files, except the voice host's, go in `fluxer_desktop/src/fork-tests/` and run with `pnpm exec vitest run src/fork-tests` from `fluxer_desktop`. New app modules therefore take what they need as constructor arguments and import nothing from `@app` except types.
- Rust tests sit in the new files under `#[cfg(test)]` and run in GitHub Actions, where FFmpeg is built. Add a `cargo test` step to `fork-release.yaml` in Task 2.
- Every new file starts with `// SPDX-License-Identifier: AGPL-3.0-or-later`.

## Known risk

Loopback tests, 12 s each, with a software encoder standing in for the engine:

| Size | Video | Connection limit | Received | Median delay |
|---|---|---|---|---|
| 2966x1242 | 6 Mbps | 6 | 60 fps | 22 ms |
| 3440x1440 | 6 Mbps | 6 | 59.4 fps | 16 ms |
| 3440x1440 | 9 Mbps | 13.3 | 56.7 fps | 149 ms |
| 3440x1440 | 13 Mbps | 20 | 56.4 fps | 159 ms |
| 3440x1440 | 13 Mbps | 13.3 | 45.1 fps | 413 ms |
| 1920x1080 | 13 Mbps | 20 | 51.6 fps | 219 ms |

Picture size isn't the problem. Bitrates of 9 Mbps and up aren't solved, and the cause isn't known. Task 1 has to solve this before anything is built on the approach.

## Review Focus

- Nobody is watching: LiveKit pauses the placeholder, so frames must not pile up. Expect the engine to pause, then resume with a key frame. (Task 3)
- Someone joins mid-share: they must get a picture within a second, not wait for the next scene change. (Task 3)
- The shared window is resized, minimized or closed: the size viewers see follows, or the share ends cleanly. (Tasks 2 and 5)
- The voice host crashes mid-share: the share continues on Chromium's capture and the reason is logged. (Task 5)
- The connection gets slow: the engine lowers its bitrate instead of building up delay. (Task 3)

## Files

| File | Purpose |
|---|---|
| `fluxer_voice/desktop/src/host/local_share.rs` (new) | Runs a `ScreenSession` without a voice connection |
| `fluxer_voice/desktop/src/napi/local_share.rs` (new) | Exposes it to Node |
| `fluxer_desktop/src/voice-host/LocalScreenShareHost.ts` (new) | Connects the engine to a message port |
| `fluxer_app/pkgs/livekit-client/src/nativeFrames/NativeFrameSwap.ts` (new) | Queue, key frame and recovery rules |
| `fluxer_app/pkgs/livekit-client/src/nativeFrames/nativeFrames.worker.ts` (new) | Worker for calls without encryption |
| `fluxer_app/src/features/voice/engine/livekit/LiveKitNativeScreenShare.ts` (new) | The `NativeScreenShareFactory` for LiveKit rooms |
| `fluxer_app/src/features/voice/utils/ScreenShareAdvice.ts` (new) | Decides when to suggest a lower resolution |

---

### Task 1: Prove the connection carries more than 6 Mbps

**Files:** the `carrier` test folder only. Nothing in the repo except the results.

**Interfaces:**
- Produces: the connection settings Tasks 3 and 4 use: start bitrate, minimum bitrate, and the ratio of connection limit to video bitrate.

- [ ] **Step 1: Find where the frames wait.** Log per second: frames made, swapped and received, `targetBitrate`, `availableOutgoingBitrate`, `totalPacketSendDelay`, and frames the placeholder encoder skipped. Run 3440x1440 at 13 Mbps.
- [ ] **Step 2: Rule out the test itself.** Move the stand-in encoder and the receiver into separate processes, so a busy window can't delay sending.
- [ ] **Step 3: Test one change at a time,** each against the unchanged setup: minimum bitrate equal to the video bitrate; connection limit at 1.5x and 2x the video bitrate; key frames capped in size.
- [ ] **Step 4: Check the result.** Three 20 s runs of 3440x1440 at 60 fps and 13 Mbps. Pass: at least 57 fps received, median delay under 50 ms, p95 under 150 ms in every run.
- [ ] **Step 5: Repeat through a real LiveKit server with encryption on,** at 6 and 13 Mbps. Ask the owner first: this needs either a LiveKit server download for this PC or a test call on their server.
- [ ] **Step 6: Record the results in the spec and commit.**

**Stop and ask the owner if Step 4 or 5 fails.** The choices then are to cap native shares at 6 Mbps or to go back to approach A.

### Task 2: Run the engine without a voice connection

**Files:**
- Create: `fluxer_voice/desktop/src/host/local_share.rs`, `fluxer_voice/desktop/src/napi/local_share.rs`
- Modify: `fluxer_voice/desktop/src/host/mod.rs`, `src/napi/mod.rs` (module lines), `src/video/format.rs:46`, `.github/workflows/fork-release.yaml`
- Test: in `local_share.rs`

**Interfaces:**
- Consumes: `ScreenSession::spawn::<PlatformCapture>`, `ScreenRequest`, `ScreenShared::{video, notices, stats, set_route_open}`
- Produces, for Node:

```ts
class LocalScreenShare {
	constructor(request: LocalShareRequest, onFrame: (frame: LocalShareFrame) => void, onNotice: (notice: LocalShareNotice) => void);
	setTarget(bitrateBps: number): void;
	requestKeyFrame(): void;
	setPaused(paused: boolean): void;
	retarget(target: {fps: number; bitrateBps: number; maxWidth: number; maxHeight: number}): void;
	stats(): LocalShareStats | null;
	stop(): void;
}
interface LocalShareRequest {sourceId: string; fps: number; bitrateBps: number; maxWidth: number; maxHeight: number; cursor: 'always' | 'never' | 'auto'}
interface LocalShareFrame {data: Uint8Array; key: boolean; timestampUs: number; width: number; height: number}
type LocalShareNotice = {kind: 'started'} | {kind: 'failed'; detail: string} | {kind: 'ended'};
interface LocalShareStats {encoder: string; hardware: boolean; fps: number; offeredFps: number; encodeMs: number; width: number; height: number}
```

- [ ] **Step 1: Write the failing tests** with a fake `CaptureBackend` and `EncoderFactory`: `first_frame_is_a_key_frame`, `request_key_frame_makes_the_next_frame_a_key_frame`, `paused_share_delivers_no_frames_and_resumes_with_a_key_frame`, `retarget_changes_size_without_a_new_session`, `closed_source_reports_ended_once`, `software_only_pc_reports_failed`.
- [ ] **Step 2: Run them:** `cargo test --locked -p fluxer-voice-desktop local_share` from `fluxer_voice/desktop`, in GitHub Actions. Expected: FAIL to compile.
- [ ] **Step 3: Implement.** Codec H.264 only, hardware encoders only. `setPaused` uses `set_route_open`. `offeredFps` counts frames Windows delivered before pacing, so a slow game isn't mistaken for a slow PC.
- [ ] **Step 4: Ask Windows for fewer frames on local shares.** Test `local_share_update_interval_is_ninety_percent`: at 60 fps the interval is 15 ms. Upstream's quarter interval stays for everything else. If the desktop still gives under 59 fps, use the highest percentage that reaches 59.
- [ ] **Step 5: Run the tests again.** Expected: PASS. Then `cargo clippy --locked` without warnings.
- [ ] **Step 6: Commit** "Run native screen capture without a voice connection".

### Task 3: Swap frames in the worker

**Files:**
- Create: `fluxer_app/pkgs/livekit-client/src/nativeFrames/NativeFrameSwap.ts`, `nativeFrames.worker.ts`
- Test: `fluxer_desktop/src/fork-tests/NativeFrameSwap.test.ts`
- Modify: `e2ee/worker/e2ee.worker.ts` (`onrtctransform` and one message kind), `e2ee/E2eeManager.ts:625`, `room/PCTransport.ts:50`

**Interfaces:**
- Consumes: `LocalShareFrame` over a `MessagePort`
- Produces:

```ts
class NativeFrameSwap {
	constructor(port: MessagePort, placeholder: WritableStream<VideoFrame>);
	readonly transform: TransformStream<RTCEncodedVideoFrame, RTCEncodedVideoFrame>;
	close(): void;
}
type ToEngine = {kind: 'keyFrame'} | {kind: 'paused'; paused: boolean} | {kind: 'target'; bitrateBps: number};
```

`publishTrack` options gain `nativeFrames?: {port: MessagePort; placeholder: WritableStream<VideoFrame>; width: number; height: number}`.

- [ ] **Step 1: Write the failing tests:**
  - `replaces placeholder data with engine data in order`
  - `drops engine frames until the first key frame`
  - `asks the engine for a key frame when the placeholder makes one`
  - `skips to the next key frame when more than 4 frames wait`
  - `pauses the engine after 500 ms without placeholder frames, and resumes with a key frame`
  - `drops the placeholder frame when no engine frame is ready` (a placeholder picture must never reach viewers)
- [ ] **Step 2: Run them:** `pnpm exec vitest run src/fork-tests/NativeFrameSwap` from `fluxer_desktop`. Expected: FAIL.
- [ ] **Step 3: Implement `NativeFrameSwap`.** It writes one 128x72 frame to `placeholder` for each engine frame, and an extra one while more than one engine frame is waiting.
- [ ] **Step 4: Connect it.** With encryption, pipe `readable` through `transform` before `cryptor.setupTransform`, so swapped frames are what gets encrypted. Without encryption, use `nativeFrames.worker.ts`.
- [ ] **Step 5: Encryption test** in the same test file: `a swapped frame decrypts to the engine's bytes`, using two `FrameCryptor`s with a shared key.
- [ ] **Step 6: Publish correctly.** For `nativeFrames` tracks, announce the engine's `width` and `height` instead of 128x72. Task 1 needed no other start bitrate. Add a test.
- [ ] **Step 7: Follow the connection.** Start at 4 Mbps. Every 200 ms, send the engine 80% of `availableOutgoingBitrate`, never above the user's bitrate.
- [ ] **Step 8: Run the tests, and `pnpm typecheck` in `fluxer_app`.** Expected: PASS. Commit "Send native frames over a LiveKit track".

### Task 4: Connect the engine to the app window

**Files:**
- Create: `fluxer_desktop/src/voice-host/LocalScreenShareHost.ts`, `LocalScreenShareHost.test.ts`
- Modify: `voice-host/FluxerVoiceHostParent.ts`, `FluxerVoiceHostProtocol.ts`, `main/FluxerVoiceHostIpc.ts`, `preload/FluxerVoicePreload.ts`, `fluxer_common/js/fluxer-desktop-ipc/src/FluxerVoiceContract.ts`

**Interfaces:**
- Consumes: `LocalScreenShare` (Task 2), `ToEngine` (Task 3)
- Produces: `requestLocalScreenSharePort(request: LocalShareRequest): Promise<{ok: true; port: MessagePort} | {ok: false; reason: string}>` on the desktop voice API. The port carries `LocalShareFrame`, `LocalShareNotice` and `LocalShareStats` (once a second) to the app, and `ToEngine`, `retarget` and `stop` to the engine.

- [ ] **Step 1: Write the failing tests:** `forwards frames to the port`, `closing the port stops capture`, `a second share stops the first`, `an engine that fails to load reports the reason`, `rejects a source id that isn't screen: or window:`.
- [ ] **Step 2: Run them:** `pnpm test LocalScreenShareHost` from `fluxer_desktop`. Expected: FAIL.
- [ ] **Step 3: Implement.** Frames go from the voice host to the worker without passing through the main process or the page's main thread.
- [ ] **Step 4: Run the tests and `pnpm typecheck`.** Expected: PASS. Commit "Give the app window a port for native screen shares".

### Task 5: Use it for LiveKit shares

**Files:**
- Create: `LiveKitNativeScreenShare.ts`
- Test: `fluxer_desktop/src/fork-tests/LiveKitNativeScreenShare.test.ts`
- Modify: `FluxerVoiceRoomRegistry.ts:327`, `ScreenShareStartFlow.ts` (`rendererIngressTakesOver`, share audio), `voice_screen_share_manager/shared.ts` (skip size checks and codec changes for native tracks), `VoiceSettings.ts` (beside `screenShareCursor`), `UserVideoTab.tsx`

**Interfaces:**
- Consumes: `requestLocalScreenSharePort` (Task 4), `nativeFrames` (Task 3)
- Produces: `liveKitNativeScreenShare(): NativeScreenShareFactory | null`, which is null unless this is Windows, the setting is on, a hardware H.264 encoder exists and the room is a LiveKit room. Setting `nativeScreenCapture: boolean`, default `true`.

- [ ] **Step 1: Write the failing tests:** `is used only on Windows LiveKit calls with the setting on`, `starts, switches source and stops`, `falls back to Chromium when capture fails to start`, `falls back to Chromium when the voice host dies mid-share`, `ends the share when the shared window closes`, `updates the announced size when the window is resized`, `never changes codec`.
- [ ] **Step 2: Run them:** `pnpm exec vitest run src/fork-tests/LiveKitNativeScreenShare` from `fluxer_desktop`. Expected: FAIL.
- [ ] **Step 3: Implement the factory and the fallback.** Log why each fallback happened.
- [ ] **Step 4: Keep share audio on its current path.** `NativeShareAudioSlot` sends audio to Fluxer's own voice engine, which has no part in LiveKit calls. Reuse the capture behind `armNativeAudioForNextCapture` and `armNativeSystemAudioForNextCapture`, and publish its track as the screen share audio. Test: `a share with audio publishes one video and one audio track`.
- [ ] **Step 5: Show the real numbers.** Stream stats show the engine's size, fps and encoder, not the placeholder's.
- [ ] **Step 6: Add the setting** under Video. Label: "Low-overhead screen capture". Description: "Captures and encodes with your graphics card. Turn this off if a share looks wrong."
- [ ] **Step 7: Run the tests, and `pnpm typecheck` in `fluxer_app`.** Expected: PASS. Commit "Use native capture on LiveKit calls".

### Task 6: Suggest a lower resolution

**Files:**
- Create: `ScreenShareAdvice.ts`
- Test: `fluxer_desktop/src/fork-tests/ScreenShareAdvice.test.ts`
- Modify: `voice_screen_share_manager/shared.ts:1028`, where the limit is already checked

**Interfaces:**
- Consumes: `LocalShareStats`, `ScreenShareLimitClass`, `resolveScreenShareQualityPick`
- Produces: `class ScreenShareAdvice { sample(input: AdviceSample): ScreenshareResolution | null; dismiss(): void }`

- [ ] **Step 1: Write the failing tests:**
  - `suggests 1080p after 5 s of 1440p60 delivering under 57 fps while Windows offers 60`
  - `stays quiet when the game itself runs at 45 fps`
  - `stays quiet when the connection is the limit`
  - `stays quiet at 720p`, since there is nothing useful below it
  - `stays quiet for the rest of the share after Not now`
  - `works on Chromium shares too`, using source fps against encoded fps
- [ ] **Step 2: Run them:** `pnpm exec vitest run src/fork-tests/ScreenShareAdvice` from `fluxer_desktop`. Expected: FAIL. **Step 3: Implement.** "Can't keep up" means under 95% of the offered fps, up to the limit. **Step 4: Run them again.** Expected: PASS.
- [ ] **Step 5: Show the message** with the exact text from Global Constraints. The button goes through `resolveScreenShareQualityPick`, so server limits still apply. Commit "Suggest a lower resolution when the PC can't keep up".

### Task 7: Measure it and hand it over

- [ ] **Step 1: Build** by pushing `native-capture`, after adding it to the branches in `fork-release.yaml`. Only `main` publishes.
- [ ] **Step 2: Real call.** Two clients on the owner's server, 10 minutes, encryption on: sharing a screen and a window, with audio, switching source, a viewer joining late, a viewer leaving, stopping. Then with `nativeScreenCapture` off.
- [ ] **Step 3: Cost.** `fluxer-spike/tune-game.sh` with the game uncapped and the GPU at least 90% busy, five runs each with no share, Chromium and native, at 1440p60 and at Source (3440x1440) 60, which skips the resize. Pass: 5% or less median loss for native.
- [ ] **Step 4: Slow connection.** Limit upload to 3 Mbps for the test client only. Pass: delay settles under 500 ms and the picture recovers.
- [ ] **Step 5: AMD built-in graphics,** then a real modest PC. The owner has to provide the modest PC. The work isn't done until this passes.
- [ ] **Step 6: Record the results in the spec, ask the owner, then merge to `main`.**
