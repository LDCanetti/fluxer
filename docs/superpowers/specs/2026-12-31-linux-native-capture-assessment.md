# Bringing native capture to Linux: assessment (2026-12-31)

Based on reading code and web pages. Nothing was built, run or measured on Linux.
"Fact" = read in our code or in the linked source. "Report" = a bug report by others. "Guess" = my reasoning.

Path shortcuts: `E/` = fluxer_voice/desktop/src, `V/` = fluxer_app/src/features/voice, `D/` = fluxer_desktop/src/main.

## Conclusion

The hard part already exists. Upstream's engine captures on Linux through the desktop's sharing dialog (the "portal") and
PipeWire, and encodes on NVIDIA, AMD and Intel cards. Fluxer uses it for calls on its own new voice server.
What is missing is mostly the link to LiveKit calls: source ids, the dialog's timing, and avoiding a second dialog.
Release and auto-update for Linux is a separate piece of work. On an NVIDIA card the gain is probably larger than on Windows (guess).

## 1. What the engine has on Linux (facts)

| Topic | State |
|---|---|
| Capture | Portal + PipeWire, about 6,500 lines in `E/capture/linux/`; also gamescope. No direct X11 capture: plain `screen:`/`window:` ids are refused (`E/capture/linux/gamescope.rs:89`, `E/host/screen/linux.rs:367-375`) |
| Source ids | `portal:monitor:0`, `portal:window:0`, `portal:any:0`, `pipewire:gamescope:0` (`E/capture/source_id.rs:79-89`) |
| Hardware encoders | x64: NVENC, VAAPI, QSV, each with H.264, H.265 and AV1; arm64: VAAPI only (`E/video/hw_probe.rs:157-165`). No Vulkan encoder |
| Software encoders | x264, libvpx, SVT-AV1 |
| Frames staying on the card | Yes (DMA-BUF) for NVENC and VAAPI, not QSV (`E/video/encode/gpu.rs:76-85`; NVIDIA import in `E/video/encode/cuda.rs`) |
| If that fails | Falls back to memory copies and remembers it (`E/capture/linux/start_retry.rs`) |
| HDR | Always memory copies plus conversion on the CPU (`E/capture/linux/pipewire/runtime.rs:439-447`) |
| Cursor | Hidden or drawn in by the desktop (`E/capture/linux/policy.rs:153-168`) |
| Choosing screen/window | Only a hint (monitor, window, any); the user picks in the system dialog |
| Share audio | Separate module `linux-audio-capture`, independent of the video (`V/utils/ScreenShareStartFlow.ts:134-195, 1030-1052`). Should work unchanged |

**Used today:** only in calls on Fluxer's own voice server (`V/utils/NativeDisplayIngress.ts:30-60`). LiveKit calls use Chromium.
**Shipped:** yes, in every channel except stable (`tools/ci/src/desktop.rs:105-107`). Our fork builds canary, so it would be included.

## 2. Our parts on Linux

| Part | Verdict | Why |
|---|---|---|
| A. Engine share, host process, frame swap | Small changes | The process and swap code is not tied to Windows. Needs: portal ids, the permission token, error kinds, own preview. The swap must still be verified on Linux Electron |
| B. App choosing native capture | Small to medium changes | The dialog breaks our timing and fallback rules (see below) |
| B. Lower-resolution advice | Small change | The Linux engine does not report offered frames (`frames_offered`, default in `E/host/screen/mod.rs:377-383`), so the advice stays silent |
| C. AV1 and mid-call changes | Small change | The engine can do it, but we ask Chromium whether AV1 is in hardware, and it says no for NVIDIA on Linux (`V/engine/livekit/LiveKitNativeCapture.ts:123`; `CodecCapabilityDetector.ts:230`). Ask the engine instead |
| D. Skipping captures when the card is behind | Leave out for now | Windows-only wiring. On Linux the desktop delivers frames and the engine keeps only the newest. Measure first |
| E. Exclusive-fullscreen fallback | Makes no sense | The desktop itself supplies the picture; there is no desktop duplication to switch to |
| F. Recovery after a card reset | Leave out for now | `E/capture/recovery.rs` is Windows only. On Linux a reset often ends the desktop session anyway (guess). Reopening a failed encoder already exists |
| G. Window closes / hidden | Works as is, if the desktop cooperates | A closed session already ends the share (`E/capture/linux/pipewire/runtime.rs:139-142, 350-355`). With no new frames the last picture is repeated (`E/host/screen/mod.rs:1234-1254`) |
| H. Fewer bitrate changes | Works as is | Plain TypeScript (`fluxer_app/pkgs/livekit-client/src/nativeFrames/NativeFrames.ts:181-210`) |
| I. Fork build and auto-update | New work | See section 3, packaging |

