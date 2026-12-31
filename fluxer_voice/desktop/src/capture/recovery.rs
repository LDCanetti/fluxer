// SPDX-License-Identifier: AGPL-3.0-or-later

use std::time::{Duration, Instant};

pub const DEVICE_RECOVERY_ATTEMPTS_MAX: u32 = 3;
/// Before each attempt, as a driver that resets can take a second to come back.
pub const DEVICE_RECOVERY_WAITS: [Duration; DEVICE_RECOVERY_ATTEMPTS_MAX as usize] = [
    Duration::ZERO,
    Duration::from_millis(250),
    Duration::from_secs(1),
];
/// Of pictures without a long gap, after which the device counts as healthy.
pub const DEVICE_RECOVERY_REFUND_AFTER: Duration = Duration::from_secs(60);
pub const DEVICE_RECOVERY_REFUND_GAP_MAX: Duration = Duration::from_secs(2);
pub const OUTPUT_REPAIR_ATTEMPTS_MAX: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeviceRecoveryDecision {
    Rebuild {
        attempt: u32,
        wait: Duration,
        message: String,
    },
    Stop {
        message: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceRecoverySnapshot {
    pub consecutive_attempts: u32,
    pub last_failure: String,
}

#[derive(Debug, Default)]
pub struct DeviceRecoveryTracker {
    consecutive_attempts: u32,
    last_failure: Option<String>,
    delivering: Option<Delivering>,
}

#[derive(Debug, Clone, Copy)]
struct Delivering {
    since: Instant,
    last: Instant,
}

impl DeviceRecoveryTracker {
    pub fn observe_failure(&mut self, failure: &str) -> DeviceRecoveryDecision {
        assert!(!failure.is_empty());
        assert!(self.consecutive_attempts <= DEVICE_RECOVERY_ATTEMPTS_MAX);
        self.last_failure = Some(failure.to_owned());
        self.delivering = None;
        if self.consecutive_attempts >= DEVICE_RECOVERY_ATTEMPTS_MAX {
            return DeviceRecoveryDecision::Stop {
                message: format!(
                    "device recovery exhausted after {DEVICE_RECOVERY_ATTEMPTS_MAX} in-place rebuild attempts: {failure}"
                ),
            };
        }
        self.consecutive_attempts += 1;
        DeviceRecoveryDecision::Rebuild {
            attempt: self.consecutive_attempts,
            wait: DEVICE_RECOVERY_WAITS[self.consecutive_attempts as usize - 1],
            message: format!(
                "device recovery attempt {}/{DEVICE_RECOVERY_ATTEMPTS_MAX} requested: {failure}",
                self.consecutive_attempts
            ),
        }
    }

    /// From any source. Only a long run of pictures gives the attempts back.
    pub fn picture_delivered(&mut self, now: Instant) {
        if self.consecutive_attempts == 0 {
            return;
        }
        let since = self
            .delivering
            .filter(|run| now.duration_since(run.last) <= DEVICE_RECOVERY_REFUND_GAP_MAX)
            .map_or(now, |run| run.since);
        self.delivering = Some(Delivering { since, last: now });
        if now.duration_since(since) >= DEVICE_RECOVERY_REFUND_AFTER {
            self.record_success();
        }
    }

    /// Pictures may have given the attempts back already.
    pub fn record_success(&mut self) {
        self.consecutive_attempts = 0;
        self.delivering = None;
    }

    pub fn snapshot(&self) -> DeviceRecoverySnapshot {
        assert!(self.consecutive_attempts <= DEVICE_RECOVERY_ATTEMPTS_MAX);
        if self.consecutive_attempts > 0 {
            assert!(self.last_failure.is_some());
        }
        DeviceRecoverySnapshot {
            consecutive_attempts: self.consecutive_attempts,
            last_failure: self.last_failure.clone().unwrap_or_default(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputRepairDecision {
    Rebuild { attempt: u32 },
    Exhausted,
}

#[derive(Debug, Default)]
pub struct OutputRepairBudget {
    attempts: u32,
}

impl OutputRepairBudget {
    pub fn admit(&mut self) -> OutputRepairDecision {
        assert!(self.attempts <= OUTPUT_REPAIR_ATTEMPTS_MAX);
        if self.attempts == OUTPUT_REPAIR_ATTEMPTS_MAX {
            return OutputRepairDecision::Exhausted;
        }
        self.attempts += 1;
        OutputRepairDecision::Rebuild {
            attempt: self.attempts,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn after_one_failure() -> DeviceRecoveryTracker {
        let mut tracker = DeviceRecoveryTracker::default();
        tracker.observe_failure("lost");
        tracker
    }

    /// One picture every 100 ms.
    fn deliver(tracker: &mut DeviceRecoveryTracker, from: Instant, lasts: Duration) -> Instant {
        let mut now = from;
        while now < from + lasts {
            tracker.picture_delivered(now);
            now += Duration::from_millis(100);
        }
        tracker.picture_delivered(now);
        now
    }

    fn attempts(tracker: &DeviceRecoveryTracker) -> u32 {
        tracker.snapshot().consecutive_attempts
    }

    #[test]
    fn attempts_are_spaced_and_then_end() {
        let mut tracker = DeviceRecoveryTracker::default();
        let mut waits = Vec::new();
        while let DeviceRecoveryDecision::Rebuild { wait, .. } = tracker.observe_failure("lost") {
            waits.push(wait.as_millis());
        }
        assert_eq!(waits, [0, 250, 1_000]);
    }

    #[test]
    fn a_minute_of_pictures_refunds_the_attempts() {
        let mut tracker = after_one_failure();
        let start = Instant::now();
        let last = deliver(&mut tracker, start, Duration::from_secs(59));
        assert_eq!(attempts(&tracker), 1);
        deliver(&mut tracker, last, Duration::from_secs(1));
        assert_eq!(attempts(&tracker), 0);
    }

    #[test]
    fn a_gap_or_a_failure_starts_the_minute_over() {
        let start = Instant::now();
        let mut tracker = after_one_failure();
        let last = deliver(&mut tracker, start, Duration::from_secs(50));
        let last = deliver(
            &mut tracker,
            last + Duration::from_secs(3),
            Duration::from_secs(50),
        );
        assert_eq!(attempts(&tracker), 1);
        tracker.observe_failure("lost again");
        deliver(&mut tracker, last, Duration::from_secs(50));
        assert_eq!(attempts(&tracker), 2);
    }

    #[test]
    fn two_far_apart_pictures_refund_nothing() {
        let mut tracker = after_one_failure();
        let start = Instant::now();
        tracker.picture_delivered(start);
        tracker.picture_delivered(start + Duration::from_secs(600));
        assert_eq!(attempts(&tracker), 1);
    }

    #[test]
    fn a_success_after_a_refund_is_harmless() {
        let mut tracker = after_one_failure();
        deliver(&mut tracker, Instant::now(), Duration::from_secs(60));
        tracker.record_success();
        assert_eq!(attempts(&tracker), 0);
    }
}
