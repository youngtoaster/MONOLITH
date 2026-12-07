//! Native Rust BPM & Musical Key detector:
//! - Multi-band `rustfft` spectral flux + harmonic comb autocorrelation & parabolic interpolation (65–185 BPM).
//! - 4096-pt chromagram pitch-class energy profile + Krumhansl-Kessler Major/Minor key correlation.

use rustfft::{num_complex::Complex, FftPlanner};
use serde::{Deserialize, Serialize};
use std::path::Path;

pub const KEY_NAMES: [&str; 12] = [
    "C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B",
];

// Krumhansl-Kessler empirical pitch-class stability profiles
const MAJOR_PROFILE: [f64; 12] = [
    6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88,
];
const MINOR_PROFILE: [f64; 12] = [
    6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17,
];

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BpmAnalysisResult {
    pub detected_bpm: f64,
    pub half_time_bpm: f64,
    pub double_time_bpm: f64,
    pub confidence: f64,
    pub onset_peaks_count: usize,
    pub duration_seconds: f64,
    pub detected_key_root: String,
    pub detected_key_scale: String,
    pub key_confidence: f64,
    pub alt_key_root: String,
    pub alt_key_scale: String,
}

#[derive(Clone, Debug)]
pub struct KeyDetectionResult {
    pub root: String,
    pub scale: String,
    pub confidence: f64,
    pub alt_root: String,
    pub alt_scale: String,
}

const FFT_SIZE: usize = 1024;
const HOP_SIZE: usize = 512;

/// Reads a WAV file via `hound` and estimates both tempo (BPM) and musical key.
pub fn analyze_wav_bpm(path: &Path) -> Result<BpmAnalysisResult, String> {
    let mut reader = hound::WavReader::open(path).map_err(|e| format!("Failed to open WAV: {e}"))?;
    let spec = reader.spec();
    let channels = spec.channels.max(1) as usize;
    let sample_rate = spec.sample_rate as f64;

    let mono: Vec<f32> = match spec.sample_format {
        hound::SampleFormat::Float => {
            let samples: Vec<f32> = reader.samples::<f32>().filter_map(Result::ok).collect();
            downmix_mono(&samples, channels)
        }
        hound::SampleFormat::Int => {
            let bits = spec.bits_per_sample.clamp(8, 32);
            let scale = 1.0 / ((1_i64 << (bits - 1)) as f32);
            let samples: Vec<f32> = reader
                .samples::<i32>()
                .filter_map(Result::ok)
                .map(|s| s as f32 * scale)
                .collect();
            downmix_mono(&samples, channels)
        }
    };

    Ok(analyze_pcm_bpm(&mono, sample_rate))
}

fn downmix_mono(interleaved: &[f32], channels: usize) -> Vec<f32> {
    let frames = interleaved.len() / channels;
    let mut mono = Vec::with_capacity(frames);
    for f in 0..frames {
        let mut acc = 0.0_f32;
        for c in 0..channels {
            acc += interleaved[f * channels + c];
        }
        mono.push(acc / channels as f32);
    }
    mono
}

fn representative_slice(mono: &[f32], sample_rate: f64, max_seconds: f64) -> &[f32] {
    let max_samples = (sample_rate * max_seconds).round() as usize;
    if mono.len() <= max_samples || max_samples == 0 {
        mono
    } else {
        // Sample from 15% into the track when long, avoiding slow fades or tags at very start
        let start = ((mono.len() - max_samples) / 4).min(mono.len() - max_samples);
        &mono[start..start + max_samples]
    }
}

fn pearson_correlation(a: &[f64; 12], b: &[f64; 12]) -> f64 {
    let mean_a = a.iter().sum::<f64>() / 12.0;
    let mean_b = b.iter().sum::<f64>() / 12.0;
    let mut num = 0.0_f64;
    let mut den_a = 0.0_f64;
    let mut den_b = 0.0_f64;
    for i in 0..12 {
        let da = a[i] - mean_a;
        let db = b[i] - mean_b;
        num += da * db;
        den_a += da * da;
        den_b += db * db;
    }
    let denom = (den_a * den_b).sqrt();
    if denom > 1.0e-12 {
        num / denom
    } else {
        0.0
    }
}

