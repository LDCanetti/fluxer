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
}

impl SourceSwitch {
    pub const RETRY_AFTER_US: u64 = 2_000_000;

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
