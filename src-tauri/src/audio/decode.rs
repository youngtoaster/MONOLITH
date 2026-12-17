//! Unified offline audio decoding (`hound` for WAV + `symphonia` for MP3/FLAC/OGG/AAC),
//! sample-rate conversion (`rubato`), EBU R128 LUFS measurement, and waveform peak/transient extraction.

use ebur128::{EbuR128, Mode};
use hound::{SampleFormat, WavSpec, WavWriter};
use rubato::{FftFixedInOut, Resampler};
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::path::Path;
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::DecoderOptions;
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

use crate::audio::bpm::analyze_pcm_bpm;
use crate::project::bundle::write_peak_cache;

#[derive(Clone, Debug)]
pub struct DecodedAudio {
    pub sample_rate: u32,
    pub left: Vec<f32>,
    pub right: Vec<f32>,
    pub duration_seconds: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WaveformDetail {
    pub min_peaks: Vec<f32>,
    pub max_peaks: Vec<f32>,
    pub rms_peaks: Vec<f32>,
    pub sample_rate: u32,
    pub duration_seconds: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ImportedAudioAsset {
    pub title: String,
    pub wav_relative_path: String,
    pub peak_relative_path: String,
    pub sample_rate: u32,
    pub bit_depth: u16,
    pub duration_seconds: f64,
    pub detected_bpm: f64,
    pub half_time_bpm: f64,
    pub double_time_bpm: f64,
    pub confidence: f64,
    pub detected_key_root: String,
    pub detected_key_scale: String,
    pub key_confidence: f64,
    pub alt_key_root: String,
    pub alt_key_scale: String,
    pub integrated_lufs: f64,
    pub peaks: Vec<f32>,
    pub transients: Vec<f64>,
}

/// Decodes supported audio files (including Logic PCM CAF) into stereo `f32`
/// PCM and resamples to `target_sr` if non-zero.
pub fn decode_audio_file(path: &Path, target_sr: u32) -> Result<DecodedAudio, String> {
    let mut decoded = decode_source(path, false)?;

    if target_sr > 0 && decoded.sample_rate != target_sr && !decoded.left.is_empty() {
        let (rl, rr) = resample_stereo(&decoded.left, &decoded.right, decoded.sample_rate, target_sr)?;
        decoded.left = rl;
        decoded.right = rr;
        decoded.sample_rate = target_sr;
        decoded.duration_seconds = decoded.left.len() as f64 / target_sr as f64;
    }

    Ok(decoded)
}

/// Check a staged recording using the same codecs as playback, without
/// retaining an entire song in memory. This checks the first frame only.
pub(crate) fn check_audio_start(path: &Path) -> Result<(), String> {
    decode_source(path, true).map(|_| ())
}

fn decode_source(path: &Path, probe: bool) -> Result<DecodedAudio, String> {
    let has_extension = |name| path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case(name));
    if has_extension("wav") {
        return decode_wav_fast(path, probe).or_else(|_| decode_with_symphonia(path, probe));
    }
    decode_with_symphonia(path, probe).map_err(|error| {
        if has_extension("caf") {
            format!(
                "Could not decode CAF audio {:?}: {error}. If this file plays in Logic, export it as WAV or AIFF and try again.",
                path.file_name().unwrap_or(path.as_os_str()),
            )
        } else {
            error
        }
    })
}

fn decode_wav_fast(path: &Path, probe: bool) -> Result<DecodedAudio, String> {
    let mut reader = hound::WavReader::open(path).map_err(|e| format!("WAV open error: {e}"))?;
    let spec = reader.spec();
    let channels = spec.channels.max(1) as usize;
    let sr = spec.sample_rate.max(1);

    let limit = if probe { channels } else { usize::MAX };
    let interleaved: Vec<f32> = match (spec.sample_format, spec.bits_per_sample) {
        (SampleFormat::Float, 32) => reader.samples::<f32>().take(limit).filter_map(Result::ok).collect(),
        (SampleFormat::Float, _) => {
            return Err(format!("Unsupported float WAV bit depth {} — trying Symphonia", spec.bits_per_sample));
        }
        (SampleFormat::Int, _) => {
            let bits = spec.bits_per_sample.clamp(8, 32);
            let scale = 1.0_f32 / ((1_i64 << (bits - 1)) as f32);
            reader
                .samples::<i32>()
                .take(limit)
                .filter_map(Result::ok)
                .map(|s| s as f32 * scale)
                .collect()
        }
    };

    let frames = interleaved.len() / channels;
    if frames == 0 {
        return Err("WAV fast-path decoded zero frames — trying Symphonia".to_string());
    }
    let mut left = Vec::with_capacity(frames);
    let mut right = Vec::with_capacity(frames);

    for f in 0..frames {
        let base = f * channels;
        let l = interleaved[base];
        let r = if channels >= 2 { interleaved[base + 1] } else { l };
        left.push(l);
        right.push(r);
    }

    let duration_seconds = frames as f64 / sr as f64;
    Ok(DecodedAudio {
        sample_rate: sr,
        left,
        right,
        duration_seconds,
    })
}

fn decode_with_symphonia(path: &Path, probe: bool) -> Result<DecodedAudio, String> {
    let file = File::open(path).map_err(|e| format!("Failed to open {}: {e}", path.display()))?;
    let mss = MediaSourceStream::new(Box::new(file), Default::default());

    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }

