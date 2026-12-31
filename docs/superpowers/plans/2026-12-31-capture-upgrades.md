# Capture Upgrades Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Skip captures while the graphics card is behind, and keep full-screen shares moving in exclusive fullscreen games.

**Architecture:** Two pure, testable decision modules (`gpu_backlog`, `source_switch`) sit beside `capture/stall.rs`. The Windows capture thread asks them what to do and stays the only thread that touches its D3D11 device. Duplicated frames enter through the existing `emit_nv12_from_texture`.

**Tech Stack:** Rust, `windows` 0.62.2, D3D11, DXGI.

**Spec:** `docs/superpowers/specs/2026-12-31-capture-upgrades-design.md`

AV1/H.265 has its own plan, written after its comparison and prototype.

## Global Constraints

- Paths are relative to `fluxer_voice/desktop/src/` unless they start with another top-level folder.
- Never inject into, hook or attach to another process.
- Duplication is for monitor targets only. A window share must never show anything outside its window.
- Only publicly documented Windows interfaces. No code, names or constants taken from another product.
- Keep edits to existing upstream files small: this fork merges upstream every week. New logic goes in new files.
- All D3D11 work stays on the existing capture thread and its device.
- The repo is public: no user names, home addresses, IPs or emails in code, comments, docs or commits.
- This PC can't compile the crate. CI does: `.github/workflows/fork-engine-tests.yaml` (fmt, test, clippy with `-D warnings`). Agents don't push; the controller does.
- Commit messages end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

## Review Focus

- The screen stops changing right after a skipped capture: viewers must still get that last picture.
- A completion marker never finishes, or the device is lost: the share must not stop for good.
- The game leaves exclusive fullscreen, or the player alt-tabs, mid-switch: exactly one source delivers, timestamps never go backwards.
- Duplication can't be opened (access denied, unsupported, rotated): the share behaves as it does today and retries at a bounded rate.
- The display changes size or HDR state during duplication.

---

### Task 1: Notice label

**Files:**
- Modify: `fluxer_app/src/features/voice/components/ScreenShareAdviceNagbar.tsx`

- [ ] **Step 1:** Run in `fluxer_app`: `node scripts/add-data-flx-attributes.mjs --check`. Expected: `filesChanged=1`, naming this file.
- [ ] **Step 2:** Run `node scripts/add-data-flx-attributes.mjs`, and keep only the change to this file.
- [ ] **Step 3:** Run the check again. Expected: `filesChanged=0`, exit code 0.
- [ ] **Step 4:** Commit: `Label the lower-resolution notice for theming`

### Task 2: Skip captures while capture work is unfinished

**Files:**
- Create: `capture/gpu_backlog.rs` (pure logic and tests), registered in `capture/mod.rs`
- Modify: `capture/win/wgc.rs`, `capture/win/wgc/frame.rs`, `capture/win/wgc/gpu.rs`, and `capture/win/nv12_gpu.rs` only if the marker can't be placed in `WgcGpu::convert`

**Interfaces:**
- Produces:

```rust
pub trait CompletionMarker {
    /// None when the device can't say, which counts as finished.
    fn finished(&self) -> Option<bool>;
}
pub struct GpuBacklog<M> { /* oldest first */ }
impl<M: CompletionMarker> GpuBacklog<M> {
    pub const LIMIT: usize = 2;
    pub const GIVE_UP_AFTER_US: u64 = 500_000;
    pub fn new() -> Self;
    pub fn admits(&mut self, now_us: u64) -> bool;
    pub fn submitted(&mut self, marker: M, now_us: u64);
    pub fn clear(&mut self);
}
```

- `WgcDropReason::GpuBacklog` with its counter and snapshot field, beside the existing ones.

