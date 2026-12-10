//! File discovery for FL Studio imports. Traverse only the user's selected tree.
use std::path::{Path, PathBuf};

fn files(root: &Path, accept: impl Fn(&Path) -> bool) -> Result<Vec<PathBuf>, String> {
    let mut found = Vec::new();
    let mut dirs = vec![root.to_owned()];
    while let Some(dir) = dirs.pop() {
        for entry in std::fs::read_dir(dir).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let kind = entry.file_type().map_err(|e| e.to_string())?;
            let path = entry.path();
            if kind.is_dir() {
                #[cfg(windows)]
                {
                    use std::os::windows::fs::MetadataExt;
                    if entry.metadata().map_err(|e| e.to_string())?.file_attributes() & 0x400 != 0 { continue; }
                }
                dirs.push(path);
            } else if kind.is_file() && accept(&path) { found.push(path); }
        }
    }
    found.sort();
    Ok(found)
}
fn ext(path: &Path) -> String {
    path.extension().unwrap_or_default().to_string_lossy().to_ascii_lowercase()
}
#[tauri::command]
pub async fn fl_files(path: PathBuf, media: bool) -> Result<Vec<PathBuf>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if !media && path.is_file() && ext(&path) == "flp" { return Ok(vec![path]); }
        let root = if path.is_dir() { path.as_path() } else { path.parent().ok_or("Missing project folder")? };
        files(root, |p| if media { matches!(ext(p).as_str(), "wav"|"wave"|"aif"|"aiff"|"flac"|"mp3"|"ogg"|"m4a") } else { ext(p) == "flp" })
    }).await.map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn read_fl_project(path: PathBuf) -> Result<tauri::ipc::Response, String> {
    if ext(&path) != "flp" { return Err("Choose an FL Studio .flp project.".into()); }
    if tokio::fs::metadata(&path).await.map_err(|e| e.to_string())?.len() > 128 * 1024 * 1024 {
        return Err("This FLP exceeds the 128 MB import limit.".into());
    }
    Ok(tauri::ipc::Response::new(tokio::fs::read(path).await.map_err(|e| e.to_string())?))
}
