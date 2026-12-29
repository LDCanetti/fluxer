# Native capture prototype plan

**Goal:** Measure whether Fluxer's native Windows capture meets the overhead targets, and choose approach A or B.

**Spec:** docs/superpowers/specs/2026-12-29-native-capture-livekit-design.md

This is a throwaway spike, approved by the owner on 2026-12-29. It has no automated tests and isn't kept in the final app. A separate plan covers the real work once A or B is chosen.

## Constraints

- Windows Graphics Capture only. No game hooks.
- Built by GitHub Actions in the fork. Nothing is installed on the owner's PC except downloaded build output and Electron 44.10.0, both in a separate folder.
- Tests that need a game wait for the owner's OK.

## Tasks

- [ ] **1. Measuring tool.** `fluxer_voice/desktop/src/bin/spike_capture.rs`
  `spike_capture <source> <fps> <width> <height> <seconds> <capture|encode>` prints frames per second, frame gaps, drops and the process's own CPU time. `encode` adds the engine's GPU H.264 encoder at 6 Mbps.
- [ ] **2. Bridge for approach A.** `fluxer_voice/desktop/src/napi/spike.rs`
  `new SpikeCapture(source, fps, width, height, callback)`, `release(id)`, `stop()`. Each callback gets one frame's shared texture handle. At most 3 frames are out at once; newer frames are dropped and counted until one is released.
- [ ] **3. Build.** `.github/workflows/spike-native-capture.yaml` builds both for Windows x64 when this branch is pushed.
- [ ] **4. Check on the desktop.** Run `capture` and `encode` with no game. Pass: frames arrive, sizes are right, the encoder is the GPU's.
- [ ] **5. Electron test app.** Import each texture, wrap it in a `VideoFrame`, feed a `MediaStreamTrackGenerator` and send it through a local WebRTC connection with H.264 at 6 Mbps. Record encoded fps, encoder name, and CPU and GPU by process.
- [ ] **6. Measure with the game.** 1440p60 with Valheim capped at 60, then 120: today's Chromium capture, native capture only, A, and native capture with encoding (B's core cost). Same share settings and scene for all.
- [ ] **7. Decide** using the rules in the spec and write up the numbers.
