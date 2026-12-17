//! Self-contained `.mono` project folder bundle serialization:
//! - `<project>.mono/project.json`
//! - `<project>.mono/audio/*.wav`
//! - `<project>.mono/peaks/*.peak`

use sha2::{Digest, Sha256};
use std::path::Path;

mod folder;
mod save;
pub(crate) use folder::{file_identity, Folder};
pub(crate) use save::writer as project_writer;

fn project_entry(dir: &Path) -> Result<std::path::PathBuf, String> {
    let mut entry = None;
    for item in std::fs::read_dir(dir).map_err(|e| e.to_string())? {
        let path = item.map_err(|e| format!("Cannot read the project folder: {e}"))?.path();
        if !path.extension().and_then(|s| s.to_str()).is_some_and(|s| s.eq_ignore_ascii_case("monolith")) {
            continue;
        }
        let meta = path.metadata().map_err(|e| format!("Cannot check {}: {e}",path.display()))?;
        if meta.is_file() && entry.replace(path).is_some() {
            return Err("Multiple .monolith files share this project folder. Keep each project with its media in its own folder.".into());
        }
    }
    Ok(entry.unwrap_or_else(|| dir.join("Project.monolith")))
}

fn project_filename_stem(title: &str) -> String {
    let cleaned: String = title.trim().to_lowercase().chars().take(96)
        .map(|c| if c.is_control() || r#"<>:"/\|?*"#.contains(c) { '_' } else { c }).collect();
    let stem = cleaned.trim_matches(|c| c == '.' || c == ' ');
    let device = stem.split('.').next().unwrap_or("").trim_end();
    if stem.is_empty() { return "untitled".into(); }
    if matches!(device,"con"|"prn"|"aux"|"nul"|"conin$"|"conout$")
        || ["com","lpt"].iter().any(|prefix| device.strip_prefix(*prefix)
            .is_some_and(|n| matches!(n,"1"|"2"|"3"|"4"|"5"|"6"|"7"|"8"|"9"|"¹"|"²"|"³"))) {
        return format!("_{stem}");
    }
    stem.to_owned()
}

pub(crate) fn manifest_revision(raw: &str) -> String {
    use std::fmt::Write;
    let mut revision = String::with_capacity(64);
    for byte in Sha256::digest(raw.as_bytes()) {
        write!(&mut revision, "{byte:02x}").unwrap();
    }
    revision
}

// Test fixture for a previously opened bundle. Production receipts come
// only from the directory read guard or the original writer itself.
#[cfg(test)]
pub fn project_revision(dir: &Path, raw: &str) -> Result<String, String> {
    Ok(Folder::open(dir)?.receipt(raw))
}

/// Sample the directory identity on both sides of the read. A folder
/// appearing at the same path mid-load cannot inherit the old document.
pub fn load_open_project(path: &Path) -> Result<(String, String, String), String> {
    let root = if path.is_file() { path.parent().unwrap_or(path) } else { path };
    let folder = Folder::open(root)?;
    let raw = load_mono_bundle(path)?;
    folder.verify()?;
    let receipt = folder.receipt(&raw);
    Ok((root.to_string_lossy().into_owned(), raw, receipt))
}

/// New, private bundles are written by the creator. Existing open projects
/// must use the checked path below, never silently recreate a moved source.
pub fn save_mono_bundle(bundle_dir: &Path, project_json: &str) -> Result<String, String> {
    save_staged_mono_bundle(bundle_dir, project_json).map(|(entry, _)| entry)
}

/// Mint the receipt inside the original writer. A public path can be moved
/// and occupied by a different project the instant the stage is published.
pub(crate) fn save_staged_mono_bundle(
    bundle_dir: &Path, project_json: &str,
) -> Result<(String, String), String> {
    std::fs::create_dir_all(bundle_dir).map_err(|e| format!("Cannot create project folder: {e}"))?;
    let writer = project_writer(bundle_dir)?;
    let entry = write_locked(&writer.folder, project_json)?;
    Ok((entry, writer.folder.receipt(project_json)))
}

pub fn save_existing_mono_bundle(
    bundle_dir: &Path,
    project_json: &str,
    expected_revision: Option<&str>,
) -> Result<(String, String), String> {
    // Check under the same lock as publication and Trash/Restore. Checking
    // the folder first is essential: even an exact duplicate of a document
    // can point at a completely different performance in a different folder.
    let writer = project_writer(bundle_dir)?;
    let expected = writer.folder.expected_hash(expected_revision)?;
    let changed = "This project changed on disk. Use Save As with a new name to keep your edits without replacing the other version.";
    let current = load_mono_bundle(bundle_dir)
        .map_err(|e| format!("Cannot verify the open project: {e}"))?;
    if expected != manifest_revision(&current) {
        return Err(changed.into());
    }
    // Older bundles may contain only the clickable entry or only project.json.
    // If both exist and disagree, neither version is safe to overwrite.
    match std::fs::read_to_string(bundle_dir.join("project.json")) {
        Ok(mirror) if mirror != current => return Err(changed.into()),
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            return Err(format!("Cannot verify project.json: {error}"));
        }
        _ => {}
    }
    drop(current);
    let entry = write_locked(&writer.folder, project_json)?;
    Ok((entry, writer.folder.receipt(project_json)))
}

fn write_locked(folder: &Folder<'_>, project_json: &str) -> Result<String, String> {
    folder.verify()?;
    let bundle_dir = folder.path;
    for name in ["audio", "peaks"] {
        let child = bundle_dir.join(name);
        if let Err(error) = std::fs::create_dir(&child) {
            if error.kind() != std::io::ErrorKind::AlreadyExists || !child.is_dir() {
                return Err(format!("Cannot create {name} directory: {error}"));
            }
        }
    }
    let previous = project_entry(bundle_dir)?;
    let title = serde_json::from_str::<serde_json::Value>(project_json).ok()
        .and_then(|value| value.pointer("/session/title").and_then(|v| v.as_str()).map(str::to_owned))
        .filter(|name| !name.trim().is_empty());
    let project_file = match title {
        Some(name) => bundle_dir.join(format!("{}.monolith", project_filename_stem(&name))),
        None if previous.exists() => previous.clone(),
        None => bundle_dir.join(format!("{}.monolith", project_filename_stem(bundle_dir.file_stem().and_then(|s| s.to_str()).unwrap_or("untitled")))),
    };
    save::publish(folder, &previous, &project_file, project_json)?;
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

#[cfg(test)]
mod save_tests;
