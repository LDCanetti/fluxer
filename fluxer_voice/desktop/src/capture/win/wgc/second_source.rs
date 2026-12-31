// SPDX-License-Identifier: AGPL-3.0-or-later

use super::frame::{
    DuplicatedPictureOutcome, WgcNewestFrame, release_kept_frame, send_duplicated_picture,
};
use super::{StallClock, WgcDropReason, WgcRuntime, lock, saturating_add, target_monitor};
use crate::capture::events::CaptureCondition;
use crate::capture::gpu_backlog::KeptFrame;
use crate::capture::source_switch::{MonotonicStamp, SourceSwitch, SwitchAction, SwitchInput};
use crate::capture::stall::{FRAME_STALL_POLL, StallTransition};
use crate::capture::win::duplication::{DisplayDuplication, DuplicationPoll};
use crate::video::format::FramePacer;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};
use windows::Win32::Graphics::Direct3D11::ID3D11Texture2D;

const POLL_TIMEOUT_MS: u32 = 8;
const RETRY_AFTER: Duration = Duration::from_millis(4);
const RETRY_AT_MOST_US: u64 = 100_000;
const FIRST_PICTURE_WITHIN_US: u64 = 1_000_000;

struct DuplicatedPicture {
    texture: ID3D11Texture2D,
    timestamp_us: i64,
    polled_us: u64,
}

struct OpenReader {
    duplication: DisplayDuplication,
    waiting: WaitingPicture<DuplicatedPicture>,
    opened_us: u64,
    delivered: bool,
}

/// Desktop duplication, which stands in while a fullscreen exclusive app stalls Windows Graphics
/// Capture. While it is open, no other source delivers.
pub(super) struct SecondSource {
    origin: Instant,
    switch: SourceSwitch,
    reader: Option<OpenReader>,
    notice: StallNotice,
    seen_arrivals: u64,
    probed_us: u64,
    backlog_counted: bool,
    failures: FailureLog,
}

impl SecondSource {
    pub(super) fn new(runtime: &WgcRuntime) -> Self {
        Self {
            origin: Instant::now(),
            switch: SourceSwitch::new(),
            reader: None,
            notice: StallNotice::default(),
            seen_arrivals: runtime.frame_arrival_sequence.load(Ordering::Acquire),
            probed_us: 0,
            backlog_counted: false,
            failures: FailureLog::default(),
        }
    }

    fn now_us(&self) -> u64 {
        u64::try_from(self.origin.elapsed().as_micros()).unwrap_or(u64::MAX)
    }

    /// Observes the stall, then opens or closes the reader.
    pub(super) fn update(
        &mut self,
        runtime: &WgcRuntime,
        stall: &mut StallClock,
        kept: &mut KeptFrame<WgcNewestFrame>,
    ) {
        let now_us = self.now_us();
        let arrivals = runtime.frame_arrival_sequence.load(Ordering::Acquire);
        let primary_arrived = arrivals != self.seen_arrivals;
        self.seen_arrivals = arrivals;
        let probe_due =
            u128::from(now_us.saturating_sub(self.probed_us)) >= FRAME_STALL_POLL.as_micros();
        if self.reader.is_none() || primary_arrived || probe_due {
            self.probed_us = now_us;
            stall.observe(runtime);
        }
        if runtime.target().is_window() {
            return;
        }
        let stalled = stall.detector.reported() == Some(CaptureCondition::FullscreenExclusiveStall);
        match self.switch.step(SwitchInput {
            now_us,
            monitor_target: true,
            fullscreen_exclusive: stalled,
            stalled,
            primary_arrived,
        }) {
            SwitchAction::None => {}
            SwitchAction::OpenDuplication => self.open(runtime, kept),
            SwitchAction::CloseDuplication => {
                self.reader = None;
                // The first frame back may be the last one for a while, so it must not be paced out.
                *lock(&runtime.pacer) = FramePacer::new(runtime.frame_interval);
                log(if primary_arrived {
                    "back to Windows Graphics Capture, it delivers again"
                } else {
                    "back to Windows Graphics Capture, no app holds the display any more"
                });
            }
        }
        // A lost reader that may reopen at once did so above, so the notice waits for that try.
        let open_for_us = self
            .reader
            .as_ref()
            .map(|reader| self.now_us().saturating_sub(reader.opened_us));
        let delivered = self.reader.as_ref().is_some_and(|reader| reader.delivered);
        if let Some(transition) = self.notice.update(stalled, open_for_us, delivered) {
            runtime.report_stall(transition);
        }
    }

