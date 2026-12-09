//! Self-contained `.mono` project folder bundle serialization:
//! - `<project>.mono/project.json`
//! - `<project>.mono/audio/*.wav`
//! - `<project>.mono/peaks/*.peak`

use std::path::Path;

fn project_entry(dir: &Path) -> Result<std::path::PathBuf, String> {
    let default = dir.join("Project.monolith");
    if default.exists() { return Ok(default); }
    let mut entries = std::fs::read_dir(dir).map_err(|e| e.to_string())?
        .filter_map(Result::ok).map(|e| e.path())
        .filter(|p| p.is_file() && p.extension().and_then(|s| s.to_str()).is_some_and(|s| s.eq_ignore_ascii_case("monolith")));
    let entry = entries.next().unwrap_or(default);
    if entries.next().is_some() { return Err("Multiple .monolith files share this project folder. Keep each project with its media in its own folder.".into()); }
    Ok(entry)
}

pub fn save_mono_bundle(bundle_dir: &Path, project_json: &str) -> Result<String, String> {
    std::fs::create_dir_all(bundle_dir.join("audio"))
        .map_err(|e| format!("Cannot create audio directory: {e}"))?;
    std::fs::create_dir_all(bundle_dir.join("peaks"))
        .map_err(|e| format!("Cannot create peaks directory: {e}"))?;

    let manifest_path = bundle_dir.join("project.json");
    // Stage separately per process so concurrent app instances cannot share a temp file.
    let stamp = format!("{}-{}", std::process::id(), chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default());
    let tmp_path = bundle_dir.join(format!("project-{stamp}.tmp"));
    let project_file = project_entry(bundle_dir)?;
    let entry_tmp = bundle_dir.join(format!("entry-{stamp}.tmp"));
    std::fs::write(&entry_tmp, project_json).map_err(|e| format!("Cannot stage project file: {e}"))?;
    let bak_path = bundle_dir.join("project.json.bak");

    std::fs::write(&tmp_path, project_json)
        .map_err(|e| format!("Cannot write temp project.json: {e}"))?;
    if manifest_path.exists() {
        let _ = std::fs::copy(&manifest_path, &bak_path);

    }
    std::fs::rename(&tmp_path, &manifest_path)
        .map_err(|e| format!("Cannot finalize project.json: {e}"))?;

    std::fs::rename(&entry_tmp, &project_file).map_err(|e| format!("Cannot save {}: {e}", project_file.display()))?;
    Ok(project_file.to_string_lossy().to_string())
}

pub fn load_mono_bundle(bundle_dir: &Path) -> Result<String, String> {
    if bundle_dir.is_file() {
        return std::fs::read_to_string(bundle_dir).map_err(|e| format!("Cannot read {}: {e}", bundle_dir.display()));
    }
    let entry = project_entry(bundle_dir)?;
    if entry.is_file() {
        return std::fs::read_to_string(&entry).map_err(|e| format!("Cannot read {}: {e}", entry.display()));
    }
    let manifest_path = bundle_dir.join("project.json");
    if let Ok(raw) = std::fs::read_to_string(&manifest_path) {
        if !raw.trim().is_empty() {
            return Ok(raw);
        }
    }
    let bak_path = bundle_dir.join("project.json.bak");
    if bak_path.exists() {
        return std::fs::read_to_string(&bak_path)
            .map_err(|e| format!("Cannot read {}: {e}", manifest_path.display()));
    }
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
