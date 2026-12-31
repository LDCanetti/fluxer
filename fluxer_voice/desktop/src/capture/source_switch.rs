// SPDX-License-Identifier: AGPL-3.0-or-later

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SwitchAction {
    None,
    OpenDuplication,
    CloseDuplication,
}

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

#[derive(Debug, Default, Clone, Copy)]
enum State {
    #[default]
    Closed,
    /// Asked to open, waiting for the answer.
    Opening,
    /// The need went before the answer came.
    Abandoned,
    Open,
    /// Opened after the need went, so it closes on the next step.
    Unwanted,
}

/// Decides when a second source takes over from a stalled Windows Graphics Capture.
#[derive(Debug, Default)]
pub struct SourceSwitch {
    state: State,
    retry_at_us: u64,
    quick_reopen_from_us: u64,
}

impl SourceSwitch {
    pub const RETRY_AFTER_US: u64 = 2_000_000;
    /// Since the last loss. The usual wait is part of it, so the reopened one must have lasted too.
    const QUICK_REOPEN_AFTER_US: u64 = 2 * Self::RETRY_AFTER_US;

    pub fn new() -> Self {
        Self::default()
    }

    pub fn step(&mut self, input: SwitchInput) -> SwitchAction {
        let still_needed =
            input.monitor_target && input.fullscreen_exclusive && !input.primary_arrived;
        match self.state {
            State::Unwanted => return self.close(),
            State::Open if !still_needed => return self.close(),
            State::Open => {}
            State::Opening if !still_needed => self.state = State::Abandoned,
            State::Opening => {}
            State::Closed | State::Abandoned => {
                if still_needed && input.stalled && input.now_us >= self.retry_at_us {
                    self.state = State::Opening;
                    return SwitchAction::OpenDuplication;
                }
            }
        }
        SwitchAction::None
    }

    pub fn opened(&mut self) {
        self.state = match self.state {
            State::Abandoned => State::Unwanted,
            _ => State::Open,
        };
    }

    /// Opening failed, or an open duplication was lost.
    pub fn failed(&mut self, now_us: u64) {
        self.state = State::Closed;
        self.retry_at_us = now_us.saturating_add(Self::RETRY_AFTER_US);
    }

    /// An open duplication that had delivered was lost, as when a game changes the display mode. It
    /// may reopen at once, unless the last loss was recent.
    pub fn lost_after_delivering(&mut self, now_us: u64) {
        self.failed(now_us);
        if now_us >= self.quick_reopen_from_us {
            self.retry_at_us = now_us;
        }
        self.quick_reopen_from_us = now_us.saturating_add(Self::QUICK_REOPEN_AFTER_US);
    }

    pub fn duplicating(&self) -> bool {
        matches!(self.state, State::Open | State::Unwanted)
    }

    fn close(&mut self) -> SwitchAction {
        self.state = State::Closed;
        SwitchAction::CloseDuplication
    }
}

/// Keeps timestamps strictly increasing across sources.
#[derive(Debug, Default)]
pub struct MonotonicStamp {
    last_us: Option<i64>,
}

