// SPDX-License-Identifier: AGPL-3.0-or-later

//! A screen share whose finished video goes to the app instead of this engine's own voice connection.

use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError, Weak};
use std::time::Duration;

use fluxer_voice_client_core::{DegradationPreference, VideoRtpCodec};

use super::capture::FrameWaker;
use super::local_share_av1::Av1Units;
use super::protocol::ScreenCursor;
use super::pump::EncodedVideo;
use super::screen::{
    CaptureBackend, EncoderFactory, ScreenNotice, ScreenRequest, ScreenSession, ScreenShared,
};
use crate::preview::snapshot::{RgbaSnapshot, SnapshotOutcome, SnapshotRequest};
use crate::video::codec::EncodePath;
use crate::video::encode::EncoderMode;

const GENERATION: i64 = 1;
const RTP_TICKS_PER_SECOND: u64 = 90_000;
const MICROS_PER_SECOND: u64 = 1_000_000;
const TARGET_BPS_MIN: u32 = 300_000;
const REFUSED_KEYS_MAX: u32 = 5;
const REFUSED_SECONDS_MAX: u64 = 5;
const STOP_TIMEOUT: Duration = Duration::from_millis(500);

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum LocalShareCodec {
    #[default]
    H264,
    Av1,
}

impl LocalShareCodec {
    const ALL: [Self; 2] = [Self::H264, Self::Av1];

    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            Self::H264 => "h264",
            Self::Av1 => "av1",
        }
    }

    #[must_use]
    pub fn from_name(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|codec| codec.name() == name)
    }

    const fn rtp(self) -> VideoRtpCodec {
        match self {
            Self::H264 => VideoRtpCodec::H264,
            Self::Av1 => VideoRtpCodec::Av1,
        }
    }

    fn from_rtp_id(id: u32) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|codec| u32::from(codec.rtp() as u8) == id)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LocalShareTarget {
    pub codec: LocalShareCodec,
    pub frame_rate: u32,
    pub bitrate_bps: u32,
    pub max_width: u32,
    pub max_height: u32,
}

