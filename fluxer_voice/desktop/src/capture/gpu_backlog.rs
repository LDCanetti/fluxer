// SPDX-License-Identifier: AGPL-3.0-or-later

use std::collections::VecDeque;
use std::time::Duration;

pub trait CompletionMarker {
    /// None when the device can't say, which counts as finished.
    fn finished(&self) -> Option<bool>;
}

/// Submitted capture work the graphics card has not finished, oldest first.
pub struct GpuBacklog<M> {
    unfinished: VecDeque<(M, u64)>,
    refused: bool,
    give_ups: u32,
    switched_off: bool,
}

impl<M: CompletionMarker> GpuBacklog<M> {
    pub const LIMIT: usize = 2;
    pub const GIVE_UP_AFTER_US: u64 = 500_000;
    /// In a row, before the markers count as useless on this device.
    pub const GIVE_UPS_MAX: u32 = 3;

    pub fn new() -> Self {
        Self {
            unfinished: VecDeque::with_capacity(Self::LIMIT),
            refused: false,
            give_ups: 0,
            switched_off: false,
        }
    }

    pub fn admits(&mut self, now_us: u64) -> bool {
        if self.switched_off {
            return true;
        }
        // Every marker is polled each time, as some drivers need several polls to report one.
        let mut finished = 0;
        for (index, (marker, _)) in self.unfinished.iter().enumerate() {
            if marker.finished() != Some(false) {
                // One queue runs in order, so everything before it is finished too.
                finished = index + 1;
            }
        }
        if finished > 0 {
            self.unfinished.drain(..finished);
            self.give_ups = 0;
        }
        self.give_up_on_stuck_work(now_us);
        let admitted = self.unfinished.len() < Self::LIMIT;
        self.refused = !admitted;
        admitted
    }

    fn give_up_on_stuck_work(&mut self, now_us: u64) {
        let before = self.unfinished.len();
        self.unfinished.retain(|(_, submitted_us)| {
            now_us.saturating_sub(*submitted_us) < Self::GIVE_UP_AFTER_US
        });
        // On a slow screen a marker gets old without being polled, which says nothing about it.
        if self.unfinished.len() == before || !self.refused {
            return;
        }
        self.give_ups += 1;
        if self.give_ups >= Self::GIVE_UPS_MAX {
            self.switched_off = true;
            self.unfinished.clear();
        }
    }

    pub fn submitted(&mut self, marker: M, now_us: u64) {
        if !self.switched_off {
            self.unfinished.push_back((marker, now_us));
        }
    }

    /// The markers never report, so nothing is held back until `clear`.
    pub fn switched_off(&self) -> bool {
        self.switched_off
    }

    /// For a rebuilt device, which starts with a clean record.
    pub fn clear(&mut self) {
        *self = Self::new();
    }
}

impl<M: CompletionMarker> Default for GpuBacklog<M> {
    fn default() -> Self {
        Self::new()
    }
}

/// Soon, because asking again is cheap and some drivers need several polls.
pub const BACKLOG_RETRY_AFTER: Duration = Duration::from_millis(4);

/// Why a frame was not sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    Backlog,
    Pacing,
    OutputBackpressure,
}

impl Refusal {
    /// Only pacing may drop a frame, as another one was sent just before it.
    fn must_deliver(self) -> bool {
        !matches!(self, Self::Pacing)
    }
}

/// The newest skipped frame. The screen may never change again, so it goes out once there is room.
pub struct KeptFrame<F> {
    frame: Option<F>,
    refusal: Refusal,
}

#[derive(Debug, PartialEq, Eq)]
pub struct NextFrame<F> {
    pub process: Option<F>,
    /// Release it before processing, so the capture source has its buffer back.
    pub superseded: Option<F>,
    /// Set for a kept frame and for the one that replaces it, as either may be the last picture.
    pub must_deliver: bool,
}

impl<F> Default for NextFrame<F> {
    fn default() -> Self {
        Self {
            process: None,
            superseded: None,
            must_deliver: false,
        }
    }
}

impl<F> KeptFrame<F> {
    pub const RETRY_AFTER: Duration = Duration::from_millis(20);

    pub fn new() -> Self {
        Self {
            frame: None,
            refusal: Refusal::Backlog,
        }
    }

    fn keep(&mut self, frame: F, refusal: Refusal) {
        self.frame = Some(frame);
        self.refusal = refusal;
    }