impl MonotonicStamp {
    pub fn next(&mut self, timestamp_us: i64) -> i64 {
        let stamp = match self.last_us {
            Some(last_us) => timestamp_us.max(last_us.saturating_add(1)),
            None => timestamp_us,
        };
        self.last_us = Some(stamp);
        stamp
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stall_at(now_us: u64) -> SwitchInput {
        SwitchInput {
            now_us,
            monitor_target: true,
            fullscreen_exclusive: true,
            stalled: true,
            primary_arrived: false,
        }
    }

    fn left_exclusive_at(now_us: u64) -> SwitchInput {
        SwitchInput {
            fullscreen_exclusive: false,
            stalled: false,
            ..stall_at(now_us)
        }
    }

    fn primary_delivered_at(now_us: u64) -> SwitchInput {
        SwitchInput {
            stalled: false,
            primary_arrived: true,
            ..stall_at(now_us)
        }
    }

    fn quiet_at(now_us: u64) -> SwitchInput {
        SwitchInput {
            stalled: false,
            ..stall_at(now_us)
        }
    }

    fn requested() -> SourceSwitch {
        let mut switch = SourceSwitch::new();
        assert_eq!(switch.step(stall_at(0)), SwitchAction::OpenDuplication);
        switch
    }

    fn open() -> SourceSwitch {
        let mut switch = requested();
        switch.opened();
        switch
    }

    #[test]
    fn a_window_share_never_duplicates() {
        let mut switch = SourceSwitch::new();
        for now_us in [0, 1, 5_000_000] {
            let input = SwitchInput {
                monitor_target: false,
                ..stall_at(now_us)
            };
            assert_eq!(switch.step(input), SwitchAction::None);
        }
    }

    #[test]
    fn opens_when_an_exclusive_app_stalls_capture() {
        let mut switch = SourceSwitch::new();
        let not_exclusive = SwitchInput {
            fullscreen_exclusive: false,
            ..stall_at(0)
        };
        assert_eq!(switch.step(not_exclusive), SwitchAction::None);
        assert_eq!(switch.step(quiet_at(1)), SwitchAction::None);
        assert_eq!(switch.step(stall_at(2)), SwitchAction::OpenDuplication);
        assert!(!switch.duplicating());
        switch.opened();
        assert!(switch.duplicating());
    }

    #[test]
    fn asks_once_until_told() {
        let mut switch = requested();
        assert_eq!(switch.step(stall_at(1)), SwitchAction::None);
        assert_eq!(switch.step(stall_at(5_000_000)), SwitchAction::None);
    }

    #[test]
    fn stays_open_while_the_primary_is_quiet() {
        let mut switch = open();
        assert_eq!(switch.step(stall_at(1)), SwitchAction::None);
        assert_eq!(switch.step(quiet_at(2)), SwitchAction::None);
        assert!(switch.duplicating());
    }

    #[test]
    fn closes_when_the_app_leaves_exclusive_mode() {
        let mut switch = open();
        assert_eq!(
            switch.step(left_exclusive_at(1)),
            SwitchAction::CloseDuplication
        );
        assert!(!switch.duplicating());
        assert_eq!(switch.step(left_exclusive_at(2)), SwitchAction::None);
    }

    #[test]
    fn closes_when_the_primary_delivers() {
        let mut switch = open();
        assert_eq!(
            switch.step(primary_delivered_at(1)),
            SwitchAction::CloseDuplication
        );
        assert!(!switch.duplicating());
    }

    #[test]
    fn a_fresh_stall_reopens_at_once_after_a_close() {
        let mut switch = open();
        switch.step(primary_delivered_at(1));
        assert_eq!(switch.step(stall_at(2)), SwitchAction::OpenDuplication);
    }

    #[test]
    fn retries_after_two_seconds() {
        let mut switch = requested();
        switch.failed(0);
        assert_eq!(switch.step(stall_at(1_999_999)), SwitchAction::None);
        assert_eq!(
            switch.step(stall_at(2_000_000)),
            SwitchAction::OpenDuplication
        );
    }

    #[test]
    fn a_lost_duplication_waits_before_reopening() {
        let mut switch = open();
        switch.failed(7_000_000);
        assert!(!switch.duplicating());
        assert_eq!(switch.step(stall_at(8_999_999)), SwitchAction::None);
        assert_eq!(
            switch.step(stall_at(9_000_000)),
            SwitchAction::OpenDuplication
        );
    }

    #[test]
    fn a_duplication_that_delivered_reopens_at_once() {
        let mut switch = open();
        switch.lost_after_delivering(500_000);
        assert!(!switch.duplicating());
        assert_eq!(
            switch.step(stall_at(500_000)),
            SwitchAction::OpenDuplication
        );
    }

    #[test]
    fn a_quick_reopen_that_fails_is_followed_by_the_wait() {
        let mut switch = open();
        switch.lost_after_delivering(500_000);
        switch.step(stall_at(500_000));
        switch.failed(500_001);
        assert_eq!(switch.step(stall_at(2_500_000)), SwitchAction::None);
        assert_eq!(
            switch.step(stall_at(2_500_001)),
            SwitchAction::OpenDuplication
        );
    }

    #[test]
    fn a_quick_reopen_after_failed_opens_is_still_allowed() {
        let mut switch = requested();
        switch.failed(0);
        switch.step(stall_at(2_000_000));
        switch.opened();
        switch.lost_after_delivering(2_100_000);
        assert_eq!(
            switch.step(stall_at(2_100_000)),
            SwitchAction::OpenDuplication
        );
    }

    #[test]
    fn a_duplication_that_lasted_may_reopen_at_once_again() {
        let mut switch = open();
        switch.lost_after_delivering(500_000);
        switch.step(stall_at(500_000));
        switch.opened();
        switch.lost_after_delivering(9_000_000);
        assert_eq!(
            switch.step(stall_at(9_000_000)),
            SwitchAction::OpenDuplication
        );
    }

    /// Opens in the first minute when each one is lost, or fails, after `lasts_us`.
    fn opens_in_a_minute(lasts_us: u64, delivers: impl Fn(usize) -> bool) -> Vec<u64> {
        let mut switch = SourceSwitch::new();
        let mut opens = Vec::new();
        let mut lost_at = u64::MAX;
        for now_us in (0..60_000_000).step_by(10_000) {
            if now_us >= lost_at {
                lost_at = u64::MAX;
                if delivers(opens.len()) {
                    switch.lost_after_delivering(now_us);
                } else {
                    switch.failed(now_us);
                }
            }
            if switch.step(stall_at(now_us)) == SwitchAction::OpenDuplication {
                switch.opened();
                opens.push(now_us);
                lost_at = now_us + lasts_us;
            }
        }
        opens
    }

    #[test]
    fn no_loop_reopens_faster_than_the_wait() {
        for lasts_us in [10_000, 500_000, 1_900_000, 2_500_000] {
            for every in 1..=3 {
                let opens = opens_in_a_minute(lasts_us, |open| open % every == 0);
                assert!(opens.len() > 10);
                assert!(opens.windows(3).all(|o| o[2] - o[0] >= 2_000_000));
            }
        }
        // One quick reopen, then only the wait.
        let opens = opens_in_a_minute(10_000, |_| true);
        assert_eq!(opens[..4], [0, 10_000, 2_020_000, 4_030_000]);
    }

    #[test]
    fn leaving_exclusive_mode_keeps_the_retry_time() {
        let mut switch = requested();
        switch.failed(0);
        assert_eq!(switch.step(left_exclusive_at(1)), SwitchAction::None);
        assert_eq!(switch.step(stall_at(2)), SwitchAction::None);
        assert_eq!(
            switch.step(stall_at(2_000_000)),
            SwitchAction::OpenDuplication
        );
    }

    #[test]
    fn an_abandoned_request_does_not_block_the_next_stall() {
        for cancel in [left_exclusive_at(1), primary_delivered_at(1)] {
            let mut switch = requested();
            assert_eq!(switch.step(cancel), SwitchAction::None);
            assert_eq!(switch.step(stall_at(2)), SwitchAction::OpenDuplication);
        }
    }

    #[test]
    fn closes_a_duplication_opened_after_the_need_went() {
        for cancel in [left_exclusive_at(1), primary_delivered_at(1)] {
            let mut switch = requested();
            switch.step(cancel);
            switch.opened();
            assert!(switch.duplicating());
            assert_eq!(switch.step(quiet_at(2)), SwitchAction::CloseDuplication);
            assert!(!switch.duplicating());
        }
    }

    #[test]
    fn a_late_failure_still_waits_before_reopening() {
        let mut switch = requested();
        switch.step(left_exclusive_at(1));
        switch.failed(2);
        assert_eq!(switch.step(stall_at(3)), SwitchAction::None);
        assert_eq!(
            switch.step(stall_at(2_000_002)),
            SwitchAction::OpenDuplication
        );
    }

    #[test]
    fn stamps_never_go_back() {
        let mut stamp = MonotonicStamp::default();
        assert_eq!([10, 10, 5, 20].map(|t| stamp.next(t)), [10, 11, 12, 20]);
    }

    #[test]
    fn the_first_stamp_is_unchanged() {
        assert_eq!(MonotonicStamp::default().next(-5), -5);
    }
}