    let probed = symphonia::default::get_probe()
        .format(&hint, mss, &FormatOptions::default(), &MetadataOptions::default())
        .map_err(|e| format!("Unsupported or invalid audio file: {e}"))?;

    let mut format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != symphonia::core::codecs::CODEC_TYPE_NULL)
        .ok_or_else(|| "No decodable audio stream found in file".to_string())?;

    let track_id = track.id;
    let codec_params = track.codec_params.clone();
    let sample_rate = codec_params.sample_rate.unwrap_or(48_000);

    let mut decoder = symphonia::default::get_codecs()
        .make(&codec_params, &DecoderOptions::default())
        .map_err(|e| format!("Codec init error: {e}"))?;

    let mut left = Vec::new();
    let mut right = Vec::new();
    let mut sample_buf: Option<SampleBuffer<f32>> = None;

    loop {
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(SymphoniaError::IoError(ref e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => {
                break;
            }
            Err(SymphoniaError::ResetRequired) => {
                decoder.reset();
                continue;
            }
            Err(_) => break,
        };

        if packet.track_id() != track_id {
            continue;
        }

        match decoder.decode(&packet) {
            Ok(decoded) => {
                let spec = *decoded.spec();
                let ch = spec.channels.count().max(1);
                let frames = if probe { decoded.frames().min(1) } else { decoded.frames() };
                let buf = sample_buf.get_or_insert_with(|| SampleBuffer::<f32>::new(decoded.capacity() as u64, spec));
                if buf.capacity() < frames * ch {
                    *buf = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
                }
                buf.copy_interleaved_ref(decoded);
                let data = buf.samples();
                for f in 0..frames {
                    let base = f * ch;
                    let l = data[base];
                    let r = if ch >= 2 { data[base + 1] } else { l };
                    left.push(l);
                    right.push(r);
                }
                if probe && frames > 0 { break; }
            }
            Err(SymphoniaError::DecodeError(_)) => continue,
            Err(_) => break,
        }
    }

    if left.is_empty() {
        return Err("Audio stream contained zero decoded frames".to_string());
    }

    let duration_seconds = left.len() as f64 / sample_rate as f64;
    Ok(DecodedAudio {
        sample_rate,
        left,
        right,
        duration_seconds,
    })
}

