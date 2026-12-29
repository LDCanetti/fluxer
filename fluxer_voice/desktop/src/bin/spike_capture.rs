// SPDX-License-Identifier: AGPL-3.0-or-later

//! Throwaway spike: measures the native Windows capture on its own, and with the GPU encoder.

#[cfg(not(target_os = "windows"))]
fn main() {
    eprintln!("spike_capture only runs on Windows");
}

#[cfg(target_os = "windows")]
fn main() {
    if let Err(error) = spike::run() {
        eprintln!("spike_capture: {error}");
        std::process::exit(1);
    }
}

#[cfg(target_os = "windows")]
mod spike {
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    use fluxer_voice_client_core::VideoRtpCodec;
    use fluxer_voice_desktop::capture::events::{CaptureEventKind, CaptureEvents};
    use fluxer_voice_desktop::capture::win::{
        ScreenCaptureRequest, WindowsFrameSink, WindowsScreenCapture,
    };
    use fluxer_voice_desktop::video::encode::d3d11::D3d11Frame;
    use fluxer_voice_desktop::video::encode::gpu::GpuFrameSource;
    use fluxer_voice_desktop::video::encode::{
        EncodeInput, EncoderMode, OpenRequest, ScreenEncoder, candidates, open_screen_encoder,
    };
    use fluxer_voice_desktop::video::hw_probe::hardware_encoders;
    use fluxer_voice_desktop::video::lease::{D3d11Nv12Texture, FrameLease, FrameMailbox};
    use windows::Win32::Foundation::FILETIME;
    use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};

    const BITRATE_BPS: u32 = 6_000_000;

    struct Events;

    impl CaptureEvents for Events {
        fn on_capture_event(&self, kind: CaptureEventKind, message: &str) {
            eprintln!("event {}: {message}", kind.as_str());
        }
    }

    fn cpu_seconds() -> f64 {
        let ticks = |time: FILETIME| {
            (u64::from(time.dwHighDateTime) << 32 | u64::from(time.dwLowDateTime)) as f64 / 1e7
        };
        let mut created = FILETIME::default();
        let mut exited = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        unsafe {
            GetProcessTimes(
                GetCurrentProcess(),
                &mut created,
                &mut exited,
                &mut kernel,
                &mut user,
            )
        }
        .expect("a process can read its own times");
        ticks(kernel) + ticks(user)
    }

    fn percentile(sorted: &[f64], share: f64) -> f64 {
        if sorted.is_empty() {
            return f64::NAN;
        }
        sorted[((sorted.len() - 1) as f64 * share).round() as usize]
    }

    fn encode(
        encoder: &mut dyn ScreenEncoder,
        frame: &FrameLease<D3d11Nv12Texture>,
        bytes: &mut usize,
        units: &mut usize,
    ) -> Result<(), String> {
        let metadata = frame.metadata();
        let resource = frame.resource();
        let input = D3d11Frame {
            texture: resource.texture(),
            shared_handle: resource.shared_handle(),
            adapter_luid: metadata.adapter_luid,
            width: metadata.width,
            height: metadata.height,
            format: metadata.format,
        };
        let mut out = Vec::new();
        encoder
            .encode(
                EncodeInput::D3d11(&input),
                metadata.timestamp_us as u64,
                *units == 0 && *bytes == 0,
                &mut out,
            )
            .map_err(|error| format!("encode: {error:?}"))?;
        *units += out.len();
        *bytes += out.iter().map(|unit| unit.data.len()).sum::<usize>();
        Ok(())
    }

    pub fn run() -> Result<(), String> {
        let args: Vec<String> = std::env::args().skip(1).collect();
        let [source, fps, width, height, seconds, mode] = args.as_slice() else {
            return Err(
                "usage: spike_capture <source> <fps> <width> <height> <seconds> <capture|encode>"
                    .to_owned(),
            );
        };
        let number = |text: &String| {
            text.parse::<u32>()
                .map_err(|error| format!("{text}: {error}"))
        };
        let (fps, width, height) = (number(fps)?, number(width)?, number(height)?);
        let seconds = u64::from(number(seconds)?);
        let encoding = match mode.as_str() {
            "capture" => false,
            "encode" => true,
            other => return Err(format!("unknown mode {other}")),
        };

        let first = candidates(
            VideoRtpCodec::H264,
            hardware_encoders(),
            EncoderMode::Hardware,
            &[],
        )
        .first()
        .map(|candidate| candidate.backend);
        let mailbox = Arc::new(FrameMailbox::<D3d11Nv12Texture>::default());
        let sink: WindowsFrameSink = mailbox.clone();
        let mut capture = WindowsScreenCapture::start(
            ScreenCaptureRequest {
                source_id: source.clone(),
                frame_rate: fps,
                max_width: Some(width),
                max_height: Some(height),
                capture_cursor: true,
                request_borderless: true,
                // Without an encoder the engine converts to NV12 itself; with NVENC it passes BGRA.
                encoder: if std::env::var_os("SPIKE_NV12").is_some() {
                    None
                } else {
                    first
                },
            },
            sink,
            Arc::new(Events),
        )?;
        println!("started {:?}", capture.started());

        let mut encoder: Option<Box<dyn ScreenEncoder>> = None;
        let mut bytes = 0;
        let mut units = 0;
        let mut encode_ms = Vec::new();
        let mut gaps = Vec::new();
        let mut per_second = vec![0_u32; seconds as usize];
        let mut previous: Option<i64> = None;

        let warm_up = Instant::now();
        while warm_up.elapsed() < Duration::from_secs(2) {
            let Some(frame) = mailbox.take_newest(Duration::from_millis(50)) else {
                continue;
            };
            if encoding && encoder.is_none() {
                let metadata = frame.metadata();
                let opened = open_screen_encoder(
                    OpenRequest {
                        codec: VideoRtpCodec::H264,
                        mode: EncoderMode::Hardware,
                        width: metadata.width,
                        height: metadata.height,
                        frame_rate: fps,
                        bitrate_bps: BITRATE_BPS,
                        color: metadata.color,
                        gpu: GpuFrameSource::D3d11 {
                            adapter_luid: metadata.adapter_luid,
                            format: metadata.format,
                        },
                    },
                    hardware_encoders(),
                    &[],
                )
                .map_err(|error| format!("open encoder: {error:?}"))?;
                println!("encoder {} input {:?}", opened.name(), opened.gpu_input());
                encoder = Some(opened);
            }
            if let Some(encoder) = encoder.as_deref_mut() {
                encode(encoder, &frame, &mut bytes, &mut units)?;
            }
        }
        if encoding && encoder.is_none() {
            return Err("no frame arrived during the warm-up".to_owned());
        }

        let before = mailbox.counters();
        let (bytes_before, units_before) = (bytes, units);
        let cpu_before = cpu_seconds();
        let start = Instant::now();
        let length = Duration::from_secs(seconds);
        while start.elapsed() < length {
            let Some(frame) = mailbox.take_newest(Duration::from_millis(50)) else {
                continue;
            };
            let second = start.elapsed().as_secs() as usize;
            if let Some(count) = per_second.get_mut(second) {
                *count += 1;
            }
            let timestamp = frame.metadata().timestamp_us;
            if let Some(previous) = previous.replace(timestamp) {
                gaps.push((timestamp - previous) as f64 / 1000.0);
            }
            if let Some(encoder) = encoder.as_deref_mut() {
                let began = Instant::now();
                encode(encoder, &frame, &mut bytes, &mut units)?;
                encode_ms.push(began.elapsed().as_secs_f64() * 1000.0);
            }
        }
        let elapsed = start.elapsed().as_secs_f64();
        let cpu = cpu_seconds() - cpu_before;
        let after = mailbox.counters();

        let frames: u32 = per_second.iter().sum();
        gaps.sort_by(f64::total_cmp);
        encode_ms.sort_by(f64::total_cmp);
        println!(
            "frames {frames} in {elapsed:.1} s = {:.1} fps",
            f64::from(frames) / elapsed
        );
        println!("per second {per_second:?}");
        println!(
            "gap ms p5 {:.1} median {:.1} p95 {:.1} p99 {:.1} max {:.1}",
            percentile(&gaps, 0.05),
            percentile(&gaps, 0.5),
            percentile(&gaps, 0.95),
            percentile(&gaps, 0.99),
            percentile(&gaps, 1.0)
        );
        println!(
            "mailbox accepted {} replaced {} rejected {}",
            after.accepted - before.accepted,
            after.coalesced - before.coalesced,
            after.rejected - before.rejected
        );
        println!("cpu {:.2}% of one core", cpu / elapsed * 100.0);
        if encoding {
            println!(
                "encoded units {} {:.2} Mbps, encode call ms median {:.2} p95 {:.2}",
                units - units_before,
                (bytes - bytes_before) as f64 * 8.0 / elapsed / 1e6,
                percentile(&encode_ms, 0.5),
                percentile(&encode_ms, 0.95)
            );
        }
        println!("diagnostics {:?}", capture.diagnostics());
        mailbox.close();
        capture.stop()
    }
}
