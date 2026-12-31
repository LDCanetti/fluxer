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
}

impl<M: CompletionMarker> GpuBacklog<M> {
    pub const LIMIT: usize = 2;
    pub const GIVE_UP_AFTER_US: u64 = 500_000;

    pub fn new() -> Self {
        Self {
            unfinished: VecDeque::with_capacity(Self::LIMIT),
        }
    }

    pub fn admits(&mut self, now_us: u64) -> bool {
        while let Some((marker, submitted_us)) = self.unfinished.front() {
            let stuck = now_us.saturating_sub(*submitted_us) >= Self::GIVE_UP_AFTER_US;
            if marker.finished() == Some(false) && !stuck {
                break;
            }
            self.unfinished.pop_front();
        }
        self.unfinished.len() < Self::LIMIT
    }

    pub fn submitted(&mut self, marker: M, now_us: u64) {
        self.unfinished.push_back((marker, now_us));
    }

    pub fn clear(&mut self) {
        self.unfinished.clear();
    }
}

impl<M: CompletionMarker> Default for GpuBacklog<M> {
    fn default() -> Self {
        Self::new()
    }
}

/// The newest skipped frame. The screen may never change again, so it goes out once there is room.
pub struct KeptFrame<F> {
    frame: Option<F>,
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
        Self { frame: None }
    }

    pub fn keep(&mut self, frame: F) {
        self.frame = Some(frame);
    }

    /// Hands the frame back when it may be dropped.
    pub fn refused(&mut self, frame: F, must_deliver: bool) -> Option<F> {
        if !must_deliver {
            return Some(frame);
        }
        self.keep(frame);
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
        if self.frame.is_none() || !admitted() {
            return NextFrame::default();
        }
        NextFrame {
            process: self.frame.take(),
            superseded: None,
            must_deliver: true,
        }
    }

    pub fn wait(&self, idle: Duration) -> Duration {
        if self.frame.is_some() {
            return idle.min(Self::RETRY_AFTER);
        }
        idle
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
        kept.keep("last picture");
        assert_eq!(kept.next(None, || false), NextFrame::default());
        let next = kept.next(None, || true);
        assert_eq!(next.process, Some("last picture"));
        assert_eq!(next.superseded, None);
        assert_eq!(kept.next(None, || true), NextFrame::default());
    }

    #[test]
    fn a_newer_frame_replaces_the_kept_one() {
        let mut kept = KeptFrame::new();
        kept.keep("older");
        let next = kept.next(Some("newer"), || false);
        assert_eq!(next.process, Some("newer"));
        assert_eq!(next.superseded, Some("older"));
        kept.keep("newer");
        assert_eq!(kept.next(None, || true).process, Some("newer"));
    }

    #[test]
    fn a_newer_frame_that_replaced_a_kept_one_is_itself_kept_when_refused() {
        let mut kept = KeptFrame::new();
        kept.keep("older");
        let next = kept.next(Some("newer"), || true);
        assert!(next.must_deliver);
        assert_eq!(kept.refused("newer", next.must_deliver), None);
        let retry = kept.next(None, || true);
        assert_eq!(retry.process, Some("newer"));
        assert!(retry.must_deliver);
    }

    #[test]
    fn the_obligation_ends_with_the_delivery() {
        let mut kept = KeptFrame::new();
        kept.keep("older");
        assert!(kept.next(Some("newer"), || true).must_deliver);
        let next = kept.next(Some("later"), || true);
        assert!(!next.must_deliver);
        assert_eq!(kept.refused("later", next.must_deliver), Some("later"));
        assert_eq!(kept.next(None, || true), NextFrame::default());
    }

    #[test]
    fn clear_drops_the_kept_frame() {
        let mut kept = KeptFrame::new();
        kept.keep("stale");
        assert_eq!(kept.clear(), Some("stale"));
        assert_eq!(kept.next(None, || true), NextFrame::default());
    }

    #[test]
    fn only_a_kept_frame_shortens_the_wait() {
        let idle = Duration::from_millis(250);
        let mut kept = KeptFrame::new();
        assert_eq!(kept.wait(idle), idle);
        kept.keep("last picture");
        assert_eq!(kept.wait(idle), Duration::from_millis(20));
        kept.clear();
        assert_eq!(kept.wait(idle), idle);
    }
}
