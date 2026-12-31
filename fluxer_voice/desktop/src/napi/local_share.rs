// SPDX-License-Identifier: AGPL-3.0-or-later

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use napi::bindgen_prelude::{Function, Result, Status, Uint8Array, Unknown};
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;

use crate::host::local_share::{
    LocalShare, LocalShareCodec, LocalShareFrame, LocalShareNotice, LocalShareRequest,
    LocalShareSink, LocalShareSnapshot, LocalShareTarget,
};
use crate::host::protocol::ScreenCursor;
use crate::host::screen::{HardwareFirst, PlatformCapture};

/// Half a second at 60 fps. A reader further behind than this gets a gap and a key frame instead of old video.
const FRAMES_QUEUED_MAX: usize = 30;

#[napi(object)]
pub struct LocalScreenSharePoint {
    pub x: i32,
    pub y: i32,
}

#[napi(object)]
pub struct LocalScreenShareRequest {
    /// "h264" or "av1". H.264 when missing.
    pub codec: Option<String>,
    /// A physical point on the screen to capture. It decides which screen, whatever `source_id` says.
    pub screen_point: Option<LocalScreenSharePoint>,
    pub source_id: String,
    pub fps: u32,
    pub bitrate_bps: u32,
    pub max_width: u32,
    pub max_height: u32,
    pub cursor: ScreenCursor,
}

#[napi(object)]
pub struct LocalScreenShareTarget {
    /// "h264" or "av1". H.264 when missing, also when the share was AV1 until now.
    pub codec: Option<String>,
    pub fps: u32,
    pub bitrate_bps: u32,
    pub max_width: u32,
    pub max_height: u32,
}

#[napi(object, object_from_js = false)]
pub struct LocalScreenShareFrame {
    pub codec: String,
    pub data: Uint8Array,
    pub key: bool,
    pub timestamp_us: f64,
    pub width: u32,
    pub height: u32,
}

#[napi(object, object_from_js = false)]
pub struct LocalScreenShareNotice {
    pub kind: String,
    pub detail: Option<String>,
}

/// `rgba` is missing when there is no picture to show.
#[napi(object, object_from_js = false)]
pub struct LocalScreenShareSnapshot {
    pub id: u32,
    pub width: u32,
    pub height: u32,
    pub rgba: Option<Uint8Array>,
}

#[napi(object, object_from_js = false)]
pub struct LocalScreenShareStats {
    pub encoder: String,
    pub hardware: bool,
    pub fps: f64,
    pub offered_fps: f64,
    pub encode_ms: f64,
    pub width: u32,
    pub height: u32,
}

type FrameCallback = ThreadsafeFunction<
    LocalShareFrame,
    Unknown<'static>,
    LocalScreenShareFrame,
    Status,
    false,
    true,
    0,
>;
type NoticeCallback = ThreadsafeFunction<
    LocalShareNotice,
    Unknown<'static>,
    LocalScreenShareNotice,
    Status,
    false,
    true,
    0,
>;
type SnapshotCallback = ThreadsafeFunction<
    LocalShareSnapshot,
    Unknown<'static>,
    LocalScreenShareSnapshot,
    Status,
    false,
    true,
    0,
>;

struct JsSink {
    on_frame: FrameCallback,
    on_notice: NoticeCallback,
    on_snapshot: SnapshotCallback,
    queued: Arc<AtomicUsize>,
}

impl LocalShareSink for JsSink {
    fn frame(&self, frame: LocalShareFrame) -> bool {
        if self.queued.load(Ordering::Acquire) >= FRAMES_QUEUED_MAX {
            return false;
        }
        self.queued.fetch_add(1, Ordering::AcqRel);
        let taken = self
            .on_frame
            .call(frame, ThreadsafeFunctionCallMode::NonBlocking)
            == Status::Ok;
        if !taken {
            self.queued.fetch_sub(1, Ordering::AcqRel);
        }
        taken
    }

    fn notice(&self, notice: LocalShareNotice) {
        self.on_notice
            .call(notice, ThreadsafeFunctionCallMode::NonBlocking);
    }

    fn snapshot(&self, snapshot: LocalShareSnapshot) {
        self.on_snapshot
            .call(snapshot, ThreadsafeFunctionCallMode::NonBlocking);
    }
}

fn frame_to_js(frame: LocalShareFrame) -> LocalScreenShareFrame {
    LocalScreenShareFrame {
        codec: frame.codec.name().to_owned(),
        data: Uint8Array::from(frame.data),
        key: frame.keyframe,
        timestamp_us: frame.timestamp_us as f64,
        width: frame.width,
        height: frame.height,
    }
}

fn notice_to_js(notice: LocalShareNotice) -> LocalScreenShareNotice {
    let (kind, detail) = match notice {
        LocalShareNotice::Started => ("started", None),
        LocalShareNotice::Failed { detail } => ("failed", Some(detail)),
        LocalShareNotice::Ended => ("ended", None),
    };
    LocalScreenShareNotice {
        kind: kind.to_owned(),
        detail,
    }
}

