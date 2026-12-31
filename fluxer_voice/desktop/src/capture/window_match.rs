// SPDX-License-Identifier: AGPL-3.0-or-later

use std::time::{Duration, Instant};

pub const WINDOW_REACQUIRE_WINDOW: Duration = Duration::from_secs(2);
pub const WINDOW_REACQUIRE_POLL: Duration = Duration::from_millis(100);
pub const WINDOW_REACQUIRE_LIMIT: u32 = 32;
pub const WINDOW_CHECK_INTERVAL: Duration = Duration::from_millis(250);
/// Windows opened since the last look can't be told from ones opened after the close.
pub const LAST_SEEN_AGE_MAX: Duration = Duration::from_millis(500);

/// Programs that often have several windows, whose titles say little: File Explorer, Store apps, Firefox, Terminal, Notepad.
const MULTI_WINDOW_CLASSES: [&str; 5] = [
    "CabinetWClass",
    "ApplicationFrameWindow",
    "MozillaWindowClass",
    "CASCADIA_HOSTING_WINDOW_CLASS",
    "Notepad",
];
/// Chromium browsers and Electron apps.
const CHROMIUM_CLASS_PREFIX: &str = "Chrome_WidgetWin_";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowIdentity {
    pub process_id: u32,
    pub class_name: String,
}

impl WindowIdentity {
    /// Takes what the handle belongs to now. The process is 0 when the handle is gone.
    pub fn still_owns_handle(&self, process_id: u32, class_name: Option<&str>) -> bool {
        process_id == self.process_id && class_name.is_none_or(|name| name == self.class_name)
    }

