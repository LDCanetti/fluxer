// SPDX-License-Identifier: AGPL-3.0-or-later

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread;
    use std::time::{Duration, Instant};

    use super::*;
    use crate::capture::events::CaptureCondition;
    use crate::host::protocol::ScreenCursor;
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
            Err(SnapshotError::MaxEdge(max_edge))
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

    struct FakeEncoder(EncodeSettings);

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
                data: vec![u8::from(keyframe)],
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
    }

    impl EncoderFactory for FakeFactory {
        fn open(&mut self, request: OpenRequest) -> Result<Box<dyn ScreenEncoder>, EncodeError> {
            assert_eq!(request.mode, crate::video::encode::EncoderMode::Hardware);
            if !self.hardware {
                return Err(EncodeError::NoEncoder(request.codec));
            }
            let settings =
                settings_for(request, EncodePath::Hardware).expect("the fake size is encodable");
            Ok(Box::new(FakeEncoder(settings)))
        }
    }

    #[derive(Default)]
    struct Seen {
        frames: Mutex<Vec<LocalShareFrame>>,
        notices: Mutex<Vec<LocalShareNotice>>,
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
    }

    impl Seen {
        fn count(&self) -> usize {
            self.frames.lock().unwrap().len()
        }

        fn frame_at(&self, index: usize) -> LocalShareFrame {
            self.frames.lock().unwrap()[index].clone()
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

    fn share_with(source_id: &str, hardware: bool) -> (LocalShare, Arc<Seen>) {
        let seen = Arc::new(Seen::default());
        let share = LocalShare::spawn::<FakeCapture>(
            LocalShareRequest {
                source_id: source_id.to_owned(),
                target: LocalShareTarget {
                    frame_rate: 60,
                    bitrate_bps: 8_000_000,
                    max_width: 1280,
                    max_height: 720,
                },
                cursor: ScreenCursor::Auto,
            },
            Box::new(move || Box::new(FakeFactory { hardware })),
            seen.clone(),
        )
        .expect("the share thread starts");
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
        let (share, seen) = share("pause");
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
        let (share, seen) = share("smaller");
        wait_until("a frame", || seen.count() >= 1);
        share.retarget(LocalShareTarget {
            frame_rate: 60,
            bitrate_bps: 4_000_000,
            max_width: 640,
            max_height: 360,
        });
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
        let (share, seen) = share("larger");
        wait_until("a frame", || seen.count() >= 1);
        share.retarget(LocalShareTarget {
            frame_rate: 60,
            bitrate_bps: 13_000_000,
            max_width: 1920,
            max_height: 1080,
        });
        wait_until("the larger size", || {
            seen.frames.lock().unwrap().last().unwrap().width == 1920
        });
        assert_eq!(starts("larger"), 2);
        assert_eq!(seen.notices(), vec![LocalShareNotice::Started]);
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
        let (share, seen) = share("slow-connection");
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
    fn local_share_update_interval_is_ninety_percent() {
        use crate::video::format::{local_share_update_interval, screen_source_update_interval};
        let frame = Duration::from_micros(16_667);
        assert_eq!(local_share_update_interval(frame).as_millis(), 15);
        assert_eq!(screen_source_update_interval(frame), frame / 4);
    }
}
