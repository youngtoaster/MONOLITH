//! Native Rust BPM detector using `rustfft` spectral-flux onset envelope
//! and lag autocorrelation across 60–180 BPM.

use rustfft::{num_complex::Complex, FftPlanner};
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BpmAnalysisResult {
    pub detected_bpm: f64,
    pub half_time_bpm: f64,
    pub double_time_bpm: f64,
    pub confidence: f64,
    pub onset_peaks_count: usize,
    pub duration_seconds: f64,
}

const FFT_SIZE: usize = 1024;
const HOP_SIZE: usize = 512;

/// Reads a WAV file via `hound` and estimates tempo between 60 and 180 BPM.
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
            let scale = 1.0 / ((1_i64 << (spec.bits_per_sample - 1)) as f32);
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

/// Computes multi-band spectral flux onset envelope using `rustfft` and
/// runs weighted autocorrelation over 60–180 BPM.
pub fn analyze_pcm_bpm(mono: &[f32], sample_rate: f64) -> BpmAnalysisResult {
    let duration_seconds = mono.len() as f64 / sample_rate.max(1.0);
    if mono.len() < FFT_SIZE * 4 {
        return BpmAnalysisResult {
            detected_bpm: 120.0,
            half_time_bpm: 60.0,
            double_time_bpm: 240.0,
            confidence: 0.0,
            onset_peaks_count: 0,
            duration_seconds,
        };
    }

    let mut planner = FftPlanner::<f32>::new();
    let fft = planner.plan_fft_forward(FFT_SIZE);

    let hann: Vec<f32> = (0..FFT_SIZE)
        .map(|i| 0.5 * (1.0 - (std::f32::consts::TAU * i as f32 / (FFT_SIZE - 1) as f32).cos()))
        .collect();

    let num_frames = (mono.len() - FFT_SIZE) / HOP_SIZE;
    let half_bins = FFT_SIZE / 2;
    let mut prev_mag = vec![0.0_f32; half_bins];
    let mut flux = Vec::with_capacity(num_frames);
    let mut buf = vec![Complex::new(0.0_f32, 0.0_f32); FFT_SIZE];

    for frame in 0..num_frames {
        let start = frame * HOP_SIZE;
        for i in 0..FFT_SIZE {
            buf[i] = Complex::new(mono[start + i] * hann[i], 0.0);
        }
        fft.process(&mut buf);

        let mut frame_flux = 0.0_f32;
        for b in 1..half_bins {
            let mag = (1.0 + 10.0 * buf[b].norm()).ln();
            let diff = (mag - prev_mag[b]).max(0.0);
            // Emphasize low-mid percussive band (kick/snare fundamentals)
            let weight = if b < 48 { 1.35 } else { 1.0 };
            frame_flux += diff * weight;
            prev_mag[b] = mag;
        }
        flux.push(frame_flux);
    }

    // Adaptive local mean subtraction (onset envelope normalization)
    let mean: f32 = flux.iter().sum::<f32>() / flux.len().max(1) as f32;
    let env: Vec<f32> = flux.iter().map(|&v| (v - mean * 1.1).max(0.0)).collect();
    let onset_peaks_count = env
        .windows(3)
        .filter(|w| w[1] > w[0] && w[1] >= w[2] && w[1] > mean * 0.6)
        .count();

    let frame_rate = sample_rate / HOP_SIZE as f64;
    let min_lag = ((frame_rate * 60.0) / 180.0).floor().max(1.0) as usize;
    let max_lag = ((frame_rate * 60.0) / 60.0).ceil() as usize;

    let mut best_lag = min_lag;
    let mut best_score = 0.0_f64;
    let mut total_energy = 0.0_f64;

    for lag in min_lag..=max_lag.min(env.len().saturating_sub(1)) {
        let mut corr = 0.0_f64;
        for i in 0..(env.len() - lag) {
            corr += (env[i] * env[i + lag]) as f64;
        }
        // Perceptual tempo prior centered around ~120 BPM
        let cand_bpm = frame_rate * 60.0 / lag as f64;
        let prior = (-0.5 * ((cand_bpm / 120.0).ln() / 0.48).powi(2)).exp();
        let weighted = corr * (0.7 + 0.3 * prior);
        total_energy += weighted;
        if weighted > best_score {
            best_score = weighted;
            best_lag = lag;
        }
    }

    let raw_bpm = (frame_rate * 60.0 / best_lag as f64).clamp(60.0, 180.0);
    let detected_bpm = (raw_bpm * 10.0).round() / 10.0;
    let avg_score = total_energy / (max_lag.saturating_sub(min_lag).max(1)) as f64;
    let confidence = if avg_score > 0.0 {
        ((best_score / (avg_score * 3.5)).clamp(0.15, 0.99) * 100.0).round() / 100.0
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
    }
}