pub fn resample_stereo(
    left: &[f32],
    right: &[f32],
    src_sr: u32,
    dst_sr: u32,
) -> Result<(Vec<f32>, Vec<f32>), String> {
    if left.len() != right.len() || src_sr == 0 || dst_sr == 0 {
        return Err("Stereo conversion requires equal channel lengths and nonzero sample rates.".into());
    }
    if src_sr == dst_sr || left.is_empty() {
        return Ok((left.to_vec(), right.to_vec()));
    }
    if left.len() < 2048 {
        return Ok(linear_resample_stereo(left, right, src_sr, dst_sr));
    }

    // Keep the same 512-frame FFT target, but process whole FFT units. This
    // makes the final zero-padding and the filter's output delay explicit.
    let mut resampler = FftFixedInOut::<f32>::new(src_sr as usize, dst_sr as usize, 512, 2)
        .map_err(|e| format!("Resampler init error: {e}"))?;
    let expected_len = (left.len() as u64 * u64::from(dst_sr)).div_ceil(u64::from(src_sr)) as usize;
    let input_frames = resampler.input_frames_next();
    let output_frames = resampler.output_frames_next();
    let delay = resampler.output_delay();
    let mut scratch = resampler.output_buffer_allocate(true);
    let mut out_l = Vec::with_capacity(expected_len);
    let mut out_r = Vec::with_capacity(expected_len);

    // Include the delayed tail even when the file ends on a full input block.
    for block in 0..(expected_len + delay).div_ceil(output_frames) {
        let start = (block * input_frames).min(left.len());
        let end = (start + input_frames).min(left.len());
        let channels = [&left[start..end], &right[start..end]];
        if end - start == input_frames {
            resampler.process_into_buffer(&channels, &mut scratch, None)
        } else {
            let partial = (start < end).then_some(&channels[..]);
            resampler.process_partial_into_buffer(partial, &mut scratch, None)
        }
        .map_err(|e| format!("Resampler process error: {e}"))?;

        let skip = if block == 0 { delay } else { 0 };
        let limit = output_frames.min(skip + expected_len - out_l.len());
        out_l.extend_from_slice(&scratch[0][skip..limit]);
        out_r.extend_from_slice(&scratch[1][skip..limit]);
    }
    Ok((out_l, out_r))
}

fn linear_resample_stereo(left: &[f32], right: &[f32], src_sr: u32, dst_sr: u32) -> (Vec<f32>, Vec<f32>) {
    let ratio = src_sr as f64 / dst_sr as f64;
    let out_len = ((left.len() as f64) / ratio).round().max(1.0) as usize;
    let mut out_l = Vec::with_capacity(out_len);
    let mut out_r = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let src_pos = i as f64 * ratio;
        let idx = src_pos.floor() as usize;
        let frac = (src_pos - idx as f64) as f32;
        let idx_next = (idx + 1).min(left.len().saturating_sub(1));
        let idx_clamped = idx.min(left.len().saturating_sub(1));
        out_l.push(left[idx_clamped] * (1.0 - frac) + left[idx_next] * frac);
        out_r.push(right[idx_clamped] * (1.0 - frac) + right[idx_next] * frac);
    }
    (out_l, out_r)
}

/// Computes normalized waveform peaks `[0.01..=1.0]` and normalized onset transient positions `[0.0..=1.0]`.
pub fn compute_peaks_and_transients(
    left: &[f32],
    right: &[f32],
    bucket_count: usize,
) -> (Vec<f32>, Vec<f64>) {
    let len = left.len().min(right.len());
    if len == 0 || bucket_count == 0 {
        return (vec![0.02; bucket_count.max(1)], Vec::new());
    }

    let count = bucket_count.min(len).max(16);
    let mut peaks = Vec::with_capacity(count);
    let step = len as f64 / count as f64;

    for i in 0..count {
        let s = (i as f64 * step) as usize;
        let e = (((i + 1) as f64 * step) as usize).max(s + 1).min(len);
        let mut max_amp = 0.0_f32;
        for idx in s..e {
            let amp = left[idx].abs().max(right[idx].abs());
            if amp > max_amp {
                max_amp = amp;
            }
        }
        peaks.push(max_amp.clamp(0.008, 1.0));
    }

    let mut transients = Vec::new();
    let mean: f32 = peaks.iter().sum::<f32>() / peaks.len().max(1) as f32;
    let mut last_t = -1.0_f64;
    for i in 1..peaks.len().saturating_sub(1) {
        let diff = peaks[i] - peaks[i - 1];
        let t = i as f64 / peaks.len() as f64;
        if diff > (mean * 0.42).max(0.08)
            && peaks[i] >= peaks[i + 1]
            && peaks[i] > 0.14
            && (last_t < 0.0 || t - last_t > 0.035)
        {
            transients.push((t * 1000.0).round() / 1000.0);
            last_t = t;
        }
    }

    (peaks, transients)
}