- [ ] **Step 1: Write the failing tests** in `capture/gpu_backlog.rs`, with a fake marker over `Rc<Cell<Option<bool>>>`:
  - `admits_until_two_are_unfinished`: empty admits; one unfinished admits; two unfinished does not.
  - `admits_again_when_the_oldest_finishes`: two unfinished, the oldest finishes, admits.
  - `an_unanswerable_marker_counts_as_finished`: two markers returning `None` admit.
  - `gives_up_on_stuck_work`: two unfinished submitted at 0; at 499_999 refused; at 500_000 admits and the backlog is empty.
  - `clear_forgets_everything`: two unfinished, `clear()`, admits.
- [ ] **Step 2:** Implement `GpuBacklog`.
- [ ] **Step 3:** Implement `CompletionMarker` for a `D3D11_QUERY_EVENT` query, polled with `D3D11_ASYNC_GETDATA_DONOTFLUSH`. End the query after the conversion's last command and before its flush. Failing to create a query means no marker, never a failed capture.
- [ ] **Step 4:** Ask `admits` before the pacing slot is claimed (`wgc/frame.rs:321`), so a skip uses up no pacing slot and submits no graphics work. Count it as `GpuBacklog`.
- [ ] **Step 5:** After a skip, the newest skipped picture must still go out once the work finishes, even if the screen never changes again. Look at how a paced-out last frame is handled today and use the same way if it covers this; otherwise keep the newest skipped frame and retry it from the pump, waking within 20 ms while one is kept. A newer frame replaces the kept one. Put the keep/replace/retry decision where a test can reach it, and test: kept frame retried when admitted, replaced by a newer one, dropped on `clear`.
- [ ] **Step 6:** Call `clear` when the device is rebuilt (`wgc/gpu.rs:458`).
- [ ] **Step 7:** Commit: `Skip a capture while the graphics card is still behind`

### Task 3: Decide which source delivers

**Files:**
- Create: `capture/source_switch.rs` (pure), registered in `capture/mod.rs`

