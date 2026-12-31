// SPDX-License-Identifier: AGPL-3.0-or-later

use super::wgc::{WGC_OUTPUT_LIMIT, WgcCaptureFormat};
use windows::Win32::Foundation::{E_INVALIDARG, E_NOINTERFACE};
use windows::Win32::Graphics::Direct3D11::{
    D3D11_BIND_RENDER_TARGET, D3D11_BIND_SHADER_RESOURCE, D3D11_TEXTURE2D_DESC,
    D3D11_USAGE_DEFAULT, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_FORMAT, DXGI_MODE_ROTATION, DXGI_MODE_ROTATION_IDENTITY, DXGI_MODE_ROTATION_UNSPECIFIED,
    DXGI_SAMPLE_DESC,
};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_NOT_FOUND, DXGI_ERROR_UNSUPPORTED,
    DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO, IDXGIAdapter, IDXGIDevice, IDXGIFactory4,
    IDXGIOutput, IDXGIOutput1, IDXGIOutput5, IDXGIOutputDuplication,
};
use windows::Win32::Graphics::Gdi::HMONITOR;
use windows::Win32::System::Performance::QueryPerformanceFrequency;
use windows::core::{Error, Interface};

const MICROSECONDS_PER_SECOND: i128 = 1_000_000;

pub(super) enum DuplicationPoll {
    /// The texture is reused: the next poll overwrites it.
    Frame {
        texture: ID3D11Texture2D,
        timestamp_us: i64,
    },
    Idle,
    /// Drop the reader before opening another; Windows allows one per display and process.
    Lost,
}

pub(super) struct DisplayDuplication {
    duplication: IDXGIOutputDuplication,
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    format: DXGI_FORMAT,
    frequency: i64,
    picture: Option<OwnedPicture>,
}

struct OwnedPicture {
    texture: ID3D11Texture2D,
    width: u32,
    height: u32,
}

impl DisplayDuplication {
    pub(super) fn open(
        device: &ID3D11Device,
        monitor: HMONITOR,
        format: WgcCaptureFormat,
    ) -> Result<Self, String> {
        let output = monitor_output(device, monitor)?;
        let duplication = duplicate(&output, device, format)?;
        let desc = unsafe { duplication.GetDesc() };
        if !is_unrotated(desc.Rotation) {
            return Err(format!(
                "display duplication does not support rotation {}",
                desc.Rotation.0
            ));
        }
        let context = unsafe { device.GetImmediateContext() }
            .map_err(|error| format!("immediate context for display duplication: {error}"))?;
        Ok(Self {
            duplication,
            device: device.clone(),
            context,
            format: format.input_dxgi_format(),
            frequency: performance_frequency()?,
            picture: None,
        })
    }

    pub(super) fn poll(&mut self, timeout_ms: u32) -> Result<DuplicationPoll, String> {
        let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
        let mut resource = None;
        if let Err(error) = unsafe {
            self.duplication
                .AcquireNextFrame(timeout_ms, &mut info, &mut resource)
        } {
            return poll_failure("AcquireNextFrame", &error);
        }
        let held = HeldFrame(Some(self.duplication.clone()));
        let timestamp_us = qpc_to_us(info.LastPresentTime, self.frequency);
        let texture = if timestamp_us > 0 {
            let source = resource
                .as_ref()
                .ok_or("AcquireNextFrame returned no desktop picture")?
                .cast::<ID3D11Texture2D>()
                .map_err(|error| format!("duplicated desktop picture as a texture: {error}"))?;
            Some(self.copy_picture(&source)?)
        } else {
            None
        };
        drop(resource);
        if let Err(error) = held.release() {
            return poll_failure("ReleaseFrame", &error);
        }
        Ok(match texture {
            Some(texture) => DuplicationPoll::Frame {
                texture,
                timestamp_us,
            },
            None => DuplicationPoll::Idle,
        })
    }