/// Extracts signed `(min, max)` envelope + stereo RMS energy across a frame slice `[start_idx..end_idx]`.
/// When zoomed deeper than `len` samples, samples individual audio frames so sub-millisecond cycles stay continuous.
pub fn extract_waveform_detail(
    left: &[f32],
    right: &[f32],
    start_idx: usize,
    end_idx: usize,
    sample_rate: u32,
    buckets: usize,
) -> WaveformDetail {
    let total = left.len().min(right.len());
    let s_bound = start_idx.min(total);
    let e_bound = end_idx.min(total);
    let slice_len = e_bound.saturating_sub(s_bound);
    let count = buckets.clamp(32, 4096);
    let sr = sample_rate.max(8000);

    if slice_len == 0 {
        return WaveformDetail {
            min_peaks: vec![0.0; count],
            max_peaks: vec![0.0; count],
            rms_peaks: vec![0.0; count],
            sample_rate: sr,
            duration_seconds: 0.0,
        };
    }

    let mut min_peaks = Vec::with_capacity(count);
    let mut max_peaks = Vec::with_capacity(count);
    let mut rms_peaks = Vec::with_capacity(count);
    let l_slice = &left[s_bound..e_bound];
    let r_slice = &right[s_bound..e_bound];

    if slice_len <= count {
        // Sub-sample oscilloscope interpolation when zoomed inside short hits
        let max_f = (slice_len.saturating_sub(1)) as f64;
        let denom = (count.saturating_sub(1)).max(1) as f64;
        for i in 0..count {
            let pos = (i as f64 / denom) * max_f;
            let idx0 = (pos.floor() as usize).min(slice_len - 1);
            let idx1 = (idx0 + 1).min(slice_len - 1);
            let frac = (pos - idx0 as f64) as f32;
            let l_val = l_slice[idx0] * (1.0 - frac) + l_slice[idx1] * frac;
            let r_val = r_slice[idx0] * (1.0 - frac) + r_slice[idx1] * frac;
            let dom = if l_val.abs() >= r_val.abs() { l_val } else { r_val }.clamp(-1.0, 1.0);
            let rms = ((l_val * l_val + r_val * r_val) * 0.5).sqrt().clamp(0.0, 1.0);
            min_peaks.push(dom.min(0.0));
            max_peaks.push(dom.max(0.0));
            rms_peaks.push(rms);
        }
    } else {
        let step = slice_len as f64 / count as f64;
        for i in 0..count {
            let s = (i as f64 * step) as usize;
            let e = (((i + 1) as f64 * step) as usize).max(s + 1).min(slice_len);
            let mut min_v = 0.0_f32;
            let mut max_v = 0.0_f32;
            let mut sum_sq = 0.0_f64;
            for idx in s..e {
                let l = l_slice[idx];
                let r = r_slice[idx];
                let dom = if l.abs() >= r.abs() { l } else { r };
                if dom < min_v {
                    min_v = dom;
                }
                if dom > max_v {
                    max_v = dom;
                }
                sum_sq += ((l * l + r * r) * 0.5) as f64;
            }
            let n = (e - s).max(1) as f64;
            let rms = (sum_sq / n).sqrt() as f32;
            min_peaks.push(min_v.clamp(-1.0, 0.0));
            max_peaks.push(max_v.clamp(0.0, 1.0));
            rms_peaks.push(rms.clamp(0.0, 1.0));
        }
    }

    WaveformDetail {
        min_peaks,
        max_peaks,
        rms_peaks,
        sample_rate: sr,
        duration_seconds: slice_len as f64 / sr as f64,
    }
}

