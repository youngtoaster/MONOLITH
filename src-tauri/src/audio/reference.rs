//! Reference mixes are immutable project media, just like individual takes.
//! A quick second import must never overwrite the file Undo will need.
use super::decode::{decode_audio_file, write_stereo_wav_24_to, DecodedAudio};
use chrono::Utc;
use ebur128::{EbuR128, Mode};
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::ErrorKind;
use std::path::Path;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ReferenceAudioResult {
    pub name: String,
    pub wav_relative_path: String,
    pub integrated_lufs: f64,
    pub true_peak_dbtp: f64,
}

// Unlike ordinary asset metadata, a reference's level directly controls
// monitor gain. Do not substitute a made-up LUFS value for gated silence.
fn reference_levels(pcm: &DecodedAudio) -> Result<(f64, f64), String> {
    if pcm.left.len() != pcm.right.len() || pcm.left.is_empty() {
        return Err("The selected reference has no playable stereo frames.".into());
    }
    let mut meter = EbuR128::new(2, pcm.sample_rate, Mode::I | Mode::TRUE_PEAK)
        .map_err(|e| format!("Cannot measure this reference mix: {e}"))?;
    meter
        .add_frames_planar_f32(&[&pcm.left, &pcm.right])
        .map_err(|e| format!("Cannot read reference levels: {e}"))?;
    let lufs = meter
        .loudness_global()
        .ok()
        .filter(|v| v.is_finite() && *v > -70.0)
        .map_or(-70.0, |v| (v * 10.0).round() / 10.0);

    // Include the interpolator tail and the seam heard when B loops.
    let n = pcm.left.len().min(64);
    meter
        .add_frames_planar_f32(&[&pcm.left[..n], &pcm.right[..n]])
        .and_then(|_| meter.add_frames_planar_f32(&[&[0.0; 64], &[0.0; 64]]))
        .map_err(|e| format!("Cannot read the reference peak: {e}"))?;
    let peak = meter
        .true_peak(0)
        .and_then(|l| meter.true_peak(1).map(|r| l.max(r)))
        .map_err(|e| format!("Cannot read the reference peak: {e}"))?;
    if !peak.is_finite() {
        return Err("Invalid reference peak.".into());
    }
    let dbtp = if peak > 0.0 {
        (20.0 * peak.log10()).max(-96.0)
    } else {
        -96.0
    };
    Ok((lufs, dbtp))
}

// Recheck the actual decoded PCM on the native worker. Saved metadata
// may be stale or come from a project created before true-peak metering.
pub(super) fn match_ceiling_db(pcm: &DecodedAudio) -> f32 {
    let Ok((lufs, peak)) = reference_levels(pcm) else {
        return 0.0;
    };
    let max_gain = if lufs <= -70.0 || peak <= -96.0 {
        0.0
    } else {
        6.0
    };
    (((-1.0 - peak) * 10.0).floor() / 10.0).clamp(-72.0, max_gain) as f32
}

pub(super) fn match_gain_linear(requested_db: f32, ceiling_db: f32) -> f32 {
    // Automatic matching with a zero or unusable requested offset still
    // observes the measured ceiling. An explicit bypass skips this helper.
    let requested_db = if requested_db.is_finite() {
        requested_db
    } else {
        0.0
    };
    let ceiling = if ceiling_db.is_finite() {
        ceiling_db.min(6.0)
    } else {
        0.0
    };
    super::engine::db_to_lin(requested_db.min(ceiling))
}

fn publish_reference(bundle: &Path, stem: &str, decoded: &DecodedAudio) -> Result<String, String> {
    // Never recreate a moved/deleted project on a delayed native completion.
    let audio = bundle.join("audio");
    if let Err(e) = fs::create_dir(&audio) {
        if e.kind() != ErrorKind::AlreadyExists || !audio.is_dir() {
            return Err(format!("Cannot open project audio folder: {e}"));
        }
    }
    for counter in 1..=1000 {
        let name = if counter == 1 {
            format!("{stem}.wav")
        } else {
            format!("{stem}_{counter}.wav")
        };
        let path = audio.join(&name);
        let file = match File::create_new(&path) {
            Ok(f) => f,
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("Cannot create reference mix: {e}")),
        };
        // Write through the exclusive creation handle, not a second open.
        if let Err(e) =
            write_stereo_wav_24_to(file, &decoded.left, &decoded.right, decoded.sample_rate)
        {
            let _ = fs::remove_file(&path);
            return Err(format!("Cannot finish reference mix: {e}"));
        }
        return Ok(format!("audio/{name}"));
    }
    Err("Cannot allocate a unique reference file. Try again.".into())
}