fn snapshot_to_js(snapshot: LocalShareSnapshot) -> LocalScreenShareSnapshot {
    let (width, height, rgba) = snapshot.picture.map_or((0, 0, None), |picture| {
        (
            picture.width,
            picture.height,
            Some(Uint8Array::from(picture.rgba)),
        )
    });
    LocalScreenShareSnapshot {
        id: snapshot.request_id,
        width,
        height,
        rgba,
    }
}

#[cfg(windows)]
fn screen_source_at(x: i32, y: i32) -> Option<String> {
    crate::capture::win::screen_source_at(x, y)
}

#[cfg(not(windows))]
fn screen_source_at(_: i32, _: i32) -> Option<String> {
    None
}

fn codec_from_js(name: Option<&str>) -> Result<LocalShareCodec> {
    name.map_or(Ok(LocalShareCodec::default()), |name| {
        LocalShareCodec::from_name(name).ok_or_else(|| {
            napi::Error::from_reason(format!("{name:?} is not a codec a local share can use"))
        })
    })
}

fn share_error(error: &std::io::Error) -> napi::Error {
    napi::Error::from_reason(error.to_string())
}

#[napi]
pub struct LocalScreenShare {
    share: LocalShare,
}

#[napi]
impl LocalScreenShare {
    #[napi(constructor)]
    pub fn new(
        request: LocalScreenShareRequest,
        on_frame: Function<'_, LocalScreenShareFrame, Unknown<'static>>,
        on_notice: Function<'_, LocalScreenShareNotice, Unknown<'static>>,
        on_snapshot: Function<'_, LocalScreenShareSnapshot, Unknown<'static>>,
    ) -> Result<Self> {
        let codec = codec_from_js(request.codec.as_deref())?;
        let source_id = match request.screen_point {
            Some(LocalScreenSharePoint { x, y }) => {
                screen_source_at(x, y).ok_or_else(|| napi::Error::from_reason("no screen there"))?
            }
            None => request.source_id,
        };
        let queued = Arc::new(AtomicUsize::new(0));
        let delivered = Arc::clone(&queued);
        let on_frame: FrameCallback = on_frame
            .build_threadsafe_function::<LocalShareFrame>()
            .weak::<true>()
            .build_callback(move |context| {
                delivered.fetch_sub(1, Ordering::AcqRel);
                Ok(frame_to_js(context.value))
            })?;
        let on_notice: NoticeCallback = on_notice
            .build_threadsafe_function::<LocalShareNotice>()
            .weak::<true>()
            .build_callback(|context| Ok(notice_to_js(context.value)))?;
        let on_snapshot: SnapshotCallback = on_snapshot
            .build_threadsafe_function::<LocalShareSnapshot>()
            .weak::<true>()
            .build_callback(|context| Ok(snapshot_to_js(context.value)))?;
        let share = LocalShare::spawn::<PlatformCapture>(
            LocalShareRequest {
                source_id,
                target: LocalShareTarget {
                    codec,
                    frame_rate: request.fps,
                    bitrate_bps: request.bitrate_bps,
                    max_width: request.max_width,
                    max_height: request.max_height,
                },
                cursor: request.cursor,
            },
            Box::new(|| Box::new(HardwareFirst::quick())),
            Arc::new(JsSink {
                on_frame,
                on_notice,
                on_snapshot,
                queued,
            }),
        )
        .map_err(|error| share_error(&error))?;
        Ok(Self { share })
    }

    #[napi]
    pub fn set_target(&mut self, bitrate_bps: u32) {
        self.share.set_target(bitrate_bps);
    }

    #[napi]
    pub fn request_key_frame(&self) {
        self.share.request_key_frame();
    }

    #[napi]
    pub fn set_paused(&mut self, paused: bool) {
        self.share.set_paused(paused);
    }

    #[napi]
    pub fn retarget(&mut self, target: LocalScreenShareTarget) -> Result<()> {
        self.share
            .retarget(LocalShareTarget {
                codec: codec_from_js(target.codec.as_deref())?,
                frame_rate: target.fps,
                bitrate_bps: target.bitrate_bps,
                max_width: target.max_width,
                max_height: target.max_height,
            })
            .map_err(|error| share_error(&error))
    }

    #[napi]
    pub fn snapshot(&self, id: u32, max_edge: u32) {
        self.share.snapshot(id, max_edge);
    }

    #[napi]
    #[must_use]
    pub fn stats(&self) -> Option<LocalScreenShareStats> {
        self.share.stats().map(|stats| LocalScreenShareStats {
            encoder: stats.encoder.to_owned(),
            hardware: stats.hardware,
            fps: stats.fps,
            offered_fps: stats.offered_fps,
            encode_ms: stats.encode_ms,
            width: stats.width,
            height: stats.height,
        })
    }

    #[napi]
    pub fn stop(&mut self) {
        self.share.stop();
    }
}
