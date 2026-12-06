//! Self-contained `.mono` project folder bundle serialization:
//! - `<project>.mono/project.json`
//! - `<project>.mono/audio/*.wav`
//! - `<project>.mono/peaks/*.peak`

use std::path::Path;

pub fn save_mono_bundle(bundle_dir: &Path, project_json: &str) -> Result<String, String> {
    std::fs::create_dir_all(bundle_dir.join("audio"))
        .map_err(|e| format!("Cannot create audio directory: {e}"))?;
    std::fs::create_dir_all(bundle_dir.join("peaks"))
        .map_err(|e| format!("Cannot create peaks directory: {e}"))?;

    let manifest_path = bundle_dir.join("project.json");
    std::fs::write(&manifest_path, project_json)
        .map_err(|e| format!("Cannot write project.json: {e}"))?;

    Ok(manifest_path.to_string_lossy().to_string())
}

pub fn load_mono_bundle(bundle_dir: &Path) -> Result<String, String> {
    let manifest_path = bundle_dir.join("project.json");
    std::fs::read_to_string(&manifest_path)
        .map_err(|e| format!("Cannot read {}: {e}", manifest_path.display()))
}

/// Writes pre-computed min/max waveform peak pairs into `.peak` cache file for instant zoom.
pub fn write_peak_cache(peak_path: &Path, peaks: &[(f32, f32)]) -> Result<(), String> {
    let mut bytes = Vec::with_capacity(8 + peaks.len() * 8);
    bytes.extend_from_slice(b"MNPK");
    bytes.extend_from_slice(&(peaks.len() as u32).to_le_bytes());
    for (min_v, max_v) in peaks {
        bytes.extend_from_slice(&min_v.to_le_bytes());
        bytes.extend_from_slice(&max_v.to_le_bytes());
    }
    std::fs::write(peak_path, &bytes).map_err(|e| format!("Peak cache write error: {e}"))
}
