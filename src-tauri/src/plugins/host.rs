//! 3rd-party VST3 & CLAP system plugin scanner.
//! Recursively inspects `C:\Program Files\Common Files\VST3`,
//! `C:\Program Files\Common Files\CLAP`, and any user-configured folders
//! without loading untrusted native binaries inside the DAW UI process.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum PluginFormat {
    Vst3,
    Clap,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DiscoveredPlugin {
    pub id: String,
    pub name: String,
    pub vendor: String,
    pub format: PluginFormat,
    pub category: String,
    pub path: String,
    pub sandboxed: bool,
    pub has_native_gui: bool,
    pub version: String,
}

fn collect_plugins_in_dir(
    dir: &Path,
    depth: usize,
    seen: &mut HashSet<String>,
    out: &mut Vec<DiscoveredPlugin>,
) {
    if depth > 4 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase());

        match ext.as_deref() {
            Some("vst3") | Some("clap") => {
                let format = if ext.as_deref() == Some("clap") {
                    PluginFormat::Clap
                } else {
                    PluginFormat::Vst3
                };
                let abs_str = path.to_string_lossy().to_string();
                if !seen.insert(abs_str.to_lowercase()) {
                    continue;
                }
                let stem = path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("External Plugin")
                    .to_string();
                let vendor = path
                    .parent()
                    .and_then(|p| p.file_name())
                    .and_then(|s| s.to_str())
                    .filter(|n| !n.eq_ignore_ascii_case("VST3") && !n.eq_ignore_ascii_case("CLAP"))
                    .unwrap_or("Installed")
                    .to_string();
                out.push(DiscoveredPlugin {
                    id: format!(
                        "{:?}::{}",
                        format,
                        stem.to_lowercase().replace(|c: char| !c.is_ascii_alphanumeric(), "_")
                    ),
                    name: stem,
                    vendor,
                    format,
                    category: "Effect".to_string(),
                    path: abs_str,
                    sandboxed: true,
                    has_native_gui: true,
                    version: "Detected".to_string(),
                });
            }
            _ if path.is_dir() => {
                collect_plugins_in_dir(&path, depth + 1, seen, out);
            }
            _ => {}
        }
    }
}

pub fn scan_system_plugins(extra_paths: &[String]) -> Vec<DiscoveredPlugin> {
    let mut dirs = vec![
        PathBuf::from(r"C:\Program Files\Common Files\VST3"),
        PathBuf::from(r"C:\Program Files\Common Files\CLAP"),
    ];
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let lp = PathBuf::from(local);
        dirs.push(lp.join("Programs").join("Common").join("VST3"));
        dirs.push(lp.join("Programs").join("Common").join("CLAP"));
    }
    for p in extra_paths {
        let trimmed = p.trim();
        if !trimmed.is_empty() {
            dirs.push(PathBuf::from(trimmed));
        }
    }

    let mut seen = HashSet::new();
    let mut found = Vec::new();
    for dir in dirs {
        if dir.exists() {
            collect_plugins_in_dir(&dir, 0, &mut seen, &mut found);
        }
    }
    found.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    found
}