pub fn measure_audio_lufs(left: &[f32], right: &[f32], sample_rate: u32) -> f64 {
    let len = left.len().min(right.len());
    if len < 256 {
        return -24.0;
    }
    let Ok(mut meter) = EbuR128::new(2, sample_rate.max(8000), Mode::I) else {
        return -18.0;
    };
    let mut interleaved = Vec::with_capacity(len * 2);
    for i in 0..len {
        interleaved.push(left[i]);
        interleaved.push(right[i]);
    }
    let _ = meter.add_frames_f32(&interleaved);
    let lufs = meter.loudness_global().unwrap_or(-18.0);
    if lufs.is_finite() && lufs > -70.0 {
        (lufs * 10.0).round() / 10.0
    } else {
        -24.0
    }
}

pub fn write_stereo_wav_24(path: &Path, left: &[f32], right: &[f32], sample_rate: u32) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Cannot create WAV dir: {e}"))?;
    }
    let file = File::create(path)
        .map_err(|e| format!("Failed to create WAV {}: {e}", path.display()))?;
    write_stereo_wav_24_to(file, left, right, sample_rate)
}

pub(super) fn write_stereo_wav_24_to(
    file: File,
    left: &[f32],
    right: &[f32],
    sample_rate: u32,
) -> Result<(), String> {
    let mut writer = WavWriter::new(
        std::io::BufWriter::new(file),
        WavSpec {
            channels: 2,
            sample_rate,
            bits_per_sample: 24,
            sample_format: SampleFormat::Int,
        },
    )
    .map_err(|e| format!("Failed to write WAV header: {e}"))?;

    let scale = ((1_i32 << 23) - 1) as f32;
    for (&l, &r) in left.iter().zip(right.iter()) {
        writer
            .write_sample((l.clamp(-1.0, 1.0) * scale).round() as i32)
            .map_err(|e| e.to_string())?;
        writer
            .write_sample((r.clamp(-1.0, 1.0) * scale).round() as i32)
            .map_err(|e| e.to_string())?;
    }
    writer.finalize().map_err(|e| e.to_string())
}

fn sanitize_stem(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('_');
    if trimmed.is_empty() {
        "imported_audio".to_string()
    } else {
        trimmed.chars().take(56).collect()
    }
}

/// Imports a local audio file into `<bundle_dir>/audio/` as 24-bit WAV, writes `.peak`, and analyzes BPM & LUFS.
pub fn import_audio_to_bundle(
    src_path: &Path,
    bundle_dir: &Path,
    target_sr: u32,
) -> Result<ImportedAudioAsset, String> {
    import_audio_to_bundle_with_pcm(src_path, bundle_dir, target_sr).map(|(asset, _)| asset)
}