### Where Linux is shut out now
- `V/engine/livekit/LiveKitNativeCapture.ts:38`: `platform === 'win32'`; also hides the setting (`UserVideoTab.tsx:551`).
- `LiveKitNativeCapture.ts:119` and `LiveKitNativeScreenShare.ts:58, 62`: not Windows, or no source id (Wayland gives none).
- `LiveKitNativeScreenShare.ts:33` and `fluxer_common/js/fluxer-desktop-ipc/src/LocalScreenShareContract.ts:78`: only `screen:`/`window:` ids pass.
- `E/napi/local_share.rs:187-195` and `D/LocalScreenShareLauncher.ts:59-63`: `screen:` ids need a screen position, Windows only.
- `ForkUpdates.ts:22, 48-52`, `fork-release.yaml`, `fork-engine-tests.yaml`: Windows only.

Note: the setting is **on** by default (`V/state/VoiceSettings.ts:591`). Lifting the platform check alone would switch it on for every Linux user.

### Traps if we only lifted the checks (facts from the code)
1. We give up after 8 s (`LiveKitNativeScreenShare.ts:28`); the dialog may stay open for 5 min. Upstream's own client waits 5 min (`fluxer_voice/client/src/media/NativeScreenShare.ts:13, 798`).
2. Giving up, or the user pressing Cancel, falls back to Chromium, which opens a **second dialog** (`LiveKitNativeScreenShare.ts:165-171`). The error kind is lost on the way (`E/host/local_share.rs:222-230`).
3. The share goes on air before the first picture (`LiveKitNativeScreenShare.ts:182`), so viewers would see an empty share while the dialog is open.
4. Raising resolution or frame rate above the starting values reopens the capture (`E/host/local_share.rs:75-81, 400-419`): another dialog, because we pass no token and drop the one we get (`:106, :220-241`).
5. A share that fails midway cannot be handed to Chromium on Wayland (`V/utils/ScreenShareStartFlow.ts:1218-1227`); it ends.
6. Own preview is empty when frames stay on the card in the usual tiled layout (`E/preview/linux.rs:92-94`).

## 3. What a Linux user meets

**Wayland dialog (facts).** The app cannot choose or learn the source; the system dialog always decides.
A token can skip the next dialog. It is [valid once, and each use returns a new one](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.ScreenCast.html);
the engine needs portal version 4 for it (`E/capture/linux/policy.rs:12`).

**X11.** Same portal, if the desktop offers one there; otherwise keep Chromium. A native X11 capture is not worth writing (guess).