    fn is_multi_window_program(&self) -> bool {
        self.class_name.starts_with(CHROMIUM_CLASS_PREFIX)
            || MULTI_WINDOW_CLASSES.contains(&self.class_name.as_str())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenWindow {
    pub handle: isize,
    pub class_name: Option<String>,
    pub visible: bool,
}

/// The last look at the shared window while it still existed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LastSeen {
    pub at: Instant,
    pub title: Option<String>,
    /// Every top-level window of its process at that time, hidden ones too.
    pub windows: Option<Vec<OpenWindow>>,
}

impl LastSeen {
    pub fn still_valid(self, now: Instant) -> Option<Self> {
        (now.saturating_duration_since(self.at) <= LAST_SEEN_AGE_MAX).then_some(self)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowCandidate {
    pub handle: isize,
    pub process_id: u32,
    pub class_name: String,
    pub title: Option<String>,
    pub visible: bool,
    pub cloaked: bool,
    pub minimized: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Replacement {
    Found(isize),
    NotYet,
    /// Following could show a window that nobody chose to share.
    Uncertain,
}

/// Two windows that open shortly after each other must count as two, so one look is not enough.
#[derive(Debug, Default)]
pub struct ReplacementConfirmation {
    candidate: Option<(isize, Instant)>,
}

impl ReplacementConfirmation {
    pub fn observe(&mut self, picked: Replacement, now: Instant) -> Replacement {
        let Replacement::Found(handle) = picked else {
            self.candidate = None;
            return picked;
        };
        match self.candidate {
            // The wait between two looks can be cut short.
            Some((seen, since)) if seen == handle => {
                if now.saturating_duration_since(since) >= WINDOW_REACQUIRE_POLL {
                    return picked;
                }
            }
            _ => self.candidate = Some((handle, now)),
        }
        Replacement::NotYet
    }
}

/// Only a window that is new and looks the same may continue a share. Otherwise closing one browser window would share
/// another one.
pub fn pick_replacement(
    identity: &WindowIdentity,
    last_seen: Option<&LastSeen>,
    previous: isize,
    candidates: &[WindowCandidate],
) -> Replacement {
    let Some(LastSeen {
        title: Some(title),
        windows: Some(earlier),
        ..
    }) = last_seen
    else {
        return Replacement::Uncertain;
    };
    let had_another_window = earlier.iter().any(|window| {
        window.handle != previous
            && window.visible
            && window
                .class_name
                .as_ref()
                .is_none_or(|name| *name == identity.class_name)
    });
    if title.trim().is_empty() || identity.is_multi_window_program() || had_another_window {
        return Replacement::Uncertain;
    }
    let mut matching = candidates.iter().filter(|candidate| {
        candidate.handle != previous
            && !earlier
                .iter()
                .any(|window| window.handle == candidate.handle)
            && candidate.process_id == identity.process_id
            && candidate.class_name == identity.class_name
            && candidate.title.as_ref() == Some(title)
            && candidate.visible
    });
    match (matching.next(), matching.next()) {
        (Some(_), Some(_)) => Replacement::Uncertain,
        (Some(only), None) if !only.cloaked => Replacement::Found(only.handle),
        _ => Replacement::NotYet,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHARED: isize = 10;
    const NEW: isize = 20;

    fn identity() -> WindowIdentity {
        WindowIdentity {
            process_id: 7,
            class_name: "game".to_owned(),
        }
    }

    fn open(handle: isize, class_name: &str, visible: bool) -> OpenWindow {
        OpenWindow {
            handle,
            class_name: Some(class_name.to_owned()),
            visible,
        }
    }

    fn last_seen() -> LastSeen {
        LastSeen {
            at: Instant::now(),
            title: Some("Holiday".to_owned()),
            windows: Some(vec![
                open(SHARED, "game", true),
                open(11, "game", false),
                open(12, "helper", true),
            ]),
        }
    }

    fn window(handle: isize) -> WindowCandidate {
        WindowCandidate {
            handle,
            process_id: 7,
            class_name: "game".to_owned(),
            title: Some("Holiday".to_owned()),
            visible: true,
            cloaked: false,
            minimized: false,
        }
    }

    fn pick(last_seen: &LastSeen, candidates: &[WindowCandidate]) -> Replacement {
        pick_replacement(&identity(), Some(last_seen), SHARED, candidates)
    }

    #[test]
    fn a_new_window_with_the_same_title_is_followed() {
        assert_eq!(
            pick(&last_seen(), &[window(11), window(NEW)]),
            Replacement::Found(NEW)
        );
        let minimized = WindowCandidate {
            minimized: true,
            ..window(NEW)
        };
        assert_eq!(pick(&last_seen(), &[minimized]), Replacement::Found(NEW));
    }

    #[test]
    fn a_window_that_was_already_open_is_never_followed() {
        assert_eq!(pick(&last_seen(), &[window(11)]), Replacement::NotYet);
    }

    #[test]
    fn the_handle_of_the_shared_window_is_never_followed() {
        let seen = LastSeen {
            windows: Some(Vec::new()),
            ..last_seen()
        };
        assert_eq!(pick(&seen, &[window(SHARED)]), Replacement::NotYet);
    }

    #[test]
    fn a_window_that_differs_is_never_followed() {
        let others = [
            WindowCandidate {
                title: Some("Bank".to_owned()),
                ..window(NEW)
            },
            WindowCandidate {
                title: None,
                ..window(NEW)
            },
            WindowCandidate {
                process_id: 8,
                ..window(NEW)
            },
            WindowCandidate {
                class_name: "dialog".to_owned(),
                ..window(NEW)
            },
            WindowCandidate {
                visible: false,
                ..window(NEW)
            },
            WindowCandidate {
                cloaked: true,
                ..window(NEW)
            },
        ];
        for other in others {
            assert_eq!(
                pick(&last_seen(), std::slice::from_ref(&other)),
                Replacement::NotYet,
                "{other:?}"
            );
        }
    }

    #[test]
    fn a_program_known_for_several_windows_is_never_followed() {
        for class_name in [
            "CabinetWClass",
            "ApplicationFrameWindow",
            "MozillaWindowClass",
            "CASCADIA_HOSTING_WINDOW_CLASS",
            "Notepad",
            "Chrome_WidgetWin_0",
            "Chrome_WidgetWin_1",
        ] {
            let shell = WindowIdentity {
                class_name: class_name.to_owned(),
                ..identity()
            };
            let candidate = WindowCandidate {
                class_name: class_name.to_owned(),
                ..window(NEW)
            };
            let seen = LastSeen {
                windows: Some(vec![open(SHARED, class_name, true)]),
                ..last_seen()
            };
            assert_eq!(
                pick_replacement(&shell, Some(&seen), SHARED, &[candidate]),
                Replacement::Uncertain,
                "{class_name}"
            );
        }
    }

    #[test]
    fn a_program_that_had_another_such_window_is_never_followed() {
        let unreadable = OpenWindow {
            class_name: None,
            ..open(13, "", true)
        };
        for another in [open(13, "game", true), unreadable] {
            let seen = LastSeen {
                windows: Some(vec![open(SHARED, "game", true), another]),
                ..last_seen()
            };
            assert_eq!(pick(&seen, &[window(NEW)]), Replacement::Uncertain);
        }
    }

    #[test]
    fn a_replacement_must_be_the_only_one_in_two_looks_in_a_row() {
        let start = Instant::now();
        let look = |number: u32| start + WINDOW_REACQUIRE_POLL * number;
        let found = Replacement::Found(NEW);

        let mut twice = ReplacementConfirmation::default();
        assert_eq!(twice.observe(found, look(0)), Replacement::NotYet);
        let too_soon = look(0) + Duration::from_millis(1);
        assert_eq!(twice.observe(found, too_soon), Replacement::NotYet);
        assert_eq!(twice.observe(found, look(1)), found);

        let mut joined = ReplacementConfirmation::default();
        assert_eq!(joined.observe(found, look(0)), Replacement::NotYet);
        let two = Replacement::Uncertain;
        assert_eq!(joined.observe(two, look(1)), two);

        let mut changing = ReplacementConfirmation::default();
        let other = Replacement::Found(21);
        assert_eq!(changing.observe(found, look(0)), Replacement::NotYet);
        assert_eq!(changing.observe(other, look(1)), Replacement::NotYet);
        assert_eq!(changing.observe(found, look(2)), Replacement::NotYet);
        assert_eq!(
            changing.observe(Replacement::NotYet, look(3)),
            Replacement::NotYet
        );
        assert_eq!(changing.observe(found, look(4)), Replacement::NotYet);
        assert_eq!(changing.observe(found, look(5)), found);
    }

    #[test]
    fn two_possible_windows_are_uncertain() {
        assert_eq!(
            pick(&last_seen(), &[window(NEW), window(21)]),
            Replacement::Uncertain
        );
        let elsewhere = WindowCandidate {
            cloaked: true,
            ..window(21)
        };
        assert_eq!(
            pick(&last_seen(), &[window(NEW), elsewhere]),
            Replacement::Uncertain
        );
    }

    #[test]
    fn a_shared_window_without_a_known_title_is_uncertain() {
        for title in [None, Some(String::new()), Some("  ".to_owned())] {
            let candidate = WindowCandidate {
                title: title.clone(),
                ..window(NEW)
            };
            let seen = LastSeen {
                title,
                ..last_seen()
            };
            assert_eq!(pick(&seen, &[candidate]), Replacement::Uncertain);
        }
    }

    #[test]
    fn without_a_list_of_earlier_windows_it_is_uncertain() {
        let seen = LastSeen {
            windows: None,
            ..last_seen()
        };
        assert_eq!(pick(&seen, &[window(NEW)]), Replacement::Uncertain);
        assert_eq!(
            pick_replacement(&identity(), None, SHARED, &[window(NEW)]),
            Replacement::Uncertain
        );
    }

    #[test]
    fn an_old_look_at_the_shared_window_is_not_used() {
        let seen = last_seen();
        let at = seen.at;
        assert!(
            seen.clone()
                .still_valid(at + WINDOW_CHECK_INTERVAL)
                .is_some()
        );
        assert!(seen.still_valid(at + Duration::from_millis(501)).is_none());
    }

    #[test]
    fn a_window_counts_as_closed_when_its_handle_is_gone_or_reused() {
        let shared = identity();
        assert!(shared.still_owns_handle(7, Some("game")));
        // The class can't be read, which is not a sign of a close.
        assert!(shared.still_owns_handle(7, None));
        assert!(!shared.still_owns_handle(0, None));
        assert!(!shared.still_owns_handle(8, Some("game")));
        assert!(!shared.still_owns_handle(7, Some("dialog")));
    }
}