/// Same as `import_audio_to_bundle`, also returning the resampled `DecodedAudio` so callers can warm the RT cache immediately.
pub fn import_audio_to_bundle_with_pcm(
    src_path: &Path,
    bundle_dir: &Path,
    target_sr: u32,
) -> Result<(ImportedAudioAsset, DecodedAudio), String> {
    let decoded = decode_audio_file(src_path, target_sr)?;
    let raw_title = src_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Imported Audio")
        .to_string();
    static IMPORT_NUMBER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let stem = format!(
        "{}_{}_{}_{}",
        sanitize_stem(&raw_title),
        chrono::Utc::now().format("%Y%m%d%H%M%S%f"), std::process::id(),
        IMPORT_NUMBER.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    );

    let wav_rel = format!("audio/{stem}.wav");
    let peak_rel = format!("peaks/{stem}.peak");
    let wav_abs = bundle_dir.join(&wav_rel);
    let peak_abs = bundle_dir.join(&peak_rel);

    std::fs::create_dir_all(bundle_dir.join("audio"))
        .map_err(|e| format!("Failed to create audio dir: {e}"))?;
    std::fs::create_dir_all(bundle_dir.join("peaks"))
        .map_err(|e| format!("Failed to create peaks dir: {e}"))?;

    write_stereo_wav_24(&wav_abs, &decoded.left, &decoded.right, decoded.sample_rate)?;

    let (peaks, transients) = compute_peaks_and_transients(&decoded.left, &decoded.right, 512);
    let peak_pairs: Vec<(f32, f32)> = peaks.iter().map(|&p| (-p, p)).collect();
    let _ = write_peak_cache(&peak_abs, &peak_pairs);

    let mono: Vec<f32> = decoded
        .left
        .iter()
        .zip(decoded.right.iter())
        .map(|(&l, &r)| (l + r) * 0.5)
        .collect();
    let bpm_res = analyze_pcm_bpm(&mono, decoded.sample_rate as f64);
    let lufs = measure_audio_lufs(&decoded.left, &decoded.right, decoded.sample_rate);

    let asset = ImportedAudioAsset {
        title: raw_title,
        wav_relative_path: wav_rel,
        peak_relative_path: peak_rel,
        sample_rate: decoded.sample_rate,
        bit_depth: 24,
        duration_seconds: decoded.duration_seconds,
        detected_bpm: bpm_res.detected_bpm,
        half_time_bpm: bpm_res.half_time_bpm,
        double_time_bpm: bpm_res.double_time_bpm,
        confidence: bpm_res.confidence,
        detected_key_root: bpm_res.detected_key_root,
        detected_key_scale: bpm_res.detected_key_scale,
        key_confidence: bpm_res.key_confidence,
        alt_key_root: bpm_res.alt_key_root,
        alt_key_scale: bpm_res.alt_key_scale,
        integrated_lufs: lufs,
        peaks,
        transients,
    };
    Ok((asset, decoded))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mixed_rate_wav_preserves_transient_positions_and_the_end_of_the_clip() {
        let file = std::env::temp_dir().join(format!("monolith-src-{}.wav", std::process::id()));
        for (src, dst, frames, expected) in [
            (44_100, 48_000, 44_100, 48_000), // exact duration
            (44_100, 48_000, 4_096, 4_459),   // partial FFT block
            (48_000, 44_100, 4_096, 3_764),
            (96_000, 48_000, 4_096, 2_048),   // full FFT blocks
        ] {
            let mut left = vec![0.0; frames];
            let mut right = vec![0.0; frames];
            left[96] = 0.75;
            right[frames - 48] = -0.75;
            write_stereo_wav_24(&file, &left, &right, src).unwrap();
            let audio = decode_audio_file(&file, dst).unwrap();
            std::fs::remove_file(&file).unwrap();
            for (channel, at) in [(&audio.left, 96), (&audio.right, frames - 48)] {
                let (peak_at, peak) = channel.iter().enumerate()
                    .max_by(|(_, a), (_, b)| a.abs().total_cmp(&b.abs())).unwrap();
                let position = (at as f64 * dst as f64 / src as f64).round() as usize;
                assert!(peak.abs() > 0.2, "{src} to {dst}: transient lost at {at}");
                assert!(peak_at.abs_diff(position) <= 1,
                    "{src} to {dst}: expected peak at {position}, got {peak_at}");
                assert_eq!(channel.len(), expected, "{src} to {dst}: duration changed");
            }
        }
    }

    #[test]
    fn mixed_rate_import_and_bundle_reopen_keep_one_second_and_the_tail() {
        let dir = std::env::temp_dir().join(format!("monolith-rate-bundle-{}", std::process::id()));
        let src = dir.join("source.wav");
        let bundle = dir.join("session");
        let mut left = vec![0.0; 44_100];
        let mut right = left.clone();
        left[96] = 0.75;
        right[44_052] = -0.75;
        write_stereo_wav_24(&src, &left, &right, 44_100).unwrap();
        let (asset, cached) = import_audio_to_bundle_with_pcm(&src, &bundle, 48_000).unwrap();
        let reopened = decode_audio_file(&bundle.join(&asset.wav_relative_path), 48_000).unwrap();
        assert_eq!(asset.duration_seconds, 1.0);
        assert_eq!(cached.left.len(), 48_000);
        assert_eq!(reopened.right.len(), 48_000);
        assert!(bundle.join(&asset.peak_relative_path).is_file());
        assert!(reopened.left[103..=105].iter().any(|&v| v > 0.2));
        assert!(reopened.right[47_947..=47_949].iter().any(|&v| v < -0.2));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // CAF stores its chunk sizes and audio description in big-endian order.
    fn pcm24_caf(encoding: &[u8; 4], frames: &[(i32, i32)]) -> Vec<u8> {
        let mut file = b"caff\0\x01\0\0desc".to_vec();
        file.extend_from_slice(&32_u64.to_be_bytes());
        file.extend_from_slice(&44_100.0_f64.to_be_bytes());
        file.extend_from_slice(encoding);
        for value in [0_u32, 6, 1, 2, 24] {
            file.extend_from_slice(&value.to_be_bytes());
        }
        file.extend_from_slice(b"data");
        file.extend_from_slice(&(4 + 6 * frames.len() as u64).to_be_bytes());
        file.extend_from_slice(&[0; 4]); // No audio edits.
        for &(left, right) in frames {
            file.extend_from_slice(&left.to_be_bytes()[1..]);
            file.extend_from_slice(&right.to_be_bytes()[1..]);
        }
        file
    }

    fn caf_fixture_dir(case: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("monolith-caf-{case}-{}-{}",
            std::process::id(), chrono::Utc::now().timestamp_nanos_opt().unwrap()));
        std::fs::create_dir(&dir).unwrap();
        dir
    }

    #[test]
    fn imports_logic_pcm_caf_into_wav_without_shifting_or_swapping_channels() {
        let dir = caf_fixture_dir("pcm");
        let input = dir.join("Stereo Loops.CAF");
        let mut frames = vec![(0, 0); 4410];
        frames[96].0 = 1 << 22;
        frames[4362].1 = -(1 << 21);
        std::fs::write(&input, pcm24_caf(b"lpcm", &frames)).unwrap();
        check_audio_start(&input).unwrap();
        let bundle = dir.join("project.mono");
        let (asset, cached) = import_audio_to_bundle_with_pcm(&input, &bundle, 48_000).unwrap();
        assert_eq!((asset.sample_rate, asset.bit_depth), (48_000, 24));
        assert_eq!(asset.duration_seconds, 0.1);
        assert_eq!(cached.left.len(), 4800);
        assert!(asset.wav_relative_path.ends_with(".wav"));
        assert!(bundle.join(&asset.peak_relative_path).is_file());
        let wave = decode_audio_file(&bundle.join(&asset.wav_relative_path), 48_000).unwrap();
        assert_eq!(wave.left.len(), 4800);
        assert_eq!(wave.right.len(), 4800);
        for (channel, at, polarity) in [(&wave.left, 96, 1.0), (&wave.right, 4362, -1.0)] {
            let (peak_at, peak) = channel.iter().enumerate()
                .max_by(|(_, a), (_, b)| a.abs().total_cmp(&b.abs())).unwrap();
            let position = (at as f64 * 48_000.0 / 44_100.0).round() as usize;
            assert!(peak_at.abs_diff(position) <= 1, "expected sample {position}, got {peak_at}");
            assert!(peak * polarity > 0.15);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn decodes_logic_caf_alac_with_native_cookie_losslessly() {
        // Original 220 frames of stereo 24-bit 44.1 kHz impulse PCM, encoded
        // losslessly with an unwrapped 24-byte ALACSpecificConfig in CAF.
        let dir = caf_fixture_dir("alac");
        let input = dir.join("stereo.caf");
        std::fs::write(&input, include_bytes!("../../tests/fixtures/caf-alac-stereo.caf")).unwrap();
        check_audio_start(&input).unwrap();
        let audio = decode_audio_file(&input, 44_100).unwrap();
        assert_eq!(audio.sample_rate, 44_100);
        assert_eq!(audio.left.len(), 220);
        assert_eq!(audio.right.len(), 220);
        assert_eq!(audio.left[44], 0.5);
        assert_eq!(audio.right[176], -0.25);
        assert_eq!(audio.left.iter().filter(|&&x| x != 0.0).count(), 1);
        assert_eq!(audio.right.iter().filter(|&&x| x != 0.0).count(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn unsupported_or_truncated_caf_fails_with_a_conversion_hint() {
        let dir = caf_fixture_dir("unsupported");
        let input = dir.join("loop.caf");
        let unsupported = pcm24_caf(b"zzzz", &[(0, 0)]);
        for bytes in [unsupported.as_slice(), b"caff\0\x01\0\0desc"] {
            std::fs::write(&input, bytes).unwrap();
            let bundle = dir.join("project.mono");
            let failure = import_audio_to_bundle(&input, &bundle, 48_000).unwrap_err();
            assert!(failure.contains("CAF audio") && failure.contains("WAV or AIFF"), "{failure}");
            assert!(!bundle.exists());
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn decodes_logic_aiff_pcm() {
        // Mono 16-bit big-endian PCM, 44100 Hz, four signed samples.
        let file = std::env::temp_dir().join(format!("monolith-aiff-{}.aif", std::process::id()));
        let mut aiff = b"FORM\0\0\0\x36AIFFCOMM\0\0\0\x12\0\x01\0\0\0\x04\0\x10".to_vec();
        aiff.extend_from_slice(&[0x40, 0x0e, 0xac, 0x44, 0, 0, 0, 0, 0, 0]);
        aiff.extend_from_slice(b"SSND\0\0\0\x10\0\0\0\0\0\0\0\0");
        aiff.extend_from_slice(&[0, 0, 0x40, 0, 0xc0, 0, 0, 0]);
        std::fs::write(&file, aiff).unwrap();
        let pcm = decode_audio_file(&file, 44100).unwrap();
        std::fs::remove_file(file).unwrap();
        assert_eq!(pcm.sample_rate, 44100);
        assert_eq!(pcm.left.len(), 4);
        assert!(pcm.left[1] > 0.49 && pcm.left[2] < -0.49);
    }

    #[test]
    fn waveform_detail_preserves_signed_lobes_and_rms() {
        let sr = 48_000;
        let len = 4800;
        let mut left = Vec::with_capacity(len);
        let mut right = Vec::with_capacity(len);
        for i in 0..len {
            let phase = (i as f32 / sr as f32) * std::f32::consts::TAU * 220.0;
            // Asymmetric wave (+0.8 / -0.4) to verify positive and negative envelopes are distinct
            let sample = if phase.sin() >= 0.0 {
                phase.sin() * 0.8
            } else {
                phase.sin() * 0.4
            };
            left.push(sample);
            right.push(sample);
        }

        let detail = extract_waveform_detail(&left, &right, 0, len, sr, 128);
        assert_eq!(detail.min_peaks.len(), 128);
        assert_eq!(detail.max_peaks.len(), 128);
        assert_eq!(detail.rms_peaks.len(), 128);
        let peak_pos = detail.max_peaks.iter().copied().fold(0.0_f32, f32::max);
        let peak_neg = detail.min_peaks.iter().copied().fold(0.0_f32, f32::min);
        assert!(peak_pos > 0.7 && peak_neg < -0.35 && peak_neg > -0.5);
        assert!(detail.rms_peaks.iter().all(|&r| r <= peak_pos + 0.01));

        // Sub-sample zoomed slice (length < requested buckets)
        let zoomed = extract_waveform_detail(&left, &right, 100, 140, sr, 256);
        assert_eq!(zoomed.max_peaks.len(), 256);
        assert!((zoomed.duration_seconds - 40.0 / sr as f64).abs() < 1e-6);
    }
}