/// Computes an 8192-pt spectral-peak interpolated chromagram and estimates Major/Minor key via Krumhansl-Kessler profiles.
pub fn analyze_pcm_key(mono: &[f32], sample_rate: f64) -> KeyDetectionResult {
    const KEY_FFT: usize = 8192;
    const KEY_HOP: usize = 4096;

    let slice = representative_slice(mono, sample_rate, 75.0);
    if slice.len() < KEY_FFT || sample_rate < 8_000.0 {
        return KeyDetectionResult {
            root: "C".to_string(),
            scale: "Minor".to_string(),
            confidence: 0.0,
            alt_root: "D#".to_string(),
            alt_scale: "Major".to_string(),
        };
    }

    let rms = (slice.iter().map(|&s| (s * s) as f64).sum::<f64>() / slice.len() as f64).sqrt();
    if rms < 1.0e-5 {
        return KeyDetectionResult {
            root: "C".to_string(),
            scale: "Minor".to_string(),
            confidence: 0.0,
            alt_root: "D#".to_string(),
            alt_scale: "Major".to_string(),
        };
    }

    let mut planner = FftPlanner::<f32>::new();
    let fft = planner.plan_fft_forward(KEY_FFT);
    let hann: Vec<f32> = (0..KEY_FFT)
        .map(|i| 0.5 * (1.0 - (std::f32::consts::TAU * i as f32 / (KEY_FFT - 1) as f32).cos()))
        .collect();

    let bin_hz = sample_rate / KEY_FFT as f64;
    let min_bin = ((65.0 / bin_hz).ceil() as usize).max(2);
    let max_bin = ((3_520.0 / bin_hz).floor() as usize).min(KEY_FFT / 2 - 2);

    let mut chroma = [0.0_f64; 12];
    let mut mag = vec![0.0_f64; KEY_FFT / 2];
    let mut buf = vec![Complex::new(0.0_f32, 0.0_f32); KEY_FFT];
    let num_frames = (slice.len() - KEY_FFT) / KEY_HOP + 1;

    for frame in 0..num_frames {
        let start = frame * KEY_HOP;
        for i in 0..KEY_FFT {
            buf[i] = Complex::new(slice[start + i] * hann[i], 0.0);
        }
        fft.process(&mut buf);

        for b in min_bin.saturating_sub(1)..=(max_bin + 1).min(KEY_FFT / 2 - 1) {
            mag[b] = buf[b].norm() as f64;
        }

        // Compute noise floor so drum bursts / broadband percussion don't smear tonal bins
        let mut mag_sum = 0.0_f64;
        let bin_span = (max_bin - min_bin + 1).max(1);
        for b in min_bin..=max_bin {
            mag_sum += mag[b];
        }
        let noise_floor = (mag_sum / bin_span as f64) * 1.4;

        let mut frame_chroma = [0.0_f64; 12];
        for b in min_bin..=max_bin {
            let m = mag[b];
            // Parabolic spectral peak picking: ignores drum broadband smears & locates exact partial pitch
            if m <= noise_floor || m < mag[b - 1] || m < mag[b + 1] {
                continue;
            }
            let y0 = mag[b - 1];
            let y1 = m;
            let y2 = mag[b + 1];
            let denom = y0 - 2.0 * y1 + y2;
            let delta = if denom.abs() > 1.0e-12 {
                (0.5 * (y0 - y2) / denom).clamp(-0.5, 0.5)
            } else {
                0.0
            };
            let freq = (b as f64 + delta) * bin_hz;
            if freq < 65.0 || freq > 3_520.0 {
                continue;
            }
            let midi = 69.0 + 12.0 * (freq / 440.0).log2();
            let pc_float = midi.rem_euclid(12.0);
            let pc0 = (pc_float.floor() as usize) % 12;
            let pc1 = (pc0 + 1) % 12;
            let frac = pc_float - pc_float.floor();
            // Harmonic fundamental + chord register weighting (C2–C6)
            let reg_w = if (95.0..=1_200.0).contains(&freq) {
                1.3
            } else {
                0.8
            };
            let energy = y1 * reg_w;
            frame_chroma[pc0] += energy * (1.0 - frac);
            frame_chroma[pc1] += energy * frac;
        }

        let max_fc = frame_chroma.iter().copied().fold(0.0_f64, f64::max);
        if max_fc > 1.0e-6 {
            for pc in 0..12 {
                chroma[pc] += frame_chroma[pc] / max_fc;
            }
        }
    }

    // Score all 24 Major & Minor profiles against chromagram
    let mut scores: Vec<(usize, &'static str, f64)> = Vec::with_capacity(24);
    for root in 0..12 {
        let mut rotated = [0.0_f64; 12];
        for offset in 0..12 {
            rotated[offset] = chroma[(root + offset) % 12];
        }
        scores.push((root, "Major", pearson_correlation(&rotated, &MAJOR_PROFILE)));
        scores.push((root, "Minor", pearson_correlation(&rotated, &MINOR_PROFILE)));
    }
    scores.sort_by(|a, b| b.2.partial_cmp(&a.2).unwrap_or(std::cmp::Ordering::Equal));

    let best = scores[0];
    let second = scores[1];
    let margin = (best.2 - second.2).max(0.0);
    let conf = ((best.2.max(0.0) * 0.72 + (margin * 4.5).min(0.28)).clamp(0.18, 0.99) * 100.0)
        .round()
        / 100.0;

    KeyDetectionResult {
        root: KEY_NAMES[best.0].to_string(),
        scale: best.1.to_string(),
        confidence: conf,
        alt_root: KEY_NAMES[second.0].to_string(),
        alt_scale: second.1.to_string(),
    }
}

/// Computes multi-band spectral flux onset envelope using `rustfft`,
/// runs comb-weighted autocorrelation over 65–185 BPM with parabolic refinement,
/// and estimates musical key via Krumhansl-Schmuckler chromagram analysis.
pub fn analyze_pcm_bpm(mono: &[f32], sample_rate: f64) -> BpmAnalysisResult {
    let duration_seconds = mono.len() as f64 / sample_rate.max(1.0);
    let key_res = analyze_pcm_key(mono, sample_rate);

    let slice = representative_slice(mono, sample_rate, 120.0);
    if slice.len() < FFT_SIZE * 6 || sample_rate < 8_000.0 {
        return BpmAnalysisResult {
            detected_bpm: 120.0,
            half_time_bpm: 60.0,
            double_time_bpm: 240.0,
            confidence: 0.0,
            onset_peaks_count: 0,
            duration_seconds,
            detected_key_root: key_res.root,
            detected_key_scale: key_res.scale,
            key_confidence: key_res.confidence,
            alt_key_root: key_res.alt_root,
            alt_key_scale: key_res.alt_scale,
        };
    }

    let rms = (slice.iter().map(|&s| (s * s) as f64).sum::<f64>() / slice.len() as f64).sqrt();
    if rms < 1.0e-5 {
        return BpmAnalysisResult {
            detected_bpm: 120.0,
            half_time_bpm: 60.0,
            double_time_bpm: 240.0,
            confidence: 0.0,
            onset_peaks_count: 0,
            duration_seconds,
            detected_key_root: key_res.root,
            detected_key_scale: key_res.scale,
            key_confidence: key_res.confidence,
            alt_key_root: key_res.alt_root,
            alt_key_scale: key_res.alt_scale,
        };
    }

    let mut planner = FftPlanner::<f32>::new();
    let fft = planner.plan_fft_forward(FFT_SIZE);

    let hann: Vec<f32> = (0..FFT_SIZE)
        .map(|i| 0.5 * (1.0 - (std::f32::consts::TAU * i as f32 / (FFT_SIZE - 1) as f32).cos()))
        .collect();

    let num_frames = (slice.len() - FFT_SIZE) / HOP_SIZE;
    let half_bins = FFT_SIZE / 2;
    let mut prev_mag = vec![0.0_f32; half_bins];
    let mut flux = Vec::with_capacity(num_frames);
    let mut buf = vec![Complex::new(0.0_f32, 0.0_f32); FFT_SIZE];
    let bin_hz = sample_rate as f32 / FFT_SIZE as f32;

    for frame in 0..num_frames {
        let start = frame * HOP_SIZE;
        for i in 0..FFT_SIZE {
            buf[i] = Complex::new(slice[start + i] * hann[i], 0.0);
        }
        fft.process(&mut buf);

        let mut frame_flux = 0.0_f32;
        for b in 1..half_bins {
            let mag = (1.0 + 18.0 * buf[b].norm()).ln();
            let diff = (mag - prev_mag[b]).max(0.0);
            let hz = b as f32 * bin_hz;
            let weight = if hz < 200.0 {
                1.65
            } else if hz < 4_200.0 {
                1.30
            } else {
                0.85
            };
            frame_flux += diff * weight;
            prev_mag[b] = mag;
        }
        flux.push(frame_flux);
    }

    // Moving-window local mean subtraction so slow pads don't blur sharp drum/vocal onsets
    let mut env = vec![0.0_f32; flux.len()];
    let half_win = 10usize;
    for i in 0..flux.len() {
        let lo = i.saturating_sub(half_win);
        let hi = (i + half_win + 1).min(flux.len());
        let local_mean: f32 = flux[lo..hi].iter().sum::<f32>() / (hi - lo).max(1) as f32;
        env[i] = (flux[i] - local_mean * 1.12).max(0.0);
    }

    let env_mean: f32 = env.iter().sum::<f32>() / env.len().max(1) as f32;
    let onset_peaks_count = env
        .windows(3)
        .filter(|w| w[1] > w[0] && w[1] >= w[2] && w[1] > env_mean * 1.25)
        .count();

    let frame_rate = sample_rate / HOP_SIZE as f64;
    let min_lag = ((frame_rate * 60.0) / 185.0).floor().max(2.0) as usize;
    let max_lag = ((frame_rate * 60.0) / 65.0).ceil() as usize;
    let max_acf_lag = (max_lag * 2 + 2).min(env.len().saturating_sub(1));

    let mut acf = vec![0.0_f64; max_acf_lag + 1];
    for lag in 1..=max_acf_lag {
        let avail = env.len() - lag;
        if avail < 8 {
            continue;
        }
        let mut sum = 0.0_f64;
        for i in 0..avail {
            sum += (env[i] * env[i + lag]) as f64;
        }
        acf[lag] = sum / avail as f64;
    }

    let search_hi = max_lag.min(max_acf_lag.saturating_sub(1));
    let mut scores = vec![0.0_f64; search_hi + 1];
    let mut best_lag = min_lag.min(search_hi);
    let mut best_score = 0.0_f64;
    let mut total_energy = 0.0_f64;

    for lag in min_lag..=search_hi {
        let sub_lag = (lag * 2).min(max_acf_lag);
        let dbl_lag = (lag as f64 * 0.5).round() as usize;
        let comb = acf[lag] + 0.45 * acf[sub_lag] + 0.25 * acf[dbl_lag.min(max_acf_lag)];
        let cand_bpm = frame_rate * 60.0 / lag as f64;
        let prior = (-0.5 * ((cand_bpm / 122.0).ln() / 0.54).powi(2)).exp();
        let weighted = comb * (0.76 + 0.24 * prior);
        scores[lag] = weighted;
        total_energy += weighted;
        if weighted > best_score {
            best_score = weighted;
            best_lag = lag;
        }
    }

    // Parabolic sub-frame peak refinement for < 0.2 BPM resolution
    let refined_lag = if best_lag > min_lag && best_lag < search_hi {
        let y0 = scores[best_lag - 1];
        let y1 = scores[best_lag];
        let y2 = scores[best_lag + 1];
        let denom = y0 - 2.0 * y1 + y2;
        if denom.abs() > 1.0e-12 {
            let delta = (0.5 * (y0 - y2) / denom).clamp(-0.5, 0.5);
            best_lag as f64 + delta
        } else {
            best_lag as f64
        }
    } else {
        best_lag as f64
    };

    let raw_bpm = (frame_rate * 60.0 / refined_lag.max(1.0)).clamp(65.0, 185.0);
    let detected_bpm = (raw_bpm * 10.0).round() / 10.0;
    let avg_score = total_energy / (search_hi.saturating_sub(min_lag).max(1)) as f64;
    let confidence = if avg_score > 0.0 {
        ((best_score / (avg_score * 3.0)).clamp(0.18, 0.99) * 100.0).round() / 100.0
    } else {
        0.5
    };

    BpmAnalysisResult {
        detected_bpm,
        half_time_bpm: (detected_bpm * 5.0).round() / 10.0,
        double_time_bpm: (detected_bpm * 20.0).round() / 10.0,
        confidence,
        onset_peaks_count,
        duration_seconds,
        detected_key_root: key_res.root,
        detected_key_scale: key_res.scale,
        key_confidence: key_res.confidence,
        alt_key_root: key_res.alt_root,
        alt_key_scale: key_res.alt_scale,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_real_bpm_and_minor_major_keys_from_pcm_signal() {
        let sr = 48_000.0_f64;
        let dur_secs = 8.0_f64;
        let total = (sr * dur_secs) as usize;
        let target_bpm = 128.0_f64;
        let beat_samples = (sr * 60.0 / target_bpm) as usize;

        // Synthesize 128 BPM kick transients + A Minor triad pad (A2=110Hz, C3=130.81Hz, E3=164.81Hz)
        let mut mono = vec![0.0_f32; total];
        for i in 0..total {
            let t = i as f64 / sr;
            let chord = ((t * 110.0 * std::f64::consts::TAU).sin() * 0.25
                + (t * 220.0 * std::f64::consts::TAU).sin() * 0.22
                + (t * 261.6256 * std::f64::consts::TAU).sin() * 0.20
                + (t * 329.6276 * std::f64::consts::TAU).sin() * 0.20) as f32;

            let beat_pos = i % beat_samples;
            let kick = if beat_pos < 2_400 {
                let kt = beat_pos as f64 / sr;
                let env = (-kt * 42.0).exp();
                ((kt * (52.0 + 120.0 * (-kt * 55.0).exp()) * std::f64::consts::TAU).sin()
                    * env
                    * 0.55) as f32
            } else {
                0.0
            };
            mono[i] = chord * 0.5 + kick;
        }

        let res = analyze_pcm_bpm(&mono, sr);
        assert!(
            (res.detected_bpm - target_bpm).abs() < 1.2 || (res.half_time_bpm - target_bpm).abs() < 1.2 || (res.double_time_bpm - target_bpm).abs() < 1.2,
            "expected ~128 BPM, got {} (0.5x={}, 2x={})",
            res.detected_bpm,
            res.half_time_bpm,
            res.double_time_bpm
        );
        assert_eq!(res.detected_key_root, "A", "expected root A, got {} {}", res.detected_key_root, res.detected_key_scale);
        assert_eq!(res.detected_key_scale, "Minor", "expected Minor scale, got {}", res.detected_key_scale);
    }

    #[test]
    fn detects_f_sharp_major_progression_from_pcm_signal() {
        let sr = 48_000.0_f64;
        let total = (sr * 6.0) as usize;
        // F# Major triad: F#3 (185.0Hz), A#3 (233.08Hz), C#4 (277.18Hz), F#4 (369.99Hz)
        let mut mono = vec![0.0_f32; total];
        for i in 0..total {
            let t = i as f64 / sr;
            mono[i] = (((t * 185.0 * std::f64::consts::TAU).sin() * 0.26)
                + ((t * 233.0819 * std::f64::consts::TAU).sin() * 0.22)
                + ((t * 277.1826 * std::f64::consts::TAU).sin() * 0.22)
                + ((t * 369.9944 * std::f64::consts::TAU).sin() * 0.18)) as f32;
        }
        let key = analyze_pcm_key(&mono, sr);
        assert_eq!(key.root, "F#", "expected F#, got {} {}", key.root, key.scale);
        assert_eq!(key.scale, "Major");
    }
}
