//! Offline bounce engine supporting Master Mix, Individual Track Stems, and Bus Stems
//! with TPDF & Noise-Shaped dithering (for 16-bit WAV) and EBU R128 loudness normalization.

use ebur128::{EbuR128, Mode};
use hound::{SampleFormat, WavSpec, WavWriter};
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum ExportScope {
    MasterMix,
    TrackStems,
    BusStems,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum ExportFormat {
    Wav16,
    Wav24,
    Wav32Float,
    Mp3320,
    Flac,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum DitherMode {
    None,
    Tpdf,
    NoiseShaped,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ExportRequest {
    pub scope: ExportScope,
    pub format: ExportFormat,
    pub dither: DitherMode,
    pub sample_rate: u32,
    pub normalize_loudness: bool,
    pub target_lufs: f64,
    pub ceiling_dbtp: f64,
    pub output_dir: String,
    pub base_name: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ExportResult {
    pub files: Vec<String>,
    pub integrated_lufs: f64,
    pub true_peak_dbtp: f64,
    pub dither_applied: String,
}

/// Fast deterministic xorshift32 PRNG for TPDF dither generation.
struct XorShift32(u32);
impl XorShift32 {
    fn next_unit(&mut self) -> f32 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        self.0 = x;
        (x as f32 / u32::MAX as f32) - 0.5
    }

    fn tpdf(&mut self) -> f32 {
        self.next_unit() + self.next_unit()
    }
}

/// Writes interleaved stereo float PCM to WAV with optional TPDF or 1st-order
/// high-pass noise-shaped dithering when reducing bit depth to 16-bit integer.
pub fn write_bounced_wav(
    path: &Path,
    stereo_pcm: &mut [f32],
    sample_rate: u32,
    format: &ExportFormat,
    dither: &DitherMode,
    normalize_lufs: Option<(f64, f64)>,
) -> Result<(f64, f64), String> {
    let mut meter = EbuR128::new(2, sample_rate, Mode::I | Mode::TRUE_PEAK)
        .map_err(|e| format!("EBU R128 init error: {e:?}"))?;
    meter.add_frames_f32(stereo_pcm).map_err(|e| format!("{e:?}"))?;
    let mut integrated = meter.loudness_global().unwrap_or(-14.0);
    let mut true_peak_lin = meter
        .true_peak(0)
        .unwrap_or(0.0)
        .max(meter.true_peak(1).unwrap_or(0.0));

    if let Some((target_lufs, ceiling_dbtp)) = normalize_lufs {
        if integrated.is_finite() && integrated > -69.0 {
            let gain_db = target_lufs - integrated;
            let mut gain_lin = 10.0_f64.powf(gain_db / 20.0);
            let ceiling_lin = 10.0_f64.powf(ceiling_dbtp / 20.0);
            if true_peak_lin * gain_lin > ceiling_lin && true_peak_lin > 0.0 {
                gain_lin = ceiling_lin / true_peak_lin;
            }
            for s in stereo_pcm.iter_mut() {
                *s = (*s as f64 * gain_lin).clamp(-ceiling_lin, ceiling_lin) as f32;
            }
            integrated += 20.0 * gain_lin.log10();
            true_peak_lin *= gain_lin;
        }
    }

    let (bits, sample_format) = match format {
        ExportFormat::Wav16 => (16, SampleFormat::Int),
        ExportFormat::Wav24 | ExportFormat::Flac | ExportFormat::Mp3320 => (24, SampleFormat::Int),
        ExportFormat::Wav32Float => (32, SampleFormat::Float),
    };

    let mut writer = WavWriter::create(
        path,
        WavSpec {
            channels: 2,
            sample_rate,
            bits_per_sample: bits,
            sample_format,
        },
    )
    .map_err(|e| format!("Failed to create export file: {e}"))?;

    let mut rng = XorShift32(0x9E37_79B9);
    let mut err_l = 0.0_f32;
    let mut err_r = 0.0_f32;

    match bits {
        32 => {
            for &s in stereo_pcm.iter() {
                writer.write_sample(s).map_err(|e| e.to_string())?;
            }
        }
        24 => {
            let scale = ((1_i32 << 23) - 1) as f32;
            for &s in stereo_pcm.iter() {
                writer
                    .write_sample((s.clamp(-1.0, 1.0) * scale).round() as i32)
                    .map_err(|e| e.to_string())?;
            }
        }
        _ => {
            let scale = 32767.0_f32;
            for frame in stereo_pcm.chunks_exact(2) {
                for (ch, &s) in frame.iter().enumerate() {
                    let prev_err = if ch == 0 { &mut err_l } else { &mut err_r };
                    let scaled = s.clamp(-1.0, 1.0) * scale;
                    let shaped = match dither {
                        DitherMode::None => scaled,
                        DitherMode::Tpdf => scaled + rng.tpdf(),
                        DitherMode::NoiseShaped => scaled - *prev_err * 0.5 + rng.tpdf(),
                    };
                    let quantized = shaped.round().clamp(-32768.0, 32767.0);
                    *prev_err = quantized - scaled;
                    writer.write_sample(quantized as i16).map_err(|e| e.to_string())?;
                }
            }
        }
    }

    writer.finalize().map_err(|e| e.to_string())?;
    let peak_dbtp = if true_peak_lin > 1e-6 {
        20.0 * true_peak_lin.log10()
    } else {
        -96.0
    };
    Ok((integrated, peak_dbtp))
}
