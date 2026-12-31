// SPDX-License-Identifier: AGPL-3.0-or-later

use crate::capture::source_id::{DesktopSourceId, ScreenIdentity};
use crate::capture::stall::{ForegroundMode, ForegroundProbe};
use crate::capture::window_match::{
    LastSeen, OpenWindow, Replacement, WindowCandidate, WindowIdentity, pick_replacement,
};
use std::ffi::c_void;
use windows::Win32::Foundation::{HWND, LPARAM, POINT, RECT};
use windows::Win32::Graphics::Dwm::{DWMWA_CLOAKED, DwmGetWindowAttribute};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE, DXGI_ERROR_NOT_FOUND, IDXGIFactory1,
};
use windows::Win32::Graphics::Gdi::{
    EnumDisplayMonitors, HDC, HMONITOR, MONITOR_DEFAULTTONULL, MonitorFromPoint, MonitorFromWindow,
};
use windows::Win32::UI::Shell::{
    QUNS_BUSY, QUNS_PRESENTATION_MODE, QUNS_RUNNING_D3D_FULL_SCREEN, SHQueryUserNotificationState,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetClassNameW, GetForegroundWindow, GetShellWindow, GetWindowPlacement,
    GetWindowThreadProcessId, InternalGetWindowText, IsIconic, IsWindow, IsWindowVisible,
    WINDOWPLACEMENT,
};
use windows::core::BOOL;