pub fn import_reference_audio(
    source: &Path,
    bundle: &Path,
    sample_rate: u32,
) -> Result<ReferenceAudioResult, String> {
    let mut decoded = decode_audio_file(source, sample_rate)?;
    for sample in decoded.left.iter_mut().chain(&mut decoded.right) {
        if !sample.is_finite() {
            return Err("The selected reference contains invalid audio samples.".into());
        }
        // Match the storage range used by the 24-bit project WAV.
        *sample = sample.clamp(-1.0, 1.0);
    }
    let (integrated_lufs, true_peak_dbtp) = reference_levels(&decoded)?;
    let stem = format!("ref_{}", Utc::now().format("%Y%m%d_%H%M%S"));
    let wav_relative_path = publish_reference(bundle, &stem, &decoded)?;
    Ok(ReferenceAudioResult {
        name: source
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("Reference.wav")
            .to_owned(),
        wav_relative_path,
        integrated_lufs,
        true_peak_dbtp,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::decode::write_stereo_wav_24;

    #[test]
    fn silent_and_unmeasurable_references_never_receive_a_positive_gain() {
        for (frames, value) in [(48_000usize, 0.0), (100usize, 0.01)] {
            let pcm = DecodedAudio {
                sample_rate: 48_000,
                left: vec![value; frames],
                right: vec![value; frames],
                duration_seconds: frames as f64 / 48_000.0,
            };
            let (lufs, peak) = reference_levels(&pcm).unwrap();
            assert_eq!(lufs, -70.0);
            if value == 0.0 {
                assert_eq!(peak, -96.0);
            }
            assert!(match_gain_linear(55.0, match_ceiling_db(&pcm)) <= 1.0);
        }
        assert_eq!(match_gain_linear(f32::NAN, 6.0), 1.0);
        assert_eq!(match_gain_linear(55.0, f32::NAN), 1.0);
        assert!(match_gain_linear(0.0, -9.0) < 0.36);
    }

    #[test]
    fn auto_match_never_exceeds_six_db_or_one_db_of_peak_headroom() {
        for sample_rate in [44_100u32, 48_000, 96_000] {
            for amplitude in [0.001, 0.58, 0.82] {
                let wave: Vec<_> = (0..sample_rate)
                    .map(|i| if i % 4 < 2 { amplitude } else { -amplitude })
                    .collect();
                let mut pcm = DecodedAudio {
                    sample_rate,
                    left: vec![0.0; wave.len()],
                    right: wave,
                    duration_seconds: 1.0,
                };
                let ceiling = match_ceiling_db(&pcm);
                let gain = match_gain_linear(55.0, ceiling);
                assert!(gain <= 10.0_f32.powf(6.0 * 0.05) + 1e-6);
                if amplitude < 0.01 {
                    assert!((ceiling - 6.0).abs() < 1e-5);
                }
                for sample in &mut pcm.right {
                    *sample *= gain;
                }
                let (_, peak) = reference_levels(&pcm).unwrap();
                assert!(
                    peak <= -0.9999,
                    "{sample_rate} Hz, {amplitude}, {ceiling} dB, {peak} dBTP"
                );
            }
        }
    }

    #[test]
    fn simultaneous_references_preserve_each_source_and_the_previous_wav() {
        let root = std::env::temp_dir().join(format!(
            "monolith-ref-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let previous = root.join("audio/ref_001.wav");
        write_stereo_wav_24(&previous, &[0.1; 512], &[-0.1; 512], 48000).unwrap();
        let old = fs::read(&previous).unwrap();
        let decoded = |amp| DecodedAudio {
            sample_rate: 48000,
            left: vec![amp; 512],
            right: vec![-amp; 512],
            duration_seconds: 512.0 / 48000.0,
        };
        let (one, two) = std::thread::scope(|scope| {
            let one = scope.spawn(|| publish_reference(&root, "ref_001", &decoded(0.25)).unwrap());
            let two = scope.spawn(|| publish_reference(&root, "ref_001", &decoded(-0.65)).unwrap());
            (one.join().unwrap(), two.join().unwrap())
        });
        assert_ne!(one, two);
        for (rel, amplitude) in [(one, 0.25), (two, -0.65)] {
            let actual = decode_audio_file(&root.join(rel), 48000).unwrap();
            assert_eq!(actual.left.len(), 512);
            assert!((actual.left[0] - amplitude).abs() < 0.00001);
            assert!((actual.right[0] + amplitude).abs() < 0.00001);
        }
        assert_eq!(fs::read(&previous).unwrap(), old);
        assert_eq!(fs::read_dir(root.join("audio")).unwrap().count(), 3);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn import_uses_project_relative_pcm_and_never_recreates_an_absent_project() {
        let base = std::env::temp_dir().join(format!(
            "monolith-ref-source-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let source = base.join("My Mix.wav");
        let pcm: Vec<f32> = (0..48000).map(|n| (n as f32 * 0.05).sin() * 0.2).collect();
        write_stereo_wav_24(&source, &pcm, &pcm, 48000).unwrap();
        let project = base.join("Studio.mono");
        assert!(import_reference_audio(&source, &project, 48000).is_err());
        assert!(!project.exists());
        fs::create_dir(&project).unwrap();
        let copy = import_reference_audio(&source, &project, 48000).unwrap();
        assert_eq!(copy.name, "My Mix.wav");
        assert!(copy.wav_relative_path.starts_with("audio/ref_"));
        assert!(copy.integrated_lufs > -30.0 && copy.integrated_lufs < -8.0);
        fs::remove_file(source).unwrap();
        let restored = decode_audio_file(&project.join(copy.wav_relative_path), 48000).unwrap();
        assert_eq!(restored.left.len(), pcm.len());
        assert!((restored.left[400] - pcm[400]).abs() < 0.00001);
        fs::remove_dir_all(&base).unwrap();
    }
}