    fn copy_picture(&mut self, source: &ID3D11Texture2D) -> Result<ID3D11Texture2D, String> {
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        unsafe { source.GetDesc(&mut desc) };
        if desc.Format != self.format {
            return Err(format!(
                "display duplication delivered format {} instead of {}",
                desc.Format.0, self.format.0
            ));
        }
        let texture = match &self.picture {
            Some(picture) if (picture.width, picture.height) == (desc.Width, desc.Height) => {
                picture.texture.clone()
            }
            _ => {
                self.picture = None;
                let texture =
                    create_picture_texture(&self.device, desc.Width, desc.Height, self.format)?;
                self.picture = Some(OwnedPicture {
                    texture: texture.clone(),
                    width: desc.Width,
                    height: desc.Height,
                });
                texture
            }
        };
        unsafe { self.context.CopyResource(&texture, source) };
        Ok(texture)
    }
}

struct HeldFrame(Option<IDXGIOutputDuplication>);

impl HeldFrame {
    fn release(mut self) -> windows::core::Result<()> {
        match self.0.take() {
            Some(duplication) => unsafe { duplication.ReleaseFrame() },
            None => Ok(()),
        }
    }
}

impl Drop for HeldFrame {
    fn drop(&mut self) {
        if let Some(duplication) = self.0.take() {
            // Only reached while another error is already being returned.
            let _ = unsafe { duplication.ReleaseFrame() };
        }
    }
}

fn monitor_output(device: &ID3D11Device, monitor: HMONITOR) -> Result<IDXGIOutput, String> {
    let device_adapter = device
        .cast::<IDXGIDevice>()
        .and_then(|device| unsafe { device.GetAdapter() })
        .and_then(|adapter| unsafe { adapter.GetDesc() })
        .map_err(|error| format!("adapter of the duplication device: {error}"))?;
    // A factory made before a display change can list outdated outputs, so ask a new one.
    let adapter = unsafe { CreateDXGIFactory1::<IDXGIFactory4>() }
        .and_then(|factory| unsafe {
            factory.EnumAdapterByLuid::<IDXGIAdapter>(device_adapter.AdapterLuid)
        })
        .map_err(|error| format!("current adapter for display duplication: {error}"))?;
    for output_index in 0..WGC_OUTPUT_LIMIT {
        let output = match unsafe { adapter.EnumOutputs(output_index) } {
            Ok(output) => output,
            Err(error) if error.code() == DXGI_ERROR_NOT_FOUND => break,
            Err(error) => {
                return Err(format!(
                    "duplication output enumeration failed at index {output_index}: {error}"
                ));
            }
        };
        let desc = unsafe { output.GetDesc() }
            .map_err(|error| format!("duplication output description failed: {error}"))?;
        if desc.Monitor == monitor {
            return Ok(output);
        }
    }
    Err("the capture device's adapter does not drive the shared display".to_owned())
}

fn duplicate(
    output: &IDXGIOutput,
    device: &ID3D11Device,
    format: WgcCaptureFormat,
) -> Result<IDXGIOutputDuplication, String> {
    let formats = [format.input_dxgi_format()];
    let error = match output
        .cast::<IDXGIOutput5>()
        .and_then(|output| unsafe { output.DuplicateOutput1(device, 0, &formats) })
    {
        Ok(duplication) => return Ok(duplication),
        Err(error) => error,
    };
    if format != WgcCaptureFormat::SdrBgra8 || !allows_plain_duplication(&error) {
        return Err(format!("DuplicateOutput1: {error}"));
    }
    output
        .cast::<IDXGIOutput1>()
        .and_then(|output| unsafe { output.DuplicateOutput(device) })
        .map_err(|fallback| format!("DuplicateOutput: {fallback}; DuplicateOutput1: {error}"))
}

fn create_picture_texture(
    device: &ID3D11Device,
    width: u32,
    height: u32,
    format: DXGI_FORMAT,
) -> Result<ID3D11Texture2D, String> {
    let desc = D3D11_TEXTURE2D_DESC {
        Width: width,
        Height: height,
        MipLevels: 1,
        ArraySize: 1,
        Format: format,
        SampleDesc: DXGI_SAMPLE_DESC {
            Count: 1,
            Quality: 0,
        },
        Usage: D3D11_USAGE_DEFAULT,
        BindFlags: (D3D11_BIND_SHADER_RESOURCE.0 | D3D11_BIND_RENDER_TARGET.0) as u32,
        CPUAccessFlags: 0,
        MiscFlags: 0,
    };
    let mut texture = None;
    unsafe { device.CreateTexture2D(&desc, None, Some(&mut texture)) }
        .map_err(|error| format!("CreateTexture2D for display duplication: {error}"))?;
    texture.ok_or_else(|| "the display duplication texture was not returned".to_owned())
}