const ADAPTER_LIMIT: u32 = 16;
const OUTPUT_LIMIT: u32 = 16;
const MONITOR_LIMIT: usize = 16;
const CLASS_NAME_CAPACITY: usize = 256;
const TITLE_CAPACITY: usize = 1024;
const PROCESS_WINDOW_LIMIT: usize = 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum WindowState {
    Normal,
    Minimized,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct ResolvedTarget {
    pub target: WgcTarget,
    pub window_state: WindowState,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum WgcTarget {
    Monitor(isize),
    Window(isize),
}

impl WgcTarget {
    pub(super) fn is_window(self) -> bool {
        matches!(self, Self::Window(_))
    }
}

pub(super) fn resolve(source_id: &str) -> Result<ResolvedTarget, String> {
    let monitor = |target| ResolvedTarget {
        target,
        window_state: WindowState::Normal,
    };
    match DesktopSourceId::parse(source_id).map_err(|error| error.to_string())? {
        DesktopSourceId::Window(raw) => resolve_window(raw),
        DesktopSourceId::Screen(ScreenIdentity::NativeHandle(raw)) => {
            resolve_monitor_handle(raw).map(monitor)
        }
        DesktopSourceId::Screen(ScreenIdentity::Ordinal(ordinal)) => {
            resolve_monitor_ordinal(ordinal).map(monitor)
        }
    }
}

fn resolve_window(raw: u64) -> Result<ResolvedTarget, String> {
    let raw =
        isize::try_from(raw).map_err(|_| format!("window handle {raw:#x} is out of range"))?;
    let window = HWND(raw as *mut c_void);
    if !unsafe { IsWindow(Some(window)) }.as_bool() {
        return Err(format!("window {raw:#x} no longer exists"));
    }
    let window_state = if window_minimized(raw) {
        WindowState::Minimized
    } else {
        WindowState::Normal
    };
    Ok(ResolvedTarget {
        target: WgcTarget::Window(raw),
        window_state,
    })
}

/// True when that is unknown.
pub(super) fn exists(target: WgcTarget) -> bool {
    match target {
        WgcTarget::Window(raw) => unsafe { IsWindow(Some(HWND(raw as *mut c_void))) }.as_bool(),
        WgcTarget::Monitor(raw) => match enumerate_monitors() {
            Ok(active) => active.iter().any(|monitor| monitor.0 as isize == raw),
            Err(_) => true,
        },
    }
}

pub(super) fn window_minimized(raw: isize) -> bool {
    unsafe { IsIconic(HWND(raw as *mut c_void)) }.as_bool()
}

pub(super) fn window_restored_size(raw: isize) -> Option<(i32, i32)> {
    let mut placement = WINDOWPLACEMENT {
        length: size_of::<WINDOWPLACEMENT>() as u32,
        ..Default::default()
    };
    unsafe { GetWindowPlacement(HWND(raw as *mut c_void), &mut placement) }.ok()?;
    let rect = placement.rcNormalPosition;
    Some((rect.right - rect.left, rect.bottom - rect.top))
}

fn window_class_name(window: HWND) -> Option<String> {
    let mut buffer = [0u16; CLASS_NAME_CAPACITY];
    let length = unsafe { GetClassNameW(window, &mut buffer) };
    let length = usize::try_from(length).ok().filter(|length| *length > 0)?;
    Some(String::from_utf16_lossy(
        &buffer[..length.min(CLASS_NAME_CAPACITY)],
    ))
}

/// None when it is empty, unreadable or too long to compare whole.
pub(super) fn window_title(raw: isize) -> Option<String> {
    let mut buffer = [0u16; TITLE_CAPACITY];
    // GetWindowText would wait for a window of this process to answer.
    let length = unsafe { InternalGetWindowText(HWND(raw as *mut c_void), &mut buffer) };
    let length = usize::try_from(length)
        .ok()
        .filter(|length| (1..TITLE_CAPACITY - 1).contains(length))?;
    String::from_utf16(&buffer[..length]).ok()
}

/// False when the window is gone or its handle now belongs to another one.
pub(super) fn is_same_window(raw: isize, identity: &WindowIdentity) -> bool {
    let window = HWND(raw as *mut c_void);
    identity.still_owns_handle(
        window_process_id(window),
        window_class_name(window).as_deref(),
    )
}

fn window_process_id(window: HWND) -> u32 {
    let mut process_id = 0u32;
    unsafe { GetWindowThreadProcessId(window, Some(&mut process_id as *mut u32)) };
    process_id
}

fn window_cloaked(window: HWND) -> bool {
    let mut cloaked = 0u32;
    let queried = unsafe {
        DwmGetWindowAttribute(
            window,
            DWMWA_CLOAKED,
            (&mut cloaked as *mut u32).cast(),
            size_of::<u32>() as u32,
        )
    };
    queried.is_ok() && cloaked != 0
}

pub(super) fn window_identity(raw: isize) -> Result<WindowIdentity, String> {
    let window = HWND(raw as *mut c_void);
    let process_id = window_process_id(window);
    if process_id == 0 {
        return Err(format!("window {raw:#x} has no owning process"));
    }
    let class_name =
        window_class_name(window).ok_or_else(|| format!("window {raw:#x} has no class name"))?;
    Ok(WindowIdentity {
        process_id,
        class_name,
    })
}

/// The top-level windows of a process, hidden ones too. None when the list may be incomplete.
fn process_windows(process_id: u32) -> Option<Vec<isize>> {
    struct Search {
        process_id: u32,
        windows: Vec<isize>,
    }

    unsafe extern "system" fn collect(window: HWND, param: LPARAM) -> BOOL {
        let search = unsafe { &mut *(param.0 as *mut Search) };
        if window_process_id(window) != search.process_id {
            return BOOL(1);
        }
        if search.windows.len() == PROCESS_WINDOW_LIMIT {
            return BOOL(0);
        }
        search.windows.push(window.0 as isize);
        BOOL(1)
    }

    let mut search = Search {
        process_id,
        windows: Vec::new(),
    };
    unsafe { EnumWindows(Some(collect), LPARAM(&mut search as *mut Search as isize)) }.ok()?;
    Some(search.windows)
}

/// What a look at the shared window records of the windows around it.
pub(super) fn open_windows(process_id: u32) -> Option<Vec<OpenWindow>> {
    let windows = process_windows(process_id)?.into_iter().map(|raw| {
        let window = HWND(raw as *mut c_void);
        OpenWindow {
            handle: raw,
            class_name: window_class_name(window),
            visible: unsafe { IsWindowVisible(window) }.as_bool(),
        }
    });
    Some(windows.collect())
}

pub(super) fn find_replacement_window(
    identity: &WindowIdentity,
    last_seen: Option<&LastSeen>,
    previous: isize,
) -> Replacement {
    let Some(windows) = process_windows(identity.process_id) else {
        return Replacement::NotYet;
    };
    let candidates: Vec<_> = windows
        .into_iter()
        .filter_map(|raw| {
            let window = HWND(raw as *mut c_void);
            Some(WindowCandidate {
                handle: raw,
                process_id: window_process_id(window),
                class_name: window_class_name(window)?,
                title: window_title(raw),
                visible: unsafe { IsWindowVisible(window) }.as_bool(),
                cloaked: window_cloaked(window),
                minimized: window_minimized(raw),
            })
        })
        .collect();
    pick_replacement(identity, last_seen, previous, &candidates)
}

pub(super) fn foreground_probe(monitor: HMONITOR) -> ForegroundProbe {
    let foreground = unsafe { GetForegroundWindow() };
    let on_target_monitor = !foreground.is_invalid()
        && foreground != unsafe { GetShellWindow() }
        && unsafe { MonitorFromWindow(foreground, MONITOR_DEFAULTTONULL) } == monitor;
    let mode = match unsafe { SHQueryUserNotificationState() } {
        Ok(QUNS_RUNNING_D3D_FULL_SCREEN) => ForegroundMode::D3dFullScreen,
        Ok(QUNS_PRESENTATION_MODE) => ForegroundMode::Presentation,
        Ok(QUNS_BUSY) => ForegroundMode::FullScreen,
        _ => ForegroundMode::Windowed,
    };
    ForegroundProbe {
        mode,
        on_target_monitor,
    }
}

/// The id of the screen at a physical point. It names the monitor itself, so its order among others does not matter.
pub fn screen_source_at(x: i32, y: i32) -> Option<String> {
    let monitor = unsafe { MonitorFromPoint(POINT { x, y }, MONITOR_DEFAULTTONULL) };
    (!monitor.is_invalid()).then(|| format!("screen:{:#x}:0", monitor.0 as usize))
}

fn resolve_monitor_handle(raw: u64) -> Result<WgcTarget, String> {
    let raw =
        isize::try_from(raw).map_err(|_| format!("monitor handle {raw:#x} is out of range"))?;
    let active = enumerate_monitors()?;
    if !active.iter().any(|monitor| monitor.0 as isize == raw) {
        return Err(format!("monitor {raw:#x} is no longer active"));
    }
    Ok(WgcTarget::Monitor(raw))
}

fn resolve_monitor_ordinal(ordinal: u64) -> Result<WgcTarget, String> {
    let factory = unsafe { CreateDXGIFactory1::<IDXGIFactory1>() }
        .map_err(|error| format!("CreateDXGIFactory1 for screen source mapping: {error}"))?;
    let mut attached = 0u64;
    for adapter_index in 0..ADAPTER_LIMIT {
        let adapter = match unsafe { factory.EnumAdapters1(adapter_index) } {
            Ok(adapter) => adapter,
            Err(error) if error.code() == DXGI_ERROR_NOT_FOUND => break,
            Err(error) => {
                return Err(format!(
                    "adapter enumeration failed at index {adapter_index}: {error}"
                ));
            }
        };
        let adapter_desc = unsafe { adapter.GetDesc1() }
            .map_err(|error| format!("adapter description failed: {error}"))?;
        if adapter_desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0 {
            continue;
        }
        for output_index in 0..OUTPUT_LIMIT {
            let output = match unsafe { adapter.EnumOutputs(output_index) } {
                Ok(output) => output,
                Err(error) if error.code() == DXGI_ERROR_NOT_FOUND => break,
                Err(error) => {
                    return Err(format!(
                        "output enumeration failed at index {output_index}: {error}"
                    ));
                }
            };
            let desc = unsafe { output.GetDesc() }
                .map_err(|error| format!("output description failed: {error}"))?;
            if !desc.AttachedToDesktop.as_bool() {
                continue;
            }
            if attached == ordinal {
                if desc.Monitor.is_invalid() {
                    return Err(format!("screen {ordinal} has no monitor handle"));
                }
                return Ok(WgcTarget::Monitor(desc.Monitor.0 as isize));
            }
            attached += 1;
        }
    }
    Err(format!(
        "screen {ordinal} is out of range, {attached} attached output(s) found"
    ))
}

fn enumerate_monitors() -> Result<Vec<HMONITOR>, String> {
    struct Enumeration {
        monitors: Vec<HMONITOR>,
        overflow: bool,
    }

    unsafe extern "system" fn collect(
        monitor: HMONITOR,
        _: HDC,
        _: *mut RECT,
        param: LPARAM,
    ) -> BOOL {
        let enumeration = unsafe { &mut *(param.0 as *mut Enumeration) };
        if enumeration.monitors.len() == MONITOR_LIMIT {
            enumeration.overflow = true;
            return BOOL(0);
        }
        enumeration.monitors.push(monitor);
        BOOL(1)
    }

    let mut enumeration = Enumeration {
        monitors: Vec::with_capacity(MONITOR_LIMIT),
        overflow: false,
    };
    let completed = unsafe {
        EnumDisplayMonitors(
            None,
            None,
            Some(collect),
            LPARAM(&mut enumeration as *mut Enumeration as isize),
        )
    };
    if enumeration.overflow {
        return Err(format!("more than {MONITOR_LIMIT} monitors are active"));
    }
    if !completed.as_bool() {
        return Err("EnumDisplayMonitors failed".to_owned());
    }
    Ok(enumeration.monitors)
}

#[cfg(test)]
mod tests {
    use super::{WgcTarget, enumerate_monitors, resolve, screen_source_at};
    use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MONITORINFO};

    #[test]
    fn a_point_names_the_screen_it_is_on() {
        for monitor in enumerate_monitors().expect("monitors") {
            let mut info = MONITORINFO {
                cbSize: size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            assert!(unsafe { GetMonitorInfoW(monitor, &mut info) }.as_bool());
            let area = info.rcMonitor;
            let id = screen_source_at(
                area.left.midpoint(area.right),
                area.top.midpoint(area.bottom),
            )
            .expect("a screen at its own middle");
            let target = resolve(&id).expect("the screen resolves").target;
            assert_eq!(target, WgcTarget::Monitor(monitor.0 as isize));
        }
        assert_eq!(screen_source_at(i32::MIN, i32::MIN), None);
    }
}