    /// Hands the frame back when it may be dropped.
    pub fn refused(&mut self, frame: F, refusal: Refusal, must_deliver: bool) -> Option<F> {
        if !must_deliver && !refusal.must_deliver() {
            return Some(frame);
        }
        self.keep(frame, refusal);
        None
    }

    pub fn next(&mut self, newer: Option<F>, admitted: impl FnOnce() -> bool) -> NextFrame<F> {
        if newer.is_some() {
            return NextFrame {
                process: newer,
                must_deliver: self.frame.is_some(),
                superseded: self.frame.take(),
            };
        }
        if self.frame.is_none() {
            return NextFrame::default();
        }
        if !admitted() {
            self.refusal = Refusal::Backlog;
            return NextFrame::default();
        }
        NextFrame {
            process: self.frame.take(),
            superseded: None,
            must_deliver: true,
        }
    }

    pub fn wait(&self, idle: Duration) -> Duration {
        if self.frame.is_none() {
            return idle;
        }
        idle.min(match self.refusal {
            Refusal::Backlog => BACKLOG_RETRY_AFTER,
            // Asking the output again repeats a copy.
            Refusal::Pacing | Refusal::OutputBackpressure => Self::RETRY_AFTER,
        })
    }

    pub fn clear(&mut self) -> Option<F> {
        self.frame.take()
    }
}

impl<F> Default for KeptFrame<F> {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::rc::Rc;

    #[derive(Clone)]
    struct FakeMarker(Rc<Cell<Option<bool>>>);

    impl FakeMarker {
        fn new(state: Option<bool>) -> Self {
            Self(Rc::new(Cell::new(state)))
        }

        fn unfinished() -> Self {
            Self::new(Some(false))
        }
    }

    impl CompletionMarker for FakeMarker {
        fn finished(&self) -> Option<bool> {
            self.0.get()
        }
    }

    fn backlog_of(markers: &[&FakeMarker]) -> GpuBacklog<FakeMarker> {
        let mut backlog = GpuBacklog::new();
        for marker in markers {
            backlog.submitted((*marker).clone(), 0);
        }
        backlog
    }

    #[test]
    fn admits_until_two_are_unfinished() {
        let mut backlog = GpuBacklog::new();
        assert!(backlog.admits(0));
        backlog.submitted(FakeMarker::unfinished(), 0);
        assert!(backlog.admits(1));
        backlog.submitted(FakeMarker::unfinished(), 1);
        assert!(!backlog.admits(2));
    }

    #[test]
    fn admits_again_when_the_oldest_finishes() {
        let oldest = FakeMarker::unfinished();
        let mut backlog = backlog_of(&[&oldest, &FakeMarker::unfinished()]);
        assert!(!backlog.admits(1));
        oldest.0.set(Some(true));
        assert!(backlog.admits(2));
    }

    #[test]
    fn an_unanswerable_marker_counts_as_finished() {
        let mut backlog = backlog_of(&[&FakeMarker::new(None), &FakeMarker::new(None)]);
        assert!(backlog.admits(1));
    }

    #[test]
    fn gives_up_on_stuck_work() {
        let mut backlog = backlog_of(&[&FakeMarker::unfinished(), &FakeMarker::unfinished()]);
        assert!(!backlog.admits(499_999));
        assert!(backlog.admits(500_000));
        assert!(backlog.unfinished.is_empty());
    }

    #[test]
    fn clear_forgets_everything() {
        let mut backlog = backlog_of(&[&FakeMarker::unfinished(), &FakeMarker::unfinished()]);
        backlog.clear();
        assert!(backlog.admits(1));
    }

    #[test]
    fn a_kept_frame_is_retried_when_admitted() {
        let mut kept = KeptFrame::new();
        kept.keep("last picture", Refusal::Backlog);
        assert_eq!(kept.next(None, || false), NextFrame::default());
        let next = kept.next(None, || true);
        assert_eq!(next.process, Some("last picture"));
        assert_eq!(next.superseded, None);
        assert_eq!(kept.next(None, || true), NextFrame::default());
    }

    #[test]
    fn a_newer_frame_replaces_the_kept_one() {
        let mut kept = KeptFrame::new();
        kept.keep("older", Refusal::Backlog);
        let next = kept.next(Some("newer"), || false);
        assert_eq!(next.process, Some("newer"));
        assert_eq!(next.superseded, Some("older"));
        kept.keep("newer", Refusal::Backlog);
        assert_eq!(kept.next(None, || true).process, Some("newer"));
    }