**Desktops**
- KDE: [window capture freezing on resize](https://bugs.kde.org/show_bug.cgi?id=480336) (report). GNOME: windows on another workspace may stop sending frames (report); we would show the last picture.
- wlroots (Sway etc.): [the source is picked by a separate chooser program, and window capture works only through that chooser](https://manpages.debian.org/unstable/xdg-desktop-portal-wlr/xdg-desktop-portal-wlr.5) (documented for 0.9.0). Tokens since 0.7.0. Hyprland's portal was reported without token support.

**NVIDIA.** The engine's direct path needs the driver's EGL and CUDA libraries, loaded when used. I found no explicit-sync handling in the capture code, so torn or old frames are possible (guess). This is the main thing to test.

**HDR.** KWin [converted frames to sRGB for capture](https://bugs.kde.org/show_bug.cgi?id=496185) (2024 report), so an HDR desktop may still arrive as SDR and stay on the fast path. Reports of dim or washed-out pictures exist. GNOME: not found. If real HDR frames arrive, we take the slow path.

**Packaging and updates**

| Format | Auto-update | For the fork |
|---|---|---|
| AppImage | The app can update itself (`ShellSelfUpdate.ts:226-331`) | Best choice. It expects `<base>/latest` and `<base>/<version>/appimage`; GitHub release files have flat names, so the addresses need a small change |
| deb / rpm | Left to the system (`ShellUpdateCapability.ts:76-81`) | Needs our own package repository. Manual download at most |
| Flatpak | Left to Flatpak (`:61-66`) | Needs our own Flatpak repository. Drop |
| tar.gz / pacman | Not self-updating as far as I read | Drop |

The build must run on Ubuntu 22.04 for older systems. It also needs upstream's patched Electron, downloaded from the building
repository's own releases; our fork has no such release, upstream has. Fetch it from upstream, or use stock Electron (`FLUXER_ALLOW_STOCK_ELECTRON=1`).

## 4. Expected gain

**Known**
- Windows, RTX 5080, 60 fps game at 1440p: Chromium 32-39 fps using about 65% of one core; ours 60 fps using 4-7%.
- Chromium on Wayland copies every frame from the card to normal memory ([`glReadPixels`](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/desktop_capture/linux/wayland/egl_dmabuf.cc)).
- Chromium's docs say [NVIDIA's VA-API drivers do not support Chromium](https://chromium.googlesource.com/chromium/src.git/+/refs/heads/main/docs/gpu/vaapi.md), and our app treats NVENC as unavailable to WebRTC on Linux. So NVIDIA shares are encoded on the CPU.

**Guessed**
- NVIDIA: gain larger than on Windows, because we replace both the copy and CPU encoding.
- AMD/Intel: smaller, since Chromium can encode in hardware there; we mainly save the copy.
- No figure can be promised before step 1 below.
- The gain may shrink: a [Vulkan encoder is being added to Chromium](https://www.khronos.org/blog/vulkan-video-acceleration-comes-to-browsers) (November 2026), designed to avoid the copy. No release date found.

## 5. Testing

**On the dual-boot RTX 5080 PC**
- KDE Plasma and GNOME, both on Wayland; one X11 session if available. Second account on another device as viewer.
- Same game, resolution and bitrate as the Windows measurement: fps, CPU, game fps, first Chromium, then ours.
- Actions: cancel the dialog; leave it open over a minute; change resolution, fps and codec mid-call; resize, minimise, move to another workspace, close the window; HDR on and off; Proton game fullscreen and windowed.
- Check the engine log: "via DmaBuf" (frames stay on the card) and encoder `h264_nvenc` or `av1_nvenc`.
- Not covered: AMD, Intel, laptops with two cards, wlroots unless installed separately.
- After a Linux session, check the Windows clock before comparing log times.

**GitHub's Linux runners:** compiling, unit tests, software encoding, packaging, checking that the app starts. Upstream has a workflow that builds and tests the engine on Ubuntu 22.04
(`build-desktop-native-check.yaml:52-58`). No graphics card, so no NVENC, no real capture, no performance. A simulated desktop with a fake portal may be possible (guess), but costs more than it gives at first.

## 6. Proposed order

1. **Measure.** Upstream canary on Linux: Chromium's numbers in a LiveKit call, and the engine's encoder probe (`E/bin/probe_encoders.rs`). No product code. *Stop here if Chromium is good enough.*
2. **Linux build in the fork's CI.** Engine tests plus a downloadable AppImage without auto-update.
3. **Smallest working share, off by default on Linux.** Portal ids, H.264, wait for the dialog, Cancel means cancel, never a second dialog, on air only with a picture, Chromium when there is no portal.
4. **No repeated dialogs.** Keep the token in memory and use it for quality changes and engine restarts.
5. **Comfort.** Own preview, offered-frame count for the advice.
6. **AV1**, decided by the engine's own probe.
7. **Auto-update for the AppImage.** Then consider switching it on by default.
8. **Only if measurements ask for it:** D, F, faster HDR.

Steps 3 and 4 belong together for real use: with step 3 alone, raising quality reopens the dialog.

**Can be dropped:** E, X11 capture, matching closed windows ourselves, deb/rpm/Flatpak updates, D and F at first.

**Main risks**
- NVIDIA frames arriving torn, or silently using the slow copy path.
- Desktops behave differently and change with updates; one test PC cannot cover them.
- No automatic test can prove capture works; every upstream merge needs a manual check on Linux.
- More fork-only code in files upstream also changes, so more merge conflicts.
- Chromium may close the gap itself.

## 7. Decisions

Made by the owner on 2026-12-31:
1. For everyone who downloads this fork.
2. Test PC: Arch-based (CachyOS), KDE Plasma, NVIDIA RTX 5080.
3. AppImage only.

Working assumptions until the owner says otherwise:
4. Off by default on Linux until the tests in section 5 pass.
5. The sharing permission is kept in memory only, not after a restart.
6. Upstream's patched Electron.
7. KDE and GNOME on Wayland are supported first. AMD and Intel stay marked as untested until someone has tried them.
8. Offering the work to upstream: open.