    fn open(&mut self, runtime: &WgcRuntime, kept: &mut KeptFrame<WgcNewestFrame>) {
        // Windows allows one reader per display and process.
        self.reader = None;
        let device = lock(&runtime.gpu).d3d_device();
        let opened = target_monitor(runtime.target()).and_then(|monitor| {
            DisplayDuplication::open(&device, monitor, runtime.capture_format())
        });
        match opened {
            Ok(duplication) => {
                self.switch.opened();
                release_kept_frame(runtime, kept);
                self.reader = Some(OpenReader {
                    duplication,
                    waiting: WaitingPicture::new(),
                    opened_us: self.now_us(),
                    delivered: false,
                });
                self.backlog_counted = false;
            }
            Err(error) => {
                self.switch.failed(self.now_us());
                self.failures
                    .report(format!("could not read the display directly: {error}"));
                recover_removed_device(runtime);
            }
        }
    }

    /// Drops an open reader. The switch decides when it may open again.
    pub(super) fn abandon(&mut self, reason: &str) {
        if let Some(reader) = self.reader.take() {
            let now_us = self.now_us();
            if reader.delivered {
                self.switch.lost_after_delivering(now_us);
            } else {
                self.switch.failed(now_us);
            }
            self.failures
                .report(format!("stopped reading the display directly: {reason}"));
        }
    }

    /// False when Windows Graphics Capture is the source.
    pub(super) fn deliver(
        &mut self,
        runtime: &Arc<WgcRuntime>,
        stamp: &mut MonotonicStamp,
    ) -> bool {
        if self.reader.is_none() {
            return false;
        }
        if let Err(reason) = self.deliver_next(runtime, stamp) {
            self.abandon(&reason);
            recover_removed_device(runtime);
        }
        true
    }

    fn deliver_next(
        &mut self,
        runtime: &Arc<WgcRuntime>,
        stamp: &mut MonotonicStamp,
    ) -> Result<(), String> {
        let origin = self.origin;
        let now_us = || u64::try_from(origin.elapsed().as_micros()).unwrap_or(u64::MAX);
        let Some(reader) = self.reader.as_mut() else {
            return Ok(());
        };
        // Windows holds on to the newest picture until it is polled, so a skip here loses nothing.
        if !lock(&runtime.gpu).admits_capture() {
            if !self.backlog_counted {
                runtime.note_dropped_frame(WgcDropReason::GpuBacklog);
                self.backlog_counted = true;
            }
            std::thread::sleep(RETRY_AFTER);
            return Ok(());
        }
        self.backlog_counted = false;
        if let Turn::Poll { timeout_ms } = reader.waiting.turn(now_us()) {
            let polled = reader.duplication.poll(timeout_ms)?;
            let polled_us = now_us();
            let newer = match polled {
                DuplicationPoll::Frame {
                    texture,
                    timestamp_us,
                } => {
                    saturating_add(&runtime.duplicated_counter, 1);
                    Some(DuplicatedPicture {
                        texture,
                        timestamp_us,
                        polled_us,
                    })
                }
                DuplicationPoll::Idle => None,
                DuplicationPoll::Lost => return Err("Windows ended the duplication".to_owned()),
            };
            if reader.waiting.polled(polled_us, newer) {
                runtime.note_dropped_frame(WgcDropReason::NewestWins);
            }
        }
        let Some(picture) = reader.waiting.picture.as_ref() else {
            return Ok(());
        };
        // A picture that had to wait is still what the screen shows, so it carries the later time.
        let waited_us = i64::try_from(now_us().saturating_sub(picture.polled_us)).unwrap_or(0);
        let timestamp_us = picture.timestamp_us.saturating_add(waited_us);
        match send_duplicated_picture(runtime, &picture.texture, timestamp_us, stamp) {
            DuplicatedPictureOutcome::Delivered => {
                // Logged here and not on opening, as an open duplication may still fail to read.
                if !reader.delivered {
                    log(
                        "reading the display directly, a fullscreen exclusive app stalled Windows Graphics Capture",
                    );
                    self.failures.delivered();
                }
                reader.delivered = true;
                reader.waiting.sent();
            }
            DuplicatedPictureOutcome::Dropped => reader.waiting.sent(),
            DuplicatedPictureOutcome::Refused => std::thread::sleep(RETRY_AFTER),
            DuplicatedPictureOutcome::Failed(reason) => return Err(reason),
        }
        Ok(())
    }
}