    #[test]
    fn a_newer_frame_that_replaced_a_kept_one_is_itself_kept_when_refused() {
        let mut kept = KeptFrame::new();
        kept.keep("older", Refusal::Backlog);
        let next = kept.next(Some("newer"), || true);
        assert!(next.must_deliver);
        assert_eq!(
            kept.refused("newer", Refusal::Pacing, next.must_deliver),
            None
        );
        let retry = kept.next(None, || true);
        assert_eq!(retry.process, Some("newer"));
        assert!(retry.must_deliver);
    }

    #[test]
    fn a_frame_refused_for_output_backpressure_is_kept_and_retried() {
        let mut kept = KeptFrame::new();
        let first = kept.next(Some("last picture"), || true);
        assert!(!first.must_deliver);
        for _ in 0..3 {
            assert_eq!(
                kept.refused("last picture", Refusal::OutputBackpressure, false),
                None
            );
            assert_eq!(
                kept.wait(Duration::from_millis(250)),
                Duration::from_millis(20)
            );
            let retry = kept.next(None, || true);
            assert_eq!(retry.process, Some("last picture"));
            assert!(retry.must_deliver);
        }
        assert_eq!(kept.next(None, || true), NextFrame::default());
    }

    #[test]
    fn a_frame_kept_for_backpressure_gives_its_buffer_back() {
        let mut kept = KeptFrame::new();
        assert_eq!(
            kept.refused("older", Refusal::OutputBackpressure, false),
            None
        );
        let next = kept.next(Some("newer"), || true);
        assert_eq!(next.superseded, Some("older"));
        assert!(next.must_deliver);
        assert_eq!(
            kept.refused("newer", Refusal::OutputBackpressure, true),
            None
        );
        assert_eq!(kept.clear(), Some("newer"));
        assert_eq!(kept.clear(), None);
    }

    #[test]
    fn a_plainly_paced_out_frame_is_dropped() {
        let mut kept = KeptFrame::new();
        assert_eq!(kept.refused("extra", Refusal::Pacing, false), Some("extra"));
        assert_eq!(kept.next(None, || true), NextFrame::default());
    }

    #[test]
    fn the_obligation_ends_with_the_delivery() {
        let mut kept = KeptFrame::new();
        kept.keep("older", Refusal::Backlog);
        assert!(kept.next(Some("newer"), || true).must_deliver);
        let next = kept.next(Some("later"), || true);
        assert!(!next.must_deliver);
        assert_eq!(
            kept.refused("later", Refusal::Pacing, next.must_deliver),
            Some("later")
        );
        assert_eq!(kept.next(None, || true), NextFrame::default());
    }

    #[test]
    fn clear_drops_the_kept_frame() {
        let mut kept = KeptFrame::new();
        kept.keep("stale", Refusal::Backlog);
        assert_eq!(kept.clear(), Some("stale"));
        assert_eq!(kept.next(None, || true), NextFrame::default());
    }

    #[test]
    fn only_a_kept_frame_shortens_the_wait() {
        let idle = Duration::from_millis(250);
        let mut kept = KeptFrame::new();
        assert_eq!(kept.wait(idle), idle);
        kept.keep("last picture", Refusal::Backlog);
        assert_eq!(kept.wait(idle), Duration::from_millis(4));
        kept.clear();
        assert_eq!(kept.wait(idle), idle);
    }

    #[test]
    fn work_behind_a_finished_marker_is_finished_too() {
        let newest = FakeMarker::unfinished();
        let mut backlog = backlog_of(&[&FakeMarker::unfinished(), &newest]);
        assert!(!backlog.admits(1));
        newest.0.set(Some(true));
        assert!(backlog.admits(2));
        assert!(backlog.unfinished.is_empty());
    }

    /// Refuses until the first submission is given up on, then again until the next.
    fn give_up(backlog: &mut GpuBacklog<FakeMarker>, from_us: u64) {
        while backlog.unfinished.len() < 2 {
            backlog.submitted(FakeMarker::unfinished(), from_us);
        }
        assert!(!backlog.admits(from_us + 499_999));
        assert!(backlog.admits(from_us + 500_000));
    }

    #[test]
    fn stops_checking_after_three_give_ups_in_a_row() {
        let mut backlog = GpuBacklog::new();
        give_up(&mut backlog, 0);
        give_up(&mut backlog, 1_000_000);
        assert!(!backlog.switched_off());
        give_up(&mut backlog, 2_000_000);
        assert!(backlog.switched_off());
        for _ in 0..5 {
            backlog.submitted(FakeMarker::unfinished(), 3_000_000);
        }
        assert!(backlog.admits(3_000_001));
        assert!(backlog.unfinished.is_empty());
    }