fn performance_frequency() -> Result<i64, String> {
    let mut frequency = 0;
    unsafe { QueryPerformanceFrequency(&mut frequency) }
        .map_err(|error| format!("QueryPerformanceFrequency: {error}"))?;
    if frequency <= 0 {
        return Err("the performance counter frequency is not positive".to_owned());
    }
    Ok(frequency)
}

fn allows_plain_duplication(error: &Error) -> bool {
    [E_INVALIDARG, E_NOINTERFACE, DXGI_ERROR_UNSUPPORTED].contains(&error.code())
}

fn poll_failure(call: &str, error: &Error) -> Result<DuplicationPoll, String> {
    match error.code() {
        DXGI_ERROR_WAIT_TIMEOUT => Ok(DuplicationPoll::Idle),
        DXGI_ERROR_ACCESS_LOST => Ok(DuplicationPoll::Lost),
        _ => Err(format!("{call} for display duplication: {error}")),
    }
}

fn is_unrotated(rotation: DXGI_MODE_ROTATION) -> bool {
    matches!(
        rotation,
        DXGI_MODE_ROTATION_UNSPECIFIED | DXGI_MODE_ROTATION_IDENTITY
    )
}

fn qpc_to_us(ticks: i64, frequency: i64) -> i64 {
    assert!(frequency > 0);
    let microseconds = i128::from(ticks) * MICROSECONDS_PER_SECOND / i128::from(frequency);
    i64::try_from(microseconds).unwrap_or(i64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::Foundation::E_ACCESSDENIED;
    use windows::Win32::Graphics::Dxgi::Common::{
        DXGI_MODE_ROTATION_ROTATE90, DXGI_MODE_ROTATION_ROTATE180, DXGI_MODE_ROTATION_ROTATE270,
    };
    use windows::Win32::Graphics::Dxgi::{DXGI_ERROR_DEVICE_REMOVED, DXGI_ERROR_INVALID_CALL};

    #[test]
    fn counter_ticks_become_microseconds() {
        assert_eq!(qpc_to_us(10_000_000, 10_000_000), 1_000_000);
        assert_eq!(qpc_to_us(3_579_545, 3_579_545), 1_000_000);
        assert_eq!(qpc_to_us(0, 10_000_000), 0);
    }

    #[test]
    fn large_counter_values_do_not_overflow() {
        assert_eq!(qpc_to_us(i64::MAX / 2, 10_000_000), i64::MAX / 2 / 10);
        assert_eq!(qpc_to_us(i64::MAX, 1), i64::MAX);
    }

    #[test]
    fn an_unrotated_display_is_accepted() {
        assert!(is_unrotated(DXGI_MODE_ROTATION_IDENTITY));
        assert!(is_unrotated(DXGI_MODE_ROTATION_UNSPECIFIED));
    }

    #[test]
    fn a_rotated_display_is_refused() {
        assert!(!is_unrotated(DXGI_MODE_ROTATION_ROTATE90));
        assert!(!is_unrotated(DXGI_MODE_ROTATION_ROTATE180));
        assert!(!is_unrotated(DXGI_MODE_ROTATION_ROTATE270));
    }

    #[test]
    fn poll_failures_are_idle_lost_or_errors() {
        let poll = |code| poll_failure("call", &Error::from_hresult(code));
        assert!(matches!(
            poll(DXGI_ERROR_WAIT_TIMEOUT),
            Ok(DuplicationPoll::Idle)
        ));
        assert!(matches!(
            poll(DXGI_ERROR_ACCESS_LOST),
            Ok(DuplicationPoll::Lost)
        ));
        assert!(poll(DXGI_ERROR_DEVICE_REMOVED).is_err());
        assert!(poll(DXGI_ERROR_INVALID_CALL).is_err());
    }

    #[test]
    fn plain_duplication_is_tried_only_when_the_newer_call_is_unusable() {
        let allows = |code| allows_plain_duplication(&Error::from_hresult(code));
        assert!(allows(E_INVALIDARG));
        assert!(allows(E_NOINTERFACE));
        assert!(allows(DXGI_ERROR_UNSUPPORTED));
        assert!(!allows(E_ACCESSDENIED));
        assert!(!allows(DXGI_ERROR_DEVICE_REMOVED));
    }
}