**Interfaces:**
- Consumes: nothing from Task 2.
- Produces:

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SwitchAction { None, OpenDuplication, CloseDuplication }
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SwitchInput {
    pub now_us: u64,
    pub monitor_target: bool,
    pub fullscreen_exclusive: bool,
    /// Windows Graphics Capture is stalled by the exclusive app.
    pub stalled: bool,
    /// It delivered since the last call.
    pub primary_arrived: bool,
}
impl SourceSwitch {
    pub const RETRY_AFTER_US: u64 = 2_000_000;
    pub fn new() -> Self;
    pub fn step(&mut self, input: SwitchInput) -> SwitchAction;
    pub fn opened(&mut self);
    /// Opening failed, or an open duplication was lost.
    pub fn failed(&mut self, now_us: u64);
    pub fn duplicating(&self) -> bool;
}
/// Keeps timestamps strictly increasing across sources.
pub struct MonotonicStamp { /* last_us */ }
impl MonotonicStamp { pub fn next(&mut self, timestamp_us: i64) -> i64; }
```

- [ ] **Step 1: Write the failing tests:**
  - `a_window_share_never_duplicates`: every other condition true, `monitor_target: false`, always `None`.
  - `opens_when_an_exclusive_app_stalls_capture`, and stays `None` when stalled without `fullscreen_exclusive`.
  - `asks_once_until_told`: a second `step` before `opened`/`failed` returns `None`.
  - `closes_when_the_app_leaves_exclusive_mode` and `closes_when_the_primary_delivers`.
  - `retries_after_two_seconds`: failed at 0; `None` at 1_999_999; `OpenDuplication` at 2_000_000.
  - `stamps_never_go_back`: 10, 10, 5, 20 gives 10, 11, 12, 20.
- [ ] **Step 2:** Implement.
- [ ] **Step 3:** Commit: `Decide when a screen share needs its second source`

### Task 4: Capture a display by duplication

**Files:**
- Create: `capture/win/duplication.rs`
- Modify: `capture/win/mod.rs` (module line), `fluxer_voice/desktop/Cargo.toml` (feature `Win32_System_Performance`; `Cargo.lock` must not change)

**Interfaces:**
- Produces:

```rust
pub(super) enum DuplicationPoll { Frame { texture: ID3D11Texture2D, timestamp_us: i64 }, Idle, Lost }
pub(super) struct DisplayDuplication { /* ... */ }
impl DisplayDuplication {
    pub(super) fn open(device: &ID3D11Device, monitor: HMONITOR, format: WgcCaptureFormat) -> Result<Self, String>;
    pub(super) fn poll(&mut self, timeout_ms: u32) -> Result<DuplicationPoll, String>;
}
fn qpc_to_us(ticks: i64, frequency: i64) -> i64;
```

- [ ] **Step 1: Write the failing tests:** `qpc_to_us(10_000_000, 10_000_000) == 1_000_000`; `qpc_to_us(i64::MAX / 2, 10_000_000)` doesn't overflow; an unrotated display is accepted and 90, 180 and 270 degrees are refused.
- [ ] **Step 2:** Implement `open`: the output on the device's own adapter whose monitor matches, `DuplicateOutput1` asking only for the capture's format (BGRA8 or RGBA16F), falling back to `DuplicateOutput` for BGRA8 only. Any mismatch in format or rotation is an `Err`.
- [ ] **Step 3:** Implement `poll`: a timeout is `Idle`; a pointer-only update (`LastPresentTime == 0`) is `Idle`; access lost is `Lost`. Copy the picture into a texture this type owns, then release the frame before returning. Never hold a duplicated frame between polls.
- [ ] **Step 4:** Commit: `Read a display through desktop duplication`

### Task 5: Switch sources in the capture thread

**Files:**
- Modify: `capture/win/wgc.rs`, `capture/win/wgc/frame.rs`, `host/screen/win.rs`

**Interfaces:**
- Consumes: Task 2 `GpuBacklog::admits`; Task 3 `SourceSwitch`, `SwitchInput`, `SwitchAction`, `MonotonicStamp`; Task 4 `DisplayDuplication`, `DuplicationPoll`.

- [ ] **Step 1:** Step the switch from `pump_until_stopped`, using the existing stall detector and probe. While duplicating, poll with a wait of at most 8 ms in place of the 250 ms park, and probe exclusive mode every 250 ms.
- [ ] **Step 2:** Send each duplicated picture through the backlog check, the pacing slot and `emit_nv12_from_texture`, in that order, as a normal frame. Don't touch `frame_arrival_sequence` and don't call `request_frame_pool_resize`.
- [ ] **Step 3:** Count duplicated pictures in a separate counter and add it to `frames_offered` in `host/screen/win.rs:212`, so the resolution advice keeps working. Put the sum where a test can reach it and test it.
- [ ] **Step 4:** On `Lost`, an error, a device rebuild or a stop, drop the duplication and call `failed` or finish. Windows Graphics Capture stays open throughout.
- [ ] **Step 5:** Pass both sources' timestamps through one `MonotonicStamp`.
- [ ] **Step 6:** Log each switch once, with its reason.
- [ ] **Step 7:** Commit: `Keep a screen share moving in exclusive fullscreen`

### Task 6: Prove it on a real PC

Run by the controller, with the owner's OK for anything that takes over the screen.

- [ ] **Step 1:** CI builds and tests the engine. Expected: fmt, tests and clippy pass.
- [ ] **Step 2:** A normal share at 60 fps: `GpuBacklog` skips are near zero and fps is unchanged.
- [ ] **Step 3:** Overload the graphics card with our own test load: skips are counted, the newest picture arrives, and the share recovers.
- [ ] **Step 4:** Our own small exclusive-fullscreen test window: frames keep arriving, and Windows Graphics Capture takes over again when it closes.
- [ ] **Step 5:** Game cost with `cost/run.sh`, against 4.5%.