    #[test]
    fn a_finished_marker_restarts_the_count() {
        let mut backlog = GpuBacklog::new();
        give_up(&mut backlog, 0);
        give_up(&mut backlog, 1_000_000);
        backlog.submitted(FakeMarker::new(Some(true)), 2_000_000);
        assert!(backlog.admits(2_000_001));
        give_up(&mut backlog, 3_000_000);
        give_up(&mut backlog, 4_000_000);
        assert!(!backlog.switched_off());
    }

    #[test]
    fn a_slow_screen_does_not_stop_the_check() {
        let mut backlog = GpuBacklog::new();
        for second in 0..10 {
            assert!(backlog.admits(second * 1_000_000));
            backlog.submitted(FakeMarker::unfinished(), second * 1_000_000);
        }
        assert!(!backlog.switched_off());
    }

    #[test]
    fn clear_starts_checking_again() {
        let mut backlog = GpuBacklog::new();
        for round in 0..3 {
            give_up(&mut backlog, round * 1_000_000);
        }
        assert!(backlog.switched_off());
        backlog.clear();
        assert!(!backlog.switched_off());
        give_up(&mut backlog, 3_000_000);
        give_up(&mut backlog, 4_000_000);
        assert!(!backlog.switched_off());
    }

    /// Reports finished on its n-th poll, or never.
    struct PolledMarker {
        polls_left: Cell<Option<u32>>,
    }

    impl CompletionMarker for PolledMarker {
        fn finished(&self) -> Option<bool> {
            let left = self.polls_left.get()?.saturating_sub(1);
            self.polls_left.set(Some(left));
            Some(left == 0)
        }
    }

    const FRAME_US: u64 = 16_667;

    /// The capture loop on an idle card at 60 fps: each delivered frame and how late it was.
    fn deliveries(polls_needed: u32, frames: u64) -> (Vec<(u64, u64)>, GpuBacklog<PolledMarker>) {
        let mut backlog = GpuBacklog::new();
        let mut kept = KeptFrame::new();
        let mut delivered = Vec::new();
        let (mut now_us, mut arrived) = (0, 0);
        while now_us < frames * FRAME_US {
            let newer = (now_us == arrived * FRAME_US).then_some(arrived);
            arrived += u64::from(newer.is_some());
            let next = kept.next(newer, || backlog.admits(now_us));
            if let Some(frame) = next.process {
                if backlog.admits(now_us) {
                    delivered.push((frame, now_us - frame * FRAME_US));
                    let marker = PolledMarker {
                        polls_left: Cell::new(Some(polls_needed)),
                    };
                    backlog.submitted(marker, now_us);
                } else {
                    kept.refused(frame, Refusal::Backlog, next.must_deliver);
                }
            }
            let wait = kept.wait(Duration::from_millis(250)).as_micros() as u64;
            now_us = (now_us + wait).min(arrived * FRAME_US);
        }
        (delivered, backlog)
    }

    #[test]
    fn a_driver_that_needs_several_polls_keeps_the_full_rate() {
        for polls_needed in 1..=5 {
            let (delivered, backlog) = deliveries(polls_needed, 300);
            let frames: Vec<u64> = delivered.iter().map(|(frame, _)| *frame).collect();
            assert_eq!(frames, (0..300).collect::<Vec<_>>(), "{polls_needed} polls");
            assert!(delivered.iter().all(|(_, late_us)| *late_us <= 12_000));
            assert!(!backlog.switched_off());
        }
    }

    #[test]
    fn a_marker_that_never_finishes_ends_at_the_full_rate() {
        let (delivered, backlog) = deliveries(u32::MAX, 300);
        assert!(backlog.switched_off());
        let last: Vec<_> = delivered.iter().rev().take(180).rev().copied().collect();
        assert_eq!(last, (120..300).map(|f| (f, 0)).collect::<Vec<_>>());
    }

    #[test]
    fn only_a_backlog_is_asked_again_soon() {
        let idle = Duration::from_millis(250);
        let mut kept = KeptFrame::new();
        for refusal in [Refusal::Pacing, Refusal::OutputBackpressure] {
            assert_eq!(kept.refused("last picture", refusal, true), None);
            assert_eq!(kept.wait(idle), Duration::from_millis(20));
        }
        // Now it waits for the backlog.
        assert_eq!(kept.next(None, || false), NextFrame::default());
        assert_eq!(kept.wait(idle), Duration::from_millis(4));
    }
}
