// SPDX-License-Identifier: AGPL-3.0-or-later

//! Throwaway spike: hands captured textures to Electron, one shared handle per frame.

use std::collections::HashMap;
use std::os::windows::io::AsRawHandle;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::Duration;

use napi::Status;
use napi::bindgen_prelude::{Function, Result, Unknown};
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;

use crate::capture::events::{CaptureEventKind, CaptureEvents};
use crate::capture::win::{ScreenCaptureRequest, WindowsFrameSink, WindowsScreenCapture};
use crate::video::lease::{D3d11Nv12Texture, FrameLease, FrameMailbox};

const FRAMES_HELD_MAX: usize = 3;

type FrameCallback =
    ThreadsafeFunction<SpikeFrame, Unknown<'static>, SpikeFrame, Status, false, true, 0>;

#[napi(object, object_from_js = false)]
pub struct SpikeFrame {
    pub id: u32,
    pub nt_handle: i64,
    pub width: u32,
    pub height: u32,
    pub timestamp_us: i64,
}

struct Events;

impl CaptureEvents for Events {
    fn on_capture_event(&self, kind: CaptureEventKind, message: &str) {
        eprintln!("spike capture {}: {message}", kind.as_str());
    }
}

struct Shared {
    held: Mutex<HashMap<u32, FrameLease<D3d11Nv12Texture>>>,
    dropped: AtomicU32,
    stop: AtomicBool,
}

#[napi]
pub struct SpikeCapture {
    capture: Option<WindowsScreenCapture>,
    mailbox: Arc<FrameMailbox<D3d11Nv12Texture>>,
    shared: Arc<Shared>,
    worker: Option<JoinHandle<()>>,
}

#[napi]
impl SpikeCapture {
    #[napi(constructor)]
    pub fn new(
        source_id: String,
        fps: u32,
        width: u32,
        height: u32,
        callback: Function<'_, SpikeFrame, Unknown<'static>>,
    ) -> Result<Self> {
        let callback: FrameCallback = callback
            .build_threadsafe_function::<SpikeFrame>()
            .weak::<true>()
            .build_callback(|context| Ok(context.value))?;
        let mailbox = Arc::new(FrameMailbox::<D3d11Nv12Texture>::default());
        let sink: WindowsFrameSink = mailbox.clone();
        let capture = WindowsScreenCapture::start(
            ScreenCaptureRequest {
                source_id,
                frame_rate: fps,
                max_width: Some(width),
                max_height: Some(height),
                capture_cursor: true,
                request_borderless: true,
                encoder: None,
            },
            sink,
            Arc::new(Events),
        )
        .map_err(napi::Error::from_reason)?;
        let shared = Arc::new(Shared {
            held: Mutex::new(HashMap::new()),
            dropped: AtomicU32::new(0),
            stop: AtomicBool::new(false),
        });
        let worker = {
            let mailbox = Arc::clone(&mailbox);
            let shared = Arc::clone(&shared);
            std::thread::spawn(move || forward(&mailbox, &shared, &callback))
        };
        Ok(Self {
            capture: Some(capture),
            mailbox,
            shared,
            worker: Some(worker),
        })
    }

    #[napi]
    pub fn release(&self, id: u32) {
        let released = self
            .shared
            .held
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&id);
        drop(released);
    }

    #[napi]
    pub fn dropped(&self) -> u32 {
        self.shared.dropped.load(Ordering::Relaxed)
    }

    #[napi]
    pub fn stop(&mut self) -> Result<()> {
        self.shared.stop.store(true, Ordering::Release);
        self.mailbox.close();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
        self.shared
            .held
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clear();
        match self.capture.take() {
            Some(mut capture) => capture.stop().map_err(napi::Error::from_reason),
            None => Ok(()),
        }
    }
}

fn forward(mailbox: &FrameMailbox<D3d11Nv12Texture>, shared: &Shared, callback: &FrameCallback) {
    let mut id = 0_u32;
    while !shared.stop.load(Ordering::Acquire) {
        let Some(lease) = mailbox.take_newest(Duration::from_millis(50)) else {
            continue;
        };
        id = id.wrapping_add(1);
        let metadata = *lease.metadata();
        let frame = SpikeFrame {
            id,
            nt_handle: lease.resource().shared_handle().as_raw_handle() as i64,
            width: metadata.width,
            height: metadata.height,
            timestamp_us: metadata.timestamp_us,
        };
        {
            let mut held = shared.held.lock().unwrap_or_else(PoisonError::into_inner);
            if held.len() >= FRAMES_HELD_MAX {
                shared.dropped.fetch_add(1, Ordering::Relaxed);
                continue;
            }
            held.insert(id, lease);
        }
        callback.call(frame, ThreadsafeFunctionCallMode::NonBlocking);
    }
}