/// Any other duplication failure leaves the share as it is without duplication.
fn recover_removed_device(runtime: &WgcRuntime) {
    if runtime.removed_gpu_detected() {
        runtime.request_device_recovery("the D3D11 device was removed during display duplication");
    }
}

fn log(message: &str) {
    eprintln!("fluxer-voice: screen share: {message}");
}

/// Retries go on for as long as the app holds the display, so a repeated failure is logged once.
#[derive(Default)]
struct FailureLog {
    last: Option<String>,
}

impl FailureLog {
    fn report(&mut self, message: String) {
        if self.is_new(&message) {
            log(&message);
            self.last = Some(message);
        }
    }

    fn is_new(&self, message: &str) -> bool {
        self.last.as_deref() != Some(message)
    }

    fn delivered(&mut self) {
        self.last = None;
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Turn {
    Poll { timeout_ms: u32 },
    Retry,
}

/// The polled picture until it is sent. A new picture overwrites its texture, so it goes first.
struct WaitingPicture<T> {
    picture: Option<T>,
    polled_us: u64,
}

impl<T> WaitingPicture<T> {
    fn new() -> Self {
        Self {
            picture: None,
            polled_us: 0,
        }
    }

    fn turn(&self, now_us: u64) -> Turn {
        if self.picture.is_none() {
            return Turn::Poll {
                timeout_ms: POLL_TIMEOUT_MS,
            };
        }
        if now_us.saturating_sub(self.polled_us) >= RETRY_AT_MOST_US {
            return Turn::Poll { timeout_ms: 0 };
        }
        Turn::Retry
    }

    /// True when a newer picture replaced one that was never sent.
    fn polled(&mut self, now_us: u64, newer: Option<T>) -> bool {
        self.polled_us = now_us;
        newer.is_some_and(|newer| self.picture.replace(newer).is_some())
    }

    fn sent(&mut self) {
        self.picture = None;
    }
}

/// Tells the user about a stall only while duplication doesn't cover it.
#[derive(Default)]
struct StallNotice {
    shown: bool,
}

impl StallNotice {
    fn update(
        &mut self,
        stalled: bool,
        open_for_us: Option<u64>,
        delivered: bool,
    ) -> Option<StallTransition> {
        if self.shown {
            if stalled && !delivered {
                return None;
            }
            self.shown = false;
            return Some(StallTransition::Cleared);
        }
        let covered =
            delivered || open_for_us.is_some_and(|open_us| open_us < FIRST_PICTURE_WITHIN_US);
        if !stalled || covered {
            return None;
        }
        self.shown = true;
        Some(StallTransition::Entered(
            CaptureCondition::FullscreenExclusiveStall,
        ))
    }
}

pub(super) fn frames_offered(arrived: u64, duplicated: u64) -> u64 {
    arrived.saturating_add(duplicated)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ENTERED: Option<StallTransition> = Some(StallTransition::Entered(
        CaptureCondition::FullscreenExclusiveStall,
    ));
    const CLEARED: Option<StallTransition> = Some(StallTransition::Cleared);

    fn waiting() -> WaitingPicture<&'static str> {
        let mut waiting = WaitingPicture::new();
        assert!(!waiting.polled(0, Some("first")));
        waiting
    }

    #[test]
    fn polls_when_nothing_waits() {
        let mut waiting = waiting();
        waiting.sent();
        assert_eq!(waiting.turn(1), Turn::Poll { timeout_ms: 8 });
    }

    #[test]
    fn a_refused_picture_goes_before_the_next_poll() {
        let waiting = waiting();
        assert_eq!(waiting.turn(4_000), Turn::Retry);
        assert_eq!(waiting.turn(99_999), Turn::Retry);
    }

    #[test]
    fn a_newer_picture_waits_at_most_100_ms() {
        let mut waiting = waiting();
        assert_eq!(waiting.turn(100_000), Turn::Poll { timeout_ms: 0 });
        assert!(waiting.polled(100_000, Some("second")));
        assert_eq!(waiting.picture, Some("second"));
        assert_eq!(waiting.turn(199_999), Turn::Retry);
    }

    #[test]
    fn a_still_screen_keeps_its_last_picture_until_it_is_sent() {
        let mut waiting = waiting();
        assert!(!waiting.polled(100_000, None));
        assert_eq!(waiting.picture, Some("first"));
        assert_eq!(waiting.turn(104_000), Turn::Retry);
        waiting.sent();
        assert_eq!(waiting.picture, None);
    }

    #[test]
    fn a_covered_stall_is_not_announced() {
        let mut notice = StallNotice::default();
        assert_eq!(notice.update(true, Some(0), false), None);
        assert_eq!(notice.update(true, Some(20_000), true), None);
        assert_eq!(notice.update(true, Some(9_000_000), true), None);
        assert_eq!(notice.update(false, None, false), None);
    }

    #[test]
    fn a_stall_is_announced_once_when_duplication_cannot_open() {
        let mut notice = StallNotice::default();
        assert_eq!(notice.update(true, None, false), ENTERED);
        assert_eq!(notice.update(true, None, false), None);
        assert_eq!(notice.update(false, None, false), CLEARED);
        assert_eq!(notice.update(false, None, false), None);
    }

    #[test]
    fn a_late_duplication_clears_the_notice_with_its_first_picture() {
        let mut notice = StallNotice::default();
        assert_eq!(notice.update(true, None, false), ENTERED);
        assert_eq!(notice.update(true, Some(0), false), None);
        assert_eq!(notice.update(true, Some(5), true), CLEARED);
    }

    #[test]
    fn an_open_duplication_without_a_picture_is_announced() {
        let mut notice = StallNotice::default();
        assert_eq!(notice.update(true, Some(999_999), false), None);
        assert_eq!(notice.update(true, Some(1_000_000), false), ENTERED);
    }

    #[test]
    fn a_quick_reopen_is_announced_only_when_it_fails() {
        for reopens in [true, false] {
            let mut switch = SourceSwitch::new();
            let mut notice = StallNotice::default();
            let stall_at = |now_us| SwitchInput {
                now_us,
                monitor_target: true,
                fullscreen_exclusive: true,
                stalled: true,
                primary_arrived: false,
            };
            assert_eq!(switch.step(stall_at(0)), SwitchAction::OpenDuplication);
            switch.opened();
            assert_eq!(notice.update(true, Some(0), true), None);
            switch.lost_after_delivering(500_000);
            assert_eq!(
                switch.step(stall_at(500_001)),
                SwitchAction::OpenDuplication
            );
            if reopens {
                switch.opened();
                assert_eq!(notice.update(true, Some(0), false), None);
            } else {
                switch.failed(500_002);
                assert_eq!(notice.update(true, None, false), ENTERED);
            }
        }
    }

    #[test]
    fn a_repeated_failure_is_logged_once() {
        let mut failures = FailureLog::default();
        assert!(failures.is_new("lost"));
        failures.report("lost".to_owned());
        assert!(!failures.is_new("lost"));
        assert!(failures.is_new("refused"));
        failures.report("refused".to_owned());
        assert!(!failures.is_new("refused"));
        failures.delivered();
        assert!(failures.is_new("refused"));
    }

    #[test]
    fn duplicated_pictures_count_as_offered() {
        assert_eq!(frames_offered(100, 0), 100);
        assert_eq!(frames_offered(100, 60), 160);
        assert_eq!(frames_offered(u64::MAX, 1), u64::MAX);
    }
}