impl LocalShareTarget {
    /// Windows fixes the capture size and rate when a capture starts, so more than that needs a new one.
    const fn exceeds(self, started: Self) -> bool {
        self.frame_rate > started.frame_rate
            || self.max_width > started.max_width
            || self.max_height > started.max_height
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalShareRequest {
    pub source_id: String,
    pub target: LocalShareTarget,
    pub cursor: ScreenCursor,
}

impl LocalShareRequest {
    fn screen_request(&self) -> ScreenRequest {
        ScreenRequest {
            generation: GENERATION,
            source_id: self.source_id.clone(),
            frame_rate: self.target.frame_rate,
            bitrate_bps: self.target.bitrate_bps,
            // Only one, because the engine silently opens the next when the first fails.
            codecs: vec![self.target.codec.rtp()],
            max_size: Some((self.target.max_width, self.target.max_height)),
            scale_down_by: 1.0,
            max_pixels: None,
            max_long_edge: None,
            degradation: DegradationPreference::MaintainResolution,
            active: true,
            restore_token: None,
            cursor: self.cursor,
            encoder_mode: EncoderMode::Hardware,
            local_share: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalShareFrame {
    pub codec: LocalShareCodec,
    pub data: Vec<u8>,
    pub keyframe: bool,
    pub timestamp_us: u64,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocalShareNotice {
    Started,
    Failed { detail: String },
    Ended,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LocalShareStats {
    pub encoder: &'static str,
    pub hardware: bool,
    pub fps: f64,
    pub offered_fps: f64,
    pub encode_ms: f64,
    pub width: u32,
    pub height: u32,
}

/// A small picture for the sharer's own preview. `None` means there is no picture to show.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalShareSnapshot {
    pub request_id: u32,
    pub picture: Option<RgbaSnapshot>,
}

pub trait LocalShareSink: Send + Sync + 'static {
    /// Returns false when the reader is too far behind to take the frame.
    fn frame(&self, frame: LocalShareFrame) -> bool;

    fn notice(&self, notice: LocalShareNotice);

    fn snapshot(&self, snapshot: LocalShareSnapshot);
}

pub type EncoderFactoryMaker = Box<dyn Fn() -> Box<dyn EncoderFactory> + Send + Sync>;

type SessionMaker =
    Box<dyn Fn(ScreenRequest, FrameWaker) -> std::io::Result<ScreenSession> + Send + Sync>;

#[derive(Default)]
struct DeliveryState {
    session: u64,
    started: bool,
    done: bool,
    awaiting_key: bool,
    last_rtp: Option<u32>,
    ticks: u64,
    size: (u32, u32),
    av1: Av1Units,
    encoder_opens: u32,
    refused: Option<Refused>,
}

/// What was refused since the last unit that viewers could use.
#[derive(Default)]
struct Refused {
    keys: u32,
    ticks: u64,
}

struct Delivery {
    sink: Arc<dyn LocalShareSink>,
    state: Mutex<DeliveryState>,
}

impl Delivery {
    fn state(&self) -> MutexGuard<'_, DeliveryState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Invalidates the current session, so nothing it still sends reaches the reader.
    fn next_session(&self) -> u64 {
        let mut state = self.state();
        state.session += 1;
        state.awaiting_key = true;
        state.av1 = Av1Units::default();
        state.refused = None;
        state.session
    }

    fn close(&self) {
        self.state().done = true;
    }

    fn deliver(&self, session: u64, shared: &ScreenShared) {
        let mut state = self.state();
        if state.done || state.session != session {
            return;
        }
        // Read before the queues are emptied, so a last notice is never mistaken for a missing one.
        let finished = shared.finished();
        while !state.done
            && let Some(video) = shared.video.pop()
        {
            self.video(&mut state, shared, video);
        }
        while let Some(notice) = shared.notices.pop() {
            match notice {
                ScreenNotice::Started {
                    failure: Some(failure),
                    ..
                } => self.finish(
                    &mut state,
                    LocalShareNotice::Failed {
                        detail: failure.detail,
                    },
                ),
                ScreenNotice::EncodeFailed { detail, .. } => {
                    self.finish(&mut state, LocalShareNotice::Failed { detail });
                }
                ScreenNotice::Ended { .. } => self.finish(&mut state, LocalShareNotice::Ended),
                ScreenNotice::Snapshot(outcome) => self.snapshot(outcome),
                // A minimized window has no frames yet, which is not a failure to start.
                ScreenNotice::CaptureCondition {
                    condition: Some(_), ..
                } => self.start(&mut state),
                _ => {}
            }
        }
        if finished {
            self.finish(
                &mut state,
                LocalShareNotice::Failed {
                    detail: "the screen capture stopped unexpectedly".to_owned(),
                },
            );
        }
    }

    fn snapshot(&self, outcome: SnapshotOutcome) {
        self.sink.snapshot(LocalShareSnapshot {
            request_id: u32::try_from(outcome.request_id).unwrap_or(u32::MAX),
            picture: outcome.result.ok(),
        });
    }

    fn start(&self, state: &mut DeliveryState) {
        if !state.done && !state.started {
            state.started = true;
            self.sink.notice(LocalShareNotice::Started);
        }
    }

    fn finish(&self, state: &mut DeliveryState, notice: LocalShareNotice) {
        if !state.done {
            state.done = true;
            self.sink.notice(notice);
        }
    }

    /// Without this the share would stay frozen while its numbers look fine.
    fn give_up_on_refused(&self, state: &mut DeliveryState) {
        if state.refused.as_ref().is_some_and(|refused| {
            refused.keys >= REFUSED_KEYS_MAX
                || refused.ticks >= REFUSED_SECONDS_MAX * RTP_TICKS_PER_SECOND
        }) {
            self.finish(
                state,
                LocalShareNotice::Failed {
                    detail: "the encoder makes no key frame that viewers can use".to_owned(),
                },
            );
        }
    }

    fn video(&self, state: &mut DeliveryState, shared: &ScreenShared, video: EncodedVideo) {
        let rtp = video.meta.rtp_timestamp;
        let ahead = state.last_rtp.map_or(0, |last| rtp.wrapping_sub(last));
        // Half the range or more means the clock went back, which happens when a capture restarts.
        if ahead <= u32::MAX / 2 {
            state.ticks += u64::from(ahead);
            if let Some(refused) = &mut state.refused {
                // A longer gap is a pause, not an encoder at work.
                refused.ticks += u64::from(ahead).min(RTP_TICKS_PER_SECOND);
            }
        }
        state.last_rtp = Some(rtp);
        if state.awaiting_key && !video.meta.keyframe {
            self.give_up_on_refused(state);
            return;
        }
        // Another encoder may need another sequence header, even at the same size.
        if state.encoder_opens != video.encoder_opens {
            state.encoder_opens = video.encoder_opens;
            state.av1 = Av1Units::default();
        }
        // After a codec change, units of the old codec can still be waiting here.
        let codec = LocalShareCodec::from_rtp_id(video.meta.codec);
        let data = match codec {
            Some(LocalShareCodec::Av1) => state.av1.clean(&video.data, video.meta.keyframe),
            _ => Some(video.data),
        };
        let (Some(codec), Some(data)) = (codec, data) else {
            state.awaiting_key = true;
            state.refused.get_or_insert_default().keys += u32::from(video.meta.keyframe);
            self.give_up_on_refused(state);
            shared.request_keyframe();
            return;
        };
        state.refused = None;
        if video.meta.keyframe
            && let Some(stats) = shared.stats()
        {
            state.size = (stats.width, stats.height);
        }
        self.start(state);
        let (width, height) = state.size;
        let taken = self.sink.frame(LocalShareFrame {
            codec,
            data,
            keyframe: video.meta.keyframe,
            timestamp_us: state.ticks * MICROS_PER_SECOND / RTP_TICKS_PER_SECOND,
            width,
            height,
        });
        // The frames after a gap cannot be decoded without a new key frame.
        state.awaiting_key = !taken;
        if !taken {
            shared.request_keyframe();
        }
    }
}

pub struct LocalShare {
    request: LocalShareRequest,
    started_with: LocalShareTarget,
    target_bps: Option<u32>,
    paused: bool,
    stopped: bool,
    make_session: SessionMaker,
    delivery: Arc<Delivery>,
    session: ScreenSession,
}

impl LocalShare {
    pub fn spawn<B: CaptureBackend>(
        request: LocalShareRequest,
        make_factory: EncoderFactoryMaker,
        sink: Arc<dyn LocalShareSink>,
    ) -> std::io::Result<Self> {
        let make_session: SessionMaker = Box::new(move |request, waker| {
            ScreenSession::spawn::<B>(request, Vec::new(), make_factory(), Some(waker))
        });
        let delivery = Arc::new(Delivery {
            sink,
            state: Mutex::new(DeliveryState::default()),
        });
        let session = open_session(&make_session, &delivery, &request)?;
        session.shared().set_route_open(true);
        Ok(Self {
            started_with: request.target,
            request,
            target_bps: None,
            paused: false,
            stopped: false,
            make_session,
            delivery,
            session,
        })
    }

    pub fn set_target(&mut self, bitrate_bps: u32) {
        let bitrate_bps = bitrate_bps.max(TARGET_BPS_MIN);
        self.target_bps = Some(bitrate_bps);
        self.session.set_target(bitrate_bps);
    }

    pub fn request_key_frame(&self) {
        self.session.request_keyframe();
    }

    pub fn set_paused(&mut self, paused: bool) {
        self.paused = paused;
        self.session.shared().set_route_open(!paused);
    }

    pub fn retarget(&mut self, target: LocalShareTarget) -> std::io::Result<()> {
        if self.stopped {
            return Ok(());
        }
        self.request.target = target;
        if !target.exceeds(self.started_with) {
            self.session.update(self.request.screen_request(), false);
            return Ok(());
        }
        let session = open_session(&self.make_session, &self.delivery, &self.request)?;
        if let Some(unanswered) = self.session.stop() {
            self.delivery.snapshot(unanswered);
        }
        self.session = session;
        self.started_with = target;
        if let Some(bitrate_bps) = self.target_bps {
            self.session.set_target(bitrate_bps);
        }
        self.session.shared().set_route_open(!self.paused);
        Ok(())
    }

    /// Every request is answered through the sink, except when the share stops first.
    pub fn snapshot(&self, request_id: u32, max_edge: u32) {
        let request = SnapshotRequest {
            request_id: request_id.into(),
            max_edge,
        };
        match self.session.shared().tap.request(request) {
            Ok(Some(superseded)) => self.delivery.snapshot(superseded),
            Ok(None) => {}
            Err(error) => self.delivery.snapshot(SnapshotOutcome {
                request_id: request_id.into(),
                result: Err(error),
            }),
        }
    }

    #[must_use]
    pub fn stats(&self) -> Option<LocalShareStats> {
        let stats = self.session.shared().stats()?;
        Some(LocalShareStats {
            encoder: stats.encoder,
            hardware: stats.path == EncodePath::Hardware,
            fps: stats.fps_achieved,
            offered_fps: stats.fps_offered,
            encode_ms: stats.encode_micros as f64 / 1_000.0 / stats.frames_encoded.max(1) as f64,
            width: stats.width,
            height: stats.height,
        })
    }

    pub fn stop(&mut self) {
        if std::mem::replace(&mut self.stopped, true) {
            return;
        }
        self.delivery.close();
        self.session.stop_and_wait(STOP_TIMEOUT);
    }
}

impl Drop for LocalShare {
    fn drop(&mut self) {
        self.stop();
    }
}

fn open_session(
    make_session: &SessionMaker,
    delivery: &Arc<Delivery>,
    request: &LocalShareRequest,
) -> std::io::Result<ScreenSession> {
    let id = delivery.next_session();
    // Weak, because the session itself holds this callback.
    let shared = Arc::new(OnceLock::<Weak<ScreenShared>>::new());
    let waker: FrameWaker = {
        let delivery = Arc::clone(delivery);
        let shared = Arc::clone(&shared);
        Arc::new(move || {
            if let Some(shared) = shared.get().and_then(Weak::upgrade) {
                delivery.deliver(id, &shared);
            }
        })
    };
    let session = make_session(request.screen_request(), waker)?;
    let _ = shared.set(Arc::downgrade(session.shared()));
    // Anything sent before the line above found no session to read from.
    delivery.deliver(id, session.shared());
    Ok(session)
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread;
    use std::time::{Duration, Instant};

    use super::*;
    use crate::capture::events::CaptureCondition;
    use crate::host::protocol::{EncodedVideoMeta, ScreenCursor, VideoTrack};
    use crate::host::screen::{
        CaptureBackend, CaptureWatch, EncoderFactory, ScreenFrame, ScreenRequest, StartFailure,
    };
    use crate::preview::snapshot::{RgbaSnapshot, ScreenSnapshotter, SnapshotError};
    use crate::video::codec::EncodePath;
    use crate::video::encode::{
        EncodeError, EncodeInput, EncodeSettings, EncodedUnit, Nv12Frame, OpenRequest,
        ScreenEncoder, settings_for,
    };
    use crate::video::hw_probe::Backend;
    use crate::video::lease::ColorMetadata;

    const WAIT: Duration = Duration::from_secs(5);
    const QUIET: Duration = Duration::from_millis(200);
    static STARTS: Mutex<Option<HashMap<String, usize>>> = Mutex::new(None);

    fn starts(source_id: &str) -> usize {
        let starts = STARTS.lock().unwrap();
        starts
            .as_ref()
            .and_then(|starts| starts.get(source_id).copied())
            .unwrap_or(0)
    }

    struct FakeFrame {
        timestamp_us: i64,
        size: (u32, u32),
    }

    impl ScreenFrame for FakeFrame {
        fn timestamp_us(&self) -> i64 {
            self.timestamp_us
        }

        fn size(&self) -> (u32, u32) {
            self.size
        }

        fn color(&self) -> ColorMetadata {
            ColorMetadata::bt709_limited()
        }

        fn with_nv12(&self, read: &mut dyn FnMut(&Nv12Frame<'_>)) -> Result<(), SnapshotError> {
            let (width, height) = self.size;
            let stride = width as usize;
            let y = vec![0; stride * height as usize];
            let uv = vec![128; stride * height as usize / 2];
            read(&Nv12Frame {
                width,
                height,
                y: &y,
                y_stride: stride,
                uv: &uv,
                uv_stride: stride,
                color: self.color(),
            });
            Ok(())
        }

        fn snapshot(
            &self,
            _snapshotter: &mut ScreenSnapshotter,
            max_edge: u32,
        ) -> Result<RgbaSnapshot, SnapshotError> {
            Ok(RgbaSnapshot {
                width: max_edge,
                height: 1,
                rgba: vec![0; max_edge as usize * 4],
            })
        }
    }

    /// The source name picks the behavior: "closes" ends after ten frames, "minimized" never has a frame.
    struct FakeCapture {
        started: Instant,
        size: (u32, u32),
        frames: AtomicUsize,
        frames_max: usize,
        watch: Arc<CaptureWatch>,
    }

    impl CaptureBackend for FakeCapture {
        type Frame = FakeFrame;

        fn start(
            request: &ScreenRequest,
            watch: Arc<CaptureWatch>,
            _cancel: &AtomicBool,
        ) -> Result<Self, StartFailure> {
            assert!(request.local_share);
            *STARTS
                .lock()
                .unwrap()
                .get_or_insert_default()
                .entry(request.source_id.clone())
                .or_default() += 1;
            let minimized = request.source_id.contains("minimized");
            if minimized {
                watch.set_condition(Some(CaptureCondition::WindowMinimized));
            }
            let (max_width, max_height) = request.max_size.unwrap_or((1920, 1080));
            Ok(Self {
                started: Instant::now(),
                size: (max_width.min(1920), max_height.min(1080)),
                frames: AtomicUsize::new(0),
                frames_max: match () {
                    () if minimized => 0,
                    () if request.source_id.contains("closes") => 10,
                    () => usize::MAX,
                },
                watch,
            })
        }

        fn next_frame(&self, _timeout: Duration) -> Option<FakeFrame> {
            thread::sleep(Duration::from_millis(5));
            if self.frames.load(Ordering::Acquire) >= self.frames_max {
                if self.frames_max > 0 {
                    self.watch.close("the window was closed");
                }
                return None;
            }
            self.frames.fetch_add(1, Ordering::AcqRel);
            Some(FakeFrame {
                timestamp_us: 1_000_000 + self.started.elapsed().as_micros() as i64,
                size: self.size,
            })
        }

        fn frames_offered(&self) -> Option<u64> {
            Some(self.frames.load(Ordering::Acquire) as u64)
        }

        fn stop(self) {}
    }

    const AV1_DELIMITER: &[u8] = &[0x12, 0x00];
    const AV1_KEY: &[u8] = &[0x0A, 0x01, 0x07, 0x32, 0x01, 0x01];
    const AV1_KEY_ALONE: &[u8] = &[0x32, 0x01, 0x01];
    const AV1_DELTA: &[u8] = &[0x32, 0x01, 0x00];
    const AV1_BROKEN: &[u8] = &[0x32, 0x05];

    #[derive(Default)]
    struct EncoderLog {
        opened: Mutex<Vec<VideoRtpCodec>>,
        break_next_delta: AtomicBool,
        break_keys: AtomicBool,
        keys_alone: AtomicBool,
    }

    struct FakeEncoder(EncodeSettings, Arc<EncoderLog>);

    impl FakeEncoder {
        fn data(&self, keyframe: bool) -> Vec<u8> {
            if self.0.codec != VideoRtpCodec::Av1 {
                return vec![u8::from(keyframe)];
            }
            if keyframe && self.1.break_keys.load(Ordering::Acquire) {
                return AV1_BROKEN.to_vec();
            }
            if keyframe && self.1.keys_alone.load(Ordering::Acquire) {
                return AV1_KEY_ALONE.to_vec();
            }
            if keyframe {
                return [AV1_DELIMITER, AV1_KEY].concat();
            }
            if self.1.break_next_delta.swap(false, Ordering::AcqRel) {
                return AV1_BROKEN.to_vec();
            }
            [AV1_DELIMITER, AV1_DELTA].concat()
        }
    }

    impl ScreenEncoder for FakeEncoder {
        fn name(&self) -> &'static str {
            "fake"
        }

        fn backend(&self) -> Backend {
            Backend::Nvenc
        }

        fn settings(&self) -> EncodeSettings {
            self.0
        }

        fn encode(
            &mut self,
            _input: EncodeInput<'_>,
            pts_us: u64,
            keyframe: bool,
            out: &mut Vec<EncodedUnit>,
        ) -> Result<(), EncodeError> {
            out.push(EncodedUnit {
                data: self.data(keyframe),
                keyframe,
                pts_us,
                temporal: None,
            });
            Ok(())
        }

        fn set_bitrate(&mut self, bitrate_bps: u32, _now_us: u64) -> Result<(), EncodeError> {
            self.0.bitrate_bps = bitrate_bps;
            Ok(())
        }
    }

    struct FakeFactory {
        hardware: bool,
        log: Arc<EncoderLog>,
    }

    impl EncoderFactory for FakeFactory {
        fn open(&mut self, request: OpenRequest) -> Result<Box<dyn ScreenEncoder>, EncodeError> {
            assert_eq!(request.mode, crate::video::encode::EncoderMode::Hardware);
            if !self.hardware {
                return Err(EncodeError::NoEncoder(request.codec));
            }
            let settings =
                settings_for(request, EncodePath::Hardware).expect("the fake size is encodable");
            self.log.opened.lock().unwrap().push(request.codec);
            Ok(Box::new(FakeEncoder(settings, Arc::clone(&self.log))))
        }
    }

    #[derive(Default)]
    struct Seen {
        frames: Mutex<Vec<LocalShareFrame>>,
        notices: Mutex<Vec<LocalShareNotice>>,
        snapshots: Mutex<Vec<LocalShareSnapshot>>,
        refuse: AtomicBool,
    }

    impl LocalShareSink for Seen {
        fn frame(&self, frame: LocalShareFrame) -> bool {
            if self.refuse.load(Ordering::Acquire) {
                return false;
            }
            self.frames.lock().unwrap().push(frame);
            true
        }

        fn notice(&self, notice: LocalShareNotice) {
            self.notices.lock().unwrap().push(notice);
        }

        fn snapshot(&self, snapshot: LocalShareSnapshot) {
            self.snapshots.lock().unwrap().push(snapshot);
        }
    }

    impl Seen {
        fn count(&self) -> usize {
            self.frames.lock().unwrap().len()
        }

        fn frame_at(&self, index: usize) -> LocalShareFrame {
            self.frames.lock().unwrap()[index].clone()
        }

        fn last_codec(&self) -> Option<LocalShareCodec> {
            self.frames.lock().unwrap().last().map(|frame| frame.codec)
        }

        fn key_after(&self, index: usize) -> Option<usize> {
            let frames = self.frames.lock().unwrap();
            (index..frames.len()).find(|&at| frames[at].keyframe)
        }

        fn notices(&self) -> Vec<LocalShareNotice> {
            self.notices.lock().unwrap().clone()
        }
    }

    fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
        let deadline = Instant::now() + WAIT;
        while !done() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            thread::sleep(Duration::from_millis(2));
        }
    }

    fn target(codec: LocalShareCodec) -> LocalShareTarget {
        LocalShareTarget {
            codec,
            frame_rate: 60,
            bitrate_bps: 8_000_000,
            max_width: 1280,
            max_height: 720,
        }
    }

    fn spawn_share(
        source_id: &str,
        codec: LocalShareCodec,
        hardware: bool,
    ) -> (LocalShare, Arc<Seen>, Arc<EncoderLog>) {
        let log = Arc::new(EncoderLog::default());
        let factory_log = Arc::clone(&log);
        let seen = Arc::new(Seen::default());
        let share = LocalShare::spawn::<FakeCapture>(
            LocalShareRequest {
                source_id: source_id.to_owned(),
                target: target(codec),
                cursor: ScreenCursor::Auto,
            },
            Box::new(move || {
                Box::new(FakeFactory {
                    hardware,
                    log: Arc::clone(&factory_log),
                })
            }),
            seen.clone(),
        )
        .expect("the share thread starts");
        (share, seen, log)
    }

    fn share_with(source_id: &str, hardware: bool) -> (LocalShare, Arc<Seen>) {
        let (share, seen, _) = spawn_share(source_id, LocalShareCodec::H264, hardware);
        (share, seen)
    }

    fn share(source_id: &str) -> (LocalShare, Arc<Seen>) {
        share_with(source_id, true)
    }

    #[test]
    fn first_frame_is_a_key_frame() {
        let (_share, seen) = share("first");
        wait_until("two frames", || seen.count() >= 2);
        assert!(seen.frame_at(0).keyframe);
        assert!(!seen.frame_at(1).keyframe);
        assert_eq!(
            (seen.frame_at(0).width, seen.frame_at(0).height),
            (1280, 720)
        );
        assert!(seen.frame_at(1).timestamp_us > seen.frame_at(0).timestamp_us);
        assert_eq!(seen.notices(), vec![LocalShareNotice::Started]);
    }

    #[test]
    fn request_key_frame_makes_the_next_frame_a_key_frame() {
        let (share, seen) = share("key");
        wait_until("three frames", || seen.count() >= 3);
        assert_eq!(seen.key_after(1), None);
        let before = seen.count();
        share.request_key_frame();
        wait_until("a key frame", || seen.key_after(before).is_some());
        assert!(seen.key_after(before).unwrap() <= before + 1);
    }

    #[test]
    fn paused_share_delivers_no_frames_and_resumes_with_a_key_frame() {
        let (mut share, seen) = share("pause");
        wait_until("three frames", || seen.count() >= 3);
        share.set_paused(true);
        thread::sleep(QUIET);
        let paused_at = seen.count();
        thread::sleep(QUIET);
        assert_eq!(seen.count(), paused_at);
        share.set_paused(false);
        wait_until("a frame after the pause", || seen.count() > paused_at);
        assert!(seen.frame_at(paused_at).keyframe);
    }

    #[test]
    fn retarget_changes_size_without_a_new_session() {
        let (mut share, seen) = share("smaller");
        wait_until("a frame", || seen.count() >= 1);
        share
            .retarget(LocalShareTarget {
                codec: LocalShareCodec::H264,
                frame_rate: 60,
                bitrate_bps: 4_000_000,
                max_width: 640,
                max_height: 360,
            })
            .unwrap();
        wait_until("the smaller size", || {
            seen.frames.lock().unwrap().last().unwrap().width == 640
        });
        let frames = seen.frames.lock().unwrap();
        assert!(
            frames
                .iter()
                .find(|frame| frame.width == 640)
                .unwrap()
                .keyframe
        );
        drop(frames);
        assert_eq!(starts("smaller"), 1);
        assert_eq!(seen.notices(), vec![LocalShareNotice::Started]);
    }

    #[test]
    fn a_larger_target_restarts_the_capture_without_a_second_started() {
        let (mut share, seen) = share("larger");
        wait_until("a frame", || seen.count() >= 1);
        share
            .retarget(LocalShareTarget {
                codec: LocalShareCodec::H264,
                frame_rate: 60,
                bitrate_bps: 13_000_000,
                max_width: 1920,
                max_height: 1080,
            })
            .unwrap();
        wait_until("the larger size", || {
            seen.frames.lock().unwrap().last().unwrap().width == 1920
        });
        assert_eq!(starts("larger"), 2);
        assert_eq!(seen.notices(), vec![LocalShareNotice::Started]);
    }

    #[test]
    fn a_codec_has_one_name() {
        for codec in LocalShareCodec::ALL {
            assert_eq!(LocalShareCodec::from_name(codec.name()), Some(codec));
        }
        assert_eq!(LocalShareCodec::default().name(), "h264");
        for name in ["AV1", "vp9", ""] {
            assert_eq!(LocalShareCodec::from_name(name), None);
        }
    }

    #[test]
    fn an_av1_share_asks_for_av1_only_and_delivers_clean_units() {
        let request = LocalShareRequest {
            source_id: String::new(),
            target: target(LocalShareCodec::Av1),
            cursor: ScreenCursor::Auto,
        };
        assert_eq!(request.screen_request().codecs, [VideoRtpCodec::Av1]);
        let (_share, seen, log) = spawn_share("av1", LocalShareCodec::Av1, true);
        wait_until("two frames", || seen.count() >= 2);
        assert_eq!(*log.opened.lock().unwrap(), [VideoRtpCodec::Av1]);
        let (key, delta) = (seen.frame_at(0), seen.frame_at(1));
        assert_eq!((key.codec, delta.codec), (LocalShareCodec::Av1, key.codec));
        assert_eq!((key.keyframe, key.data.as_slice()), (true, AV1_KEY));
        assert_eq!((delta.keyframe, delta.data.as_slice()), (false, AV1_DELTA));
    }

    #[test]
    fn a_codec_change_keeps_the_session_and_starts_with_a_key_frame() {
        let (mut share, seen, log) = spawn_share("codec-change", LocalShareCodec::Av1, true);
        wait_until("two frames", || seen.count() >= 2);
        share.retarget(target(LocalShareCodec::H264)).unwrap();
        wait_until("an H.264 frame", || {
            seen.last_codec() == Some(LocalShareCodec::H264)
        });
        let after = seen.count();
        wait_until("more frames", || seen.count() >= after + 2);
        let frames = seen.frames.lock().unwrap();
        let change = frames
            .iter()
            .position(|frame| frame.codec == LocalShareCodec::H264)
            .unwrap();
        assert!(change >= 2);
        assert!(frames[change].keyframe);
        assert_eq!(frames[change].data, [1]);
        assert!(
            frames[change..]
                .iter()
                .all(|frame| frame.codec == LocalShareCodec::H264)
        );
        drop(frames);
        assert_eq!(
            *log.opened.lock().unwrap(),
            [VideoRtpCodec::Av1, VideoRtpCodec::H264]
        );
        assert_eq!(starts("codec-change"), 1);
        assert_eq!(seen.notices(), vec![LocalShareNotice::Started]);
    }

    #[test]
    fn a_broken_av1_unit_is_followed_by_a_key_frame() {
        let (_share, seen, log) = spawn_share("av1-broken", LocalShareCodec::Av1, true);
        wait_until("three frames", || seen.count() >= 3);
        log.break_next_delta.store(true, Ordering::Release);
        // The fake encoder makes a second key frame only when one is requested.
        wait_until("a key frame", || seen.key_after(1).is_some());
        let frames = seen.frames.lock().unwrap();
        assert!(frames.iter().all(|frame| frame.data != AV1_BROKEN));
    }

    struct Units {
        seen: Arc<Seen>,
        delivery: Delivery,
        shared: ScreenShared,
        session: u64,
        rtp: u32,
    }

    impl Units {
        fn new() -> Self {
            let seen = Arc::new(Seen::default());
            let delivery = Delivery {
                sink: seen.clone(),
                state: Mutex::new(DeliveryState::default()),
            };
            let session = delivery.next_session();
            Self {
                seen,
                delivery,
                shared: ScreenShared::new(None),
                session,
                rtp: 0,
            }
        }

        fn push(&mut self, codec: VideoRtpCodec, encoder_opens: u32, keyframe: bool, data: &[u8]) {
            assert!(self.shared.video.push(EncodedVideo {
                meta: EncodedVideoMeta {
                    track: VideoTrack::Screen,
                    layer: 0,
                    codec: u32::from(codec as u8),
                    keyframe,
                    rtp_timestamp: self.rtp,
                    generation: GENERATION,
                    temporal_id: None,
                    temporal_layers: None,
                },
                data: data.to_vec(),
                encoder_opens,
            }));
            self.rtp += 1_500;
        }

        fn deliver(&self) {
            self.delivery.deliver(self.session, &self.shared);
        }

        fn failed(&self) -> bool {
            matches!(
                self.seen.notices().last(),
                Some(LocalShareNotice::Failed { .. })
            )
        }
    }

    #[test]
    fn an_encoder_without_usable_key_frames_fails_the_share() {
        let (_share, seen, log) = spawn_share("av1-refused", LocalShareCodec::Av1, true);
        wait_until("three frames", || seen.count() >= 3);
        log.break_keys.store(true, Ordering::Release);
        log.break_next_delta.store(true, Ordering::Release);
        wait_until("the failure", || seen.notices().len() >= 2);
        thread::sleep(QUIET);
        assert!(matches!(
            seen.notices().as_slice(),
            [LocalShareNotice::Started, LocalShareNotice::Failed { .. }]
        ));
    }

    #[test]
    fn only_refused_key_frames_in_a_row_fail_the_share() {
        for codec in [VideoRtpCodec::Av1, VideoRtpCodec::Vp8] {
            let mut units = Units::new();
            for _ in 1..REFUSED_KEYS_MAX {
                units.push(codec, 1, true, AV1_BROKEN);
            }
            units.push(VideoRtpCodec::Av1, 1, true, AV1_KEY);
            for _ in 1..REFUSED_KEYS_MAX {
                units.push(codec, 1, true, AV1_BROKEN);
            }
            units.deliver();
            assert!(!units.failed());
            units.push(codec, 1, true, AV1_BROKEN);
            units.push(VideoRtpCodec::Av1, 1, true, AV1_KEY);
            units.deliver();
            assert!(units.failed());
            assert_eq!(units.seen.count(), 1);
        }
    }

    #[test]
    fn a_share_fails_when_no_key_frame_follows_a_refused_unit() {
        let mut units = Units::new();
        units.push(VideoRtpCodec::Av1, 1, true, AV1_KEY);
        units.push(VideoRtpCodec::Av1, 1, false, AV1_BROKEN);
        // A share that nobody watched for a minute has not failed for a minute.
        units.rtp += 60 * RTP_TICKS_PER_SECOND as u32;
        for _ in 0..60 {
            units.push(VideoRtpCodec::Av1, 1, false, AV1_DELTA);
        }
        units.deliver();
        assert!(!units.failed());
        for _ in 0..REFUSED_SECONDS_MAX {
            for _ in 0..60 {
                units.push(VideoRtpCodec::Av1, 1, false, AV1_DELTA);
            }
            units.deliver();
        }
        assert!(units.failed());
    }

    #[test]
    fn a_reopened_encoder_does_not_get_the_old_sequence_header() {
        let mut units = Units::new();
        units.push(VideoRtpCodec::Av1, 1, true, AV1_KEY);
        units.push(VideoRtpCodec::Av1, 1, true, AV1_KEY_ALONE);
        units.push(VideoRtpCodec::Av1, 2, true, AV1_KEY_ALONE);
        units.deliver();
        assert_eq!(units.seen.count(), 2);
        assert_eq!(units.seen.frame_at(1).data, AV1_KEY);
    }

    #[test]
    fn a_smaller_size_counts_as_a_reopened_encoder() {
        let (mut share, seen, log) = spawn_share("av1-smaller", LocalShareCodec::Av1, true);
        wait_until("two frames", || seen.count() >= 2);
        log.keys_alone.store(true, Ordering::Release);
        share
            .retarget(LocalShareTarget {
                max_width: 640,
                max_height: 360,
                ..target(LocalShareCodec::Av1)
            })
            .unwrap();
        wait_until("the failure", || seen.notices().len() >= 2);
        assert_eq!(seen.key_after(1), None);
        assert_eq!(starts("av1-smaller"), 1);
    }

    #[test]
    fn a_waiting_frame_keeps_the_codec_it_was_made_with() {
        let mut units = Units::new();
        for (codec, keyframe, data) in [
            (VideoRtpCodec::Av1, true, AV1_KEY),
            (VideoRtpCodec::Av1, false, AV1_BROKEN),
            (VideoRtpCodec::Av1, false, AV1_DELTA),
            (VideoRtpCodec::H264, true, &[1]),
            (VideoRtpCodec::H264, false, &[0]),
        ] {
            units.push(codec, 1, keyframe, data);
        }
        units.deliver();
        let frames = units.seen.frames.lock().unwrap();
        let delivered: Vec<_> = frames
            .iter()
            .map(|frame| (frame.codec, frame.keyframe, frame.data.as_slice()))
            .collect();
        assert_eq!(
            delivered,
            [
                (LocalShareCodec::Av1, true, AV1_KEY),
                (LocalShareCodec::H264, true, &[1][..]),
                (LocalShareCodec::H264, false, &[0][..]),
            ]
        );
    }

    #[test]
    fn closed_source_reports_ended_once() {
        let (_share, seen) = share("closes");
        wait_until("the end", || seen.notices().len() >= 2);
        thread::sleep(QUIET);
        assert_eq!(
            seen.notices(),
            vec![LocalShareNotice::Started, LocalShareNotice::Ended]
        );
    }

    #[test]
    fn software_only_pc_reports_failed() {
        let (_share, seen) = share_with("software", false);
        wait_until("the failure", || !seen.notices().is_empty());
        thread::sleep(QUIET);
        assert!(matches!(
            seen.notices().as_slice(),
            [LocalShareNotice::Failed { .. }]
        ));
        assert_eq!(seen.count(), 0);
    }

    #[test]
    fn a_minimized_window_counts_as_started() {
        let (_share, seen) = share("minimized");
        wait_until("the start", || !seen.notices().is_empty());
        assert_eq!(seen.notices(), vec![LocalShareNotice::Started]);
    }

    #[test]
    fn a_stalled_reader_continues_with_a_key_frame() {
        let (_share, seen) = share("stalled");
        wait_until("three frames", || seen.count() >= 3);
        seen.refuse.store(true, Ordering::Release);
        thread::sleep(QUIET);
        let stalled_at = seen.count();
        seen.refuse.store(false, Ordering::Release);
        wait_until("a frame after the stall", || seen.count() > stalled_at);
        assert!(seen.frame_at(stalled_at).keyframe);
    }

    #[test]
    fn a_low_bitrate_does_not_lower_the_frame_rate() {
        let (mut share, seen) = share("slow-connection");
        wait_until("a frame", || seen.count() >= 1);
        share.set_target(300_000);
        thread::sleep(Duration::from_millis(5_500));
        let stats = share.stats().expect("the share is encoding");
        assert!(stats.fps > 45.0, "encoded only {} fps", stats.fps);
        assert_eq!((stats.width, stats.height), (1280, 720));
    }

    #[test]
    fn stats_count_the_frames_the_source_offered() {
        let (share, seen) = share("stats");
        wait_until("a full second of stats", || {
            share.stats().is_some_and(|stats| stats.offered_fps > 0.0)
        });
        let stats = share.stats().unwrap();
        assert_eq!(stats.encoder, "fake");
        assert!(stats.hardware);
        assert!(stats.offered_fps >= stats.fps, "{stats:?}");
        assert!(seen.count() > 0);
    }

    #[test]
    fn a_snapshot_is_answered_even_while_nobody_watches() {
        let (mut share, seen) = share("snapshot");
        wait_until("a frame", || seen.count() >= 1);
        share.set_paused(true);
        share.snapshot(7, 64);
        wait_until("the snapshot", || {
            !seen.snapshots.lock().unwrap().is_empty()
        });
        let snapshots = seen.snapshots.lock().unwrap();
        assert_eq!(snapshots[0].request_id, 7);
        assert_eq!(snapshots[0].picture.as_ref().unwrap().width, 64);
    }

    #[test]
    fn a_snapshot_that_cannot_be_made_is_answered_without_a_picture() {
        let (share, seen) = share("snapshot-refused");
        share.snapshot(8, 0);
        assert_eq!(
            *seen.snapshots.lock().unwrap(),
            vec![LocalShareSnapshot {
                request_id: 8,
                picture: None
            }]
        );
    }

    #[test]
    fn a_stopped_share_is_silent() {
        let (mut share, seen) = share("stop");
        wait_until("a frame", || seen.count() >= 1);
        share.stop();
        let stopped_at = seen.count();
        thread::sleep(QUIET);
        assert_eq!(seen.count(), stopped_at);
        assert_eq!(seen.notices(), vec![LocalShareNotice::Started]);
    }

    #[test]
    fn local_share_update_interval_keeps_up_at_every_refresh_rate() {
        use crate::video::format::{local_share_update_interval, screen_source_update_interval};
        let frame = Duration::from_micros(16_667);
        let wanted = local_share_update_interval(frame);
        for refresh_rate in [60, 75, 90, 100, 120, 144, 165, 175, 240, 360] {
            // Windows delivers at the first refresh after the interval.
            let refresh = Duration::from_micros(1_000_000 / refresh_rate);
            let refreshes = wanted.as_nanos().div_ceil(refresh.as_nanos());
            assert!(refresh.as_nanos() * refreshes <= frame.as_nanos());
        }
        assert_eq!(screen_source_update_interval(frame), frame / 4);
    }
}
