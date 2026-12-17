//! Persistent workspace & Projects Folder manager for Monolith DAW.
//! Handles AppData settings (`projects_root`, `recent_projects`, `audio_config`,
//! `custom_plugin_paths`), first-launch setup initialization, native Windows
//! file/folder pickers via `rfd`, starter template WAV synthesis, and `.mono`
//! project/template CRUD inside `<ProjectsFolder>/Projects/` and `<ProjectsFolder>/Templates/`.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::audio::decode::{compute_peaks_and_transients, write_stereo_wav_24};
use crate::audio::engine::AudioDeviceConfig;
use crate::project::bundle::{load_mono_bundle, save_mono_bundle, write_peak_cache};

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct AppPersistedSettings {
    pub projects_root: Option<String>,
    pub last_opened_bundle: Option<String>,
    pub recent_bundles: Vec<String>,
    pub audio_config: AudioDeviceConfig,
    pub custom_plugin_paths: Vec<String>,
    #[serde(default = "default_true")]
    pub auto_check_updates: bool,
    #[serde(default)]
    pub never_ask_updates: bool,
    #[serde(default)]
    pub ignored_update_versions: Vec<String>,
}

impl Default for AppPersistedSettings {
    fn default() -> Self {
        Self {
            projects_root: None,
            last_opened_bundle: None,
            recent_bundles: Vec::new(),
            audio_config: AudioDeviceConfig::default(),
            custom_plugin_paths: Vec::new(),
            auto_check_updates: true,
            never_ask_updates: false,
            ignored_update_versions: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WorkspaceBundleSummary {
    pub name: String,
    pub title: String,
    pub bundle_dir: String,
    pub is_template: bool,
    pub bpm: f64,
    pub sample_rate: u32,
    pub key_root: String,
    pub key_scale: String,
    pub track_count: usize,
    pub region_count: usize,
    pub saved_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WorkspaceStatus {
    pub needs_setup: bool,
    pub projects_root: Option<String>,
    pub last_opened_bundle: Option<String>,
    pub suggested_default: String,
    pub bounces_dir: Option<String>,
    pub library_dir: Option<String>,
    pub projects: Vec<WorkspaceBundleSummary>,
    pub templates: Vec<WorkspaceBundleSummary>,
    pub custom_plugin_paths: Vec<String>,
}

pub fn app_settings_dir() -> PathBuf {
    let base = std::env::var_os("APPDATA")
        .or_else(|| std::env::var_os("LOCALAPPDATA"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    base.join("com.monolith.daw")
}

pub fn app_settings_path() -> PathBuf {
    app_settings_dir().join("app_settings.json")
}

pub fn recovery_session_path() -> PathBuf {
    app_settings_dir().join("scratch_recovery.mono.json")
}

pub fn default_projects_folder() -> PathBuf {
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join("Documents").join("Monolith Projects")
}

fn parse_settings_resilient(raw: &str) -> Option<AppPersistedSettings> {
    if !raw.trim_start().starts_with('{') {
        return None;
    }
    if let Ok(parsed) = serde_json::from_str::<AppPersistedSettings>(raw) {
        return Some(parsed);
    }
    let val = serde_json::from_str::<serde_json::Value>(raw).ok()?;
    let mut cfg = AppPersistedSettings::default();
    if let Some(root) = val["projects_root"].as_str() {
        cfg.projects_root = Some(root.to_string());
    }
    if let Some(last) = val["last_opened_bundle"].as_str() {
        cfg.last_opened_bundle = Some(last.to_string());
    }
    if let Some(arr) = val["recent_bundles"].as_array() {
        cfg.recent_bundles = arr.iter().filter_map(|v| v.as_str().map(str::to_string)).collect();
    }
    if let Some(arr) = val["custom_plugin_paths"].as_array() {
        cfg.custom_plugin_paths = arr.iter().filter_map(|v| v.as_str().map(str::to_string)).collect();
    }
    if let Some(v) = val["auto_check_updates"].as_bool() {
        cfg.auto_check_updates = v;
    }
    if let Some(v) = val["never_ask_updates"].as_bool() {
        cfg.never_ask_updates = v;
    }
    if let Some(arr) = val["ignored_update_versions"].as_array() {
        cfg.ignored_update_versions = arr.iter().filter_map(|v| v.as_str().map(str::to_string)).collect();
    }
    if let Ok(acfg) = serde_json::from_value::<AudioDeviceConfig>(val["audio_config"].clone()) {
        cfg.audio_config = acfg;
    }
    Some(cfg)
}

pub fn load_app_settings() -> AppPersistedSettings {
    let path = app_settings_path();
    if let Ok(raw) = std::fs::read_to_string(&path) {
        if let Some(parsed) = parse_settings_resilient(&raw) {
            return parsed;
        }
    }
    let bak = path.with_extension("bak.json");
    if let Ok(raw) = std::fs::read_to_string(&bak) {
        if let Some(parsed) = parse_settings_resilient(&raw) {
            return parsed;
        }
    }
    AppPersistedSettings::default()
}

// Keep the last good file in place until a complete replacement is on disk.
// Each writer stages in the same directory, including concurrent app instances.
fn replace_app_data(
    path: &Path,
    write: impl FnOnce(&mut std::fs::File) -> io::Result<()>,
) -> io::Result<()> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let (tmp, mut file) = loop {
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let tmp = path.with_extension(format!("{}-{id}.tmp", std::process::id()));
        match std::fs::File::create_new(&tmp) {
            Ok(file) => break (tmp, file),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    };
    let staged = write(&mut file).and_then(|()| file.sync_all());
    drop(file);
    let committed = staged.and_then(|()| std::fs::rename(&tmp, path));
    if committed.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    committed
}

pub fn save_app_settings(settings: &AppPersistedSettings) -> Result<(), String> {
    let path = app_settings_path();
    let json = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
    if let Ok(previous) = std::fs::read_to_string(&path) {
        // A malformed primary may have been recovered from the backup. Don't
        // destroy that backup by copying the broken file over it.
        if parse_settings_resilient(&previous).is_some() {
            let backup = path.with_extension("bak.json");
            let _ = replace_app_data(&backup, |file| file.write_all(previous.as_bytes()));
        }
    }
    replace_app_data(&path, |file| file.write_all(json.as_bytes()))
        .map_err(|e| format!("Failed to save app settings: {e}"))
}

pub fn save_recovery_session_json(project_json: &str) -> Result<(), String> {
    replace_app_data(&recovery_session_path(), |file| {
        file.write_all(project_json.as_bytes())
    })
    .map_err(|e| format!("Cannot save recovery session: {e}"))
}

pub fn load_recovery_session_json() -> Option<String> {
    let path = recovery_session_path();
    std::fs::read_to_string(&path)
        .ok()
        .filter(|s| !s.trim().is_empty())
}

pub fn clear_recovery_session_json() -> Result<(), String> {
    let path = recovery_session_path();
    if path.exists() {
        std::fs::remove_file(&path).map_err(|e| format!("Failed clearing recovery file: {e}"))?;
    }
    Ok(())
}

fn mark_opened(settings: &mut AppPersistedSettings, bundle_dir: &str) {
    settings.last_opened_bundle = Some(bundle_dir.to_string());
    settings.recent_bundles.retain(|b| b != bundle_dir);
    settings.recent_bundles.insert(0, bundle_dir.to_string());
}

pub fn record_last_opened_bundle(bundle_dir: &str) {
    let mut settings = load_app_settings();
    mark_opened(&mut settings, bundle_dir);
    let _ = save_app_settings(&settings);
}

pub fn record_opened_edit_recovery(bundle_dir: &str) -> Result<(), String> {
    let mut settings = load_app_settings();
    let root = settings.projects_root.as_deref().ok_or("Projects folder is unavailable.")?;
    let path = Path::new(bundle_dir);
    if path.parent() != Some(&Path::new(root).join("Projects"))
        || !path.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("Recovered - ") && n.ends_with(".mono"))
        || !path.join("project.json").is_file()
    {
        return Err("The restored project is no longer in Projects.".into());
    }
    mark_opened(&mut settings, bundle_dir);
    save_app_settings(&settings)
}

fn sanitize_bundle_slug(name: &str) -> String {
    let cleaned: String = name
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == ' ' || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let collapsed = cleaned.trim();
    if collapsed.is_empty() {
        "Untitled Session".to_string()
    } else {
        collapsed.chars().take(64).collect()
    }
}

// A recovery folder receives its manifest before atomic publication.
// Hide only the reserved staging name; never clean it up during discovery.
fn is_recovery_staging(p: &Path) -> bool {
    p.file_name().and_then(|name| name.to_str())
        .and_then(|name| name.strip_prefix(".recover-"))
        .is_some_and(|token| token.len() == 32 && token.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn summarize_bundle(p: &Path, is_template: bool) -> Option<WorkspaceBundleSummary> {
    if !is_template && is_recovery_staging(p) {
        return None;
    }
    let manifest = p.join("project.json");
    let raw = std::fs::read_to_string(&manifest).ok()?;
    let val = serde_json::from_str::<serde_json::Value>(&raw).ok()?;
    let title = val["session"]["title"]
        .as_str()
        .unwrap_or_else(|| p.file_stem().and_then(|s| s.to_str()).unwrap_or("Untitled"))
        .to_string();
    let bundle_name = p
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("session.mono")
        .to_string();
    let modified_fallback = std::fs::metadata(&manifest)
        .and_then(|m| m.modified())
        .map(|t| {
            let dt: DateTime<Utc> = t.into();
            dt.to_rfc3339()
        })
        .unwrap_or_else(|_| Utc::now().to_rfc3339());

    Some(WorkspaceBundleSummary {
        name: bundle_name,
        title,
        bundle_dir: p.to_string_lossy().to_string(),
        is_template,
        bpm: val["session"]["bpm"].as_f64().unwrap_or(120.0),
        sample_rate: val["session"]["sampleRate"].as_u64().unwrap_or(48000) as u32,
        key_root: val["session"]["keyRoot"].as_str().unwrap_or("C").to_string(),
        key_scale: val["session"]["keyScale"].as_str().unwrap_or("Minor").to_string(),
        track_count: val["tracks"].as_array().map(|a| a.len()).unwrap_or(0),
        region_count: val["regions"].as_array().map(|a| a.len()).unwrap_or(0),
        saved_at: val["savedAt"].as_str().unwrap_or(&modified_fallback).to_string(),
    })
}

fn scan_bundle_dir(dir: &Path, is_template: bool) -> Vec<WorkspaceBundleSummary> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut items = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        if let Some(summary) = summarize_bundle(&p, is_template) {
            items.push(summary);
        }
    }
    items.sort_by(|a, b| b.saved_at.cmp(&a.saved_at));
    items
}

pub fn get_workspace_status() -> WorkspaceStatus {
    let settings = load_app_settings();
    let suggested = default_projects_folder().to_string_lossy().to_string();
    let valid_root = settings
        .projects_root
        .as_ref()
        .filter(|r| !r.trim().is_empty() && Path::new(r).exists())
        .cloned();

    if let Some(root) = valid_root {
        let root_path = PathBuf::from(&root);
        let mut projects = scan_bundle_dir(&root_path.join("Projects"), false);
        let templates = scan_bundle_dir(&root_path.join("Templates"), true);
        let mut known: std::collections::HashSet<PathBuf> = projects.iter().chain(&templates)
            .filter_map(|item| std::fs::canonicalize(&item.bundle_dir).ok()).collect();
        for path in &settings.recent_bundles {
            let dir = Path::new(path);
            if let Ok(identity) = dir.canonicalize() {
                if known.insert(identity) {
                    if let Some(item) = summarize_bundle(dir, false) {
                        projects.push(item);
                    }
                }
            }
        }
        let last_opened_bundle = settings
            .last_opened_bundle
            .filter(|b| !b.trim().is_empty() && !is_recovery_staging(Path::new(b))
                && Path::new(b).join("project.json").exists());
        WorkspaceStatus {
            needs_setup: false,
            projects_root: Some(root),
            last_opened_bundle,
            suggested_default: suggested,
            bounces_dir: Some(root_path.join("Bounces").to_string_lossy().to_string()),
            library_dir: Some(root_path.join("Library").to_string_lossy().to_string()),
            projects,
            templates,
            custom_plugin_paths: settings.custom_plugin_paths,
        }
    } else {
        WorkspaceStatus {
            needs_setup: true,
            projects_root: None,
            last_opened_bundle: None,
            suggested_default: suggested,
            bounces_dir: None,
            library_dir: None,
            projects: Vec::new(),
            templates: Vec::new(),
            custom_plugin_paths: settings.custom_plugin_paths,
        }
    }
}

pub fn initialize_workspace(root_dir: &str, install_templates: bool) -> Result<WorkspaceStatus, String> {
    let root = PathBuf::from(root_dir.trim());
    if root_dir.trim().is_empty() {
        return Err("Select a valid folder path for Monolith Projects.".to_string());
    }

    for sub in ["Projects", "Templates", "Bounces", "Library"] {
        std::fs::create_dir_all(root.join(sub))
            .map_err(|e| format!("Cannot create {} folder: {e}", sub))?;
    }

    if install_templates {
        ensure_starter_templates(&root.join("Templates"))?;
    }

    let mut settings = load_app_settings();
    settings.projects_root = Some(root.to_string_lossy().to_string());
    save_app_settings(&settings)?;

    Ok(get_workspace_status())
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dst).map_err(|e| format!("Failed to create dir {}: {e}", dst.display()))?;
    let entries = std::fs::read_dir(src).map_err(|e| format!("Cannot read {}: {e}", src.display()))?;
    for entry in entries.flatten() {
        let sp = entry.path();
        let dp = dst.join(entry.file_name());
        if sp.is_dir() {
            copy_dir_recursive(&sp, &dp)?;
        } else {
            std::fs::copy(&sp, &dp).map_err(|e| format!("Copy error {}: {e}", sp.display()))?;
        }
    }
    Ok(())
}

pub fn create_project_from_template(
    template_bundle_dir: Option<&str>,
    project_name: &str,
) -> Result<(String, String), String> {
    let settings = load_app_settings();
    let root = settings
        .projects_root
        .ok_or_else(|| "Projects Folder is not configured yet.".to_string())?;
    let slug = sanitize_bundle_slug(project_name);
    let mut target_dir = PathBuf::from(&root).join("Projects").join(format!("{slug}.mono"));
    if target_dir.exists() {
        let stamp = Utc::now().format("%H%M%S");
        target_dir = PathBuf::from(&root)
            .join("Projects")
            .join(format!("{slug}_{stamp}.mono"));
    }

    if let Some(tpl_dir_str) = template_bundle_dir {
        let tpl_dir = PathBuf::from(tpl_dir_str);
        if !tpl_dir.is_dir() {
            return Err("The selected template is no longer available.".into());
        }
        copy_dir_recursive(&tpl_dir, &target_dir)?;
        let mut val: serde_json::Value =
            serde_json::from_str(&load_mono_bundle(&target_dir)?).map_err(|e| e.to_string())?;
        val["bundleName"] = json!(target_dir.file_name().and_then(|s| s.to_str()).unwrap_or("session.mono"));
        val["savedAt"] = json!(Utc::now().to_rfc3339());
        val["session"]["title"] = json!(project_name.trim());
        let updated = serde_json::to_string_pretty(&val).map_err(|e| e.to_string())?;
        save_mono_bundle(&target_dir, &updated)?;
        record_last_opened_bundle(&target_dir.to_string_lossy());
        return Ok((target_dir.to_string_lossy().to_string(), updated));
    }

    // Fallback: create clean minimal Empty Studio bundle
    let empty_json = build_empty_studio_json(project_name.trim());
    save_mono_bundle(&target_dir, &empty_json)?;
    record_last_opened_bundle(&target_dir.to_string_lossy());
    Ok((target_dir.to_string_lossy().to_string(), empty_json))
}

pub fn save_project_as_template(
    source_bundle_dir: Option<&str>,
    template_name: &str,
    project_json: &str,
) -> Result<WorkspaceBundleSummary, String> {
    let settings = load_app_settings();
    let root = settings
        .projects_root
        .ok_or_else(|| "Projects Folder is not configured yet.".to_string())?;
    let slug = sanitize_bundle_slug(template_name);
    let target_dir = PathBuf::from(&root).join("Templates").join(format!("{slug}.mono"));

    if let Some(src) = source_bundle_dir {
        let src_path = PathBuf::from(src);
        if src_path.exists() && src_path != target_dir {
            for sub in ["audio", "peaks"] {
                let s_sub = src_path.join(sub);
                if s_sub.exists() {
                    copy_dir_recursive(&s_sub, &target_dir.join(sub))?;
                }
            }
        }
    }

    let mut val: serde_json::Value = serde_json::from_str(project_json).map_err(|e| e.to_string())?;
    val["bundleName"] = json!(format!("{slug}.mono"));
    val["savedAt"] = json!(Utc::now().to_rfc3339());
    val["session"]["title"] = json!(template_name.trim());
    let updated = serde_json::to_string_pretty(&val).map_err(|e| e.to_string())?;
    save_mono_bundle(&target_dir, &updated)?;

    scan_bundle_dir(&PathBuf::from(&root).join("Templates"), true)
        .into_iter()
        .find(|t| t.bundle_dir == target_dir.to_string_lossy())
        .ok_or_else(|| "Saved template could not be indexed.".to_string())
}

pub fn save_bundle_to_target(
    source_bundle_dir: Option<&str>,
    projects_parent_dir: &Path,
    project_name: &str,
    project_json: &str,
    overwrite: bool,
    consume_scratch: bool,
) -> Result<(String, String), String> {
    let clean_title = project_name.trim();
    if clean_title.is_empty() {
        return Err("Enter a project name before saving.".to_string());
    }
    std::fs::create_dir_all(projects_parent_dir)
        .map_err(|e| format!("Cannot create destination directory: {e}"))?;

    let slug = sanitize_bundle_slug(clean_title);
    let target_dir = projects_parent_dir.join(format!("{slug}.mono"));
    let src_opt = source_bundle_dir
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let same_target = src_opt.as_ref().map(|s| s == &target_dir).unwrap_or(false);

    if target_dir.exists() && !same_target && !overwrite {
        return Err(format!(
            "A project named \"{slug}.mono\" already exists in this folder."
        ));
    }

    if let Some(ref src_path) = src_opt {
        if src_path.exists() && src_path != &target_dir {
            for sub in ["audio", "peaks"] {
                let s_sub = src_path.join(sub);
                if s_sub.exists() {
                    copy_dir_recursive(&s_sub, &target_dir.join(sub))?;
                }
            }
        }
    }

    let mut val: serde_json::Value =
        serde_json::from_str(project_json).map_err(|e| format!("Invalid project JSON: {e}"))?;
    val["bundleName"] = json!(format!("{slug}.mono"));
    val["savedAt"] = json!(Utc::now().to_rfc3339());
    val["session"]["title"] = json!(clean_title);
    let updated = serde_json::to_string_pretty(&val).map_err(|e| e.to_string())?;
    save_mono_bundle(&target_dir, &updated)?;

    if consume_scratch {
        if let Some(ref src_path) = src_opt {
            let folder_name = src_path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if src_path != &target_dir
                && src_path.starts_with(projects_parent_dir)
                && folder_name.starts_with("Untitled Session")
                && src_path.exists()
            {
                let _ = std::fs::remove_dir_all(src_path);
            }
        }
    }

    Ok((target_dir.to_string_lossy().to_string(), updated))
}

pub fn save_project_as_bundle(
    source_bundle_dir: Option<&str>,
    target_parent_dir: Option<&str>,
    project_name: &str,
    project_json: &str,
    switch_active: bool,
    overwrite: bool,
    consume_scratch: bool,
) -> Result<(String, String), String> {
    let settings = load_app_settings();
    let parent_dir = if let Some(custom) = target_parent_dir.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        PathBuf::from(custom)
    } else if let Some(ref root) = settings.projects_root {
        PathBuf::from(root).join("Projects")
    } else {
        return Err("Projects Folder is not configured yet.".to_string());
    };

    let (bundle_dir, updated) = save_bundle_to_target(
        source_bundle_dir,
        &parent_dir,
        project_name,
        project_json,
        overwrite,
        consume_scratch,
    )?;

    if switch_active {
        record_last_opened_bundle(&bundle_dir);
        let _ = clear_recovery_session_json();
    }
    Ok((bundle_dir, updated))
}

pub fn delete_workspace_bundle(bundle_dir: &str) -> Result<(), String> {
    let settings = load_app_settings();
    let root = settings
        .projects_root
        .ok_or_else(|| "Projects Folder is not configured.".to_string())?;
    let root_path = PathBuf::from(root);
    let target = PathBuf::from(bundle_dir);
    let inside_projects = target.starts_with(root_path.join("Projects"));
    let inside_templates = target.starts_with(root_path.join("Templates"));
    if !inside_projects && !inside_templates {
        return Err("Refusing to delete a folder outside Monolith Projects/Templates.".to_string());
    }
    if target.exists() {
        std::fs::remove_dir_all(&target).map_err(|e| format!("Delete error: {e}"))?;
    }
    Ok(())
}

pub fn open_path_in_explorer(target_path: &str) -> Result<(), String> {
    let p = PathBuf::from(target_path);
    if !p.exists() {
        return Err(format!("Path does not exist: {}", p.display()));
    }
    Command::new("explorer.exe")
        .arg(&p)
        .spawn()
        .map_err(|e| format!("Could not open Windows Explorer: {e}"))?;
    Ok(())
}

pub fn open_external_url_in_browser(raw_url: &str) -> Result<(), String> {
    let url = raw_url.trim();
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("Only http:// or https:// URLs can be opened externally.".to_string());
    }
    if url.chars().any(|c| c.is_control() || c.is_whitespace() || matches!(c, '"' | '<' | '>')) {
        return Err("URL contains invalid characters.".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", url])
            .creation_flags(0x0800_0000)
            .spawn()
            .map_err(|e| format!("Could not launch system web browser: {e}"))?;
        return Ok(());
    }
    #[cfg(not(target_os = "windows"))]
    {
        Command::new("xdg-open")
            .arg(url)
            .spawn()
            .map_err(|e| format!("Could not launch system web browser: {e}"))?;
        Ok(())
    }
}

pub fn pick_folder_dialog(title: &str, initial_dir: Option<&str>) -> Option<String> {
    let mut dlg = rfd::FileDialog::new().set_title(title);
    if let Some(dir) = initial_dir {
        let p = PathBuf::from(dir);
        if p.exists() {
            dlg = dlg.set_directory(p);
        }
    }
    dlg.pick_folder().map(|p| p.to_string_lossy().to_string())
}

pub fn pick_audio_file_dialog(title: &str) -> Option<String> {
    rfd::FileDialog::new()
        .set_title(title)
        .add_filter("Audio Files", &["wav", "mp3", "flac", "ogg", "m4a", "aac"])
        .pick_file()
        .map(|p| p.to_string_lossy().to_string())
}

pub fn pick_audio_files_dialog(title: &str) -> Vec<String> {
    rfd::FileDialog::new()
        .set_title(title)
        .add_filter("Audio Files", &["wav", "mp3", "flac", "ogg", "m4a", "aac"])
        .pick_files()
        .unwrap_or_default()
        .into_iter()
        .map(|p| p.to_string_lossy().to_string())
        .collect()
}

pub fn pick_mono_bundle_dialog(initial_dir: Option<&str>) -> Option<String> {
    let mut dlg = rfd::FileDialog::new().set_title("Choose a MONOLITH, Logic Pro or FL Studio project folder");
    if let Some(dir) = initial_dir {
        let p = PathBuf::from(dir);
        if p.exists() {
            dlg = dlg.set_directory(p);
        }
    }
    dlg.pick_folder().map(|p| p.to_string_lossy().to_string())
}

/// Synthesizes real 24-bit/48kHz PCM WAV loops (8-bar 142 BPM F-minor drum + chord instrumental
/// and tuned Sub-808 stem) so Starter Templates load and play 100% real audio immediately offline.
fn synthesize_starter_beat_wav(path: &Path, peak_path: &Path) -> Result<(Vec<f32>, Vec<f64>), String> {
    let sr = 48_000_u32;
    let bpm = 142.0_f64;
    let total_beats = 16.0_f64; // 4 bars clean loop
    let total_secs = total_beats * 60.0 / bpm;
    let total_frames = (total_secs * sr as f64).round() as usize;

    let mut left = vec![0.0_f32; total_frames];
    let mut right = vec![0.0_f32; total_frames];

    let spb = sr as f64 * 60.0 / bpm;
    let chords_hz: [[f32; 4]; 4] = [
        [174.61, 207.65, 261.63, 311.13], // Fm7
        [138.59, 174.61, 207.65, 261.63], // DbMaj7
        [155.56, 196.00, 233.08, 261.63], // Eb6
        [130.81, 155.56, 196.00, 233.08], // Cm7
    ];

    let mut rng: u32 = 0xA511_E9B3;
    let mut next_noise = || -> f32 {
        rng ^= rng << 13;
        rng ^= rng >> 17;
        rng ^= rng << 5;
        (rng as f32 / u32::MAX as f32) * 2.0 - 1.0
    };

    let kick_beats = [0.0, 1.5, 2.5, 4.0, 5.5, 6.5, 8.0, 9.5, 10.5, 12.0, 13.5, 14.5];
    let snare_beats = [2.0, 6.0, 10.0, 14.0];

    for i in 0..total_frames {
        let beat = i as f64 / spb;
        let t_sec = i as f32 / sr as f32;
        let bar = ((beat / 4.0).floor() as usize).min(3);
        let chord = chords_hz[bar];

        // Warm low-passed chord pad
        let bar_beat = beat - (bar as f64 * 4.0);
        let chord_env = ((bar_beat / 0.12).min(1.0) * ((4.0 - bar_beat) / 0.18).min(1.0)) as f32;
        let mut pad_l = 0.0_f32;
        let mut pad_r = 0.0_f32;
        for (vi, &hz) in chord.iter().enumerate() {
            let phase = (t_sec * hz * std::f32::consts::TAU).sin();
            let det = (t_sec * hz * 1.003 * std::f32::consts::TAU).sin();
            if vi % 2 == 0 {
                pad_l += phase * 0.08 + det * 0.04;
                pad_r += det * 0.08 + phase * 0.04;
            } else {
                pad_l += det * 0.07;
                pad_r += phase * 0.07;
            }
        }
        pad_l *= chord_env;
        pad_r *= chord_env;

        // Punchy Kick
        let mut kick = 0.0_f32;
        for &kb in &kick_beats {
            if beat >= kb && beat < kb + 0.65 {
                let dt = ((beat - kb) * 60.0 / bpm) as f32;
                let env = (-dt * 12.0).exp();
                let f = 46.0 + 135.0 * (-dt * 48.0).exp();
                kick += (dt * f * std::f32::consts::TAU).sin() * env * 0.48;
            }
        }

        // Snappy Snare
        let mut snare = 0.0_f32;
        for &sb in &snare_beats {
            if beat >= sb && beat < sb + 0.35 {
                let dt = ((beat - sb) * 60.0 / bpm) as f32;
                let n_env = (-dt * 18.0).exp();
                let b_env = (-dt * 26.0).exp();
                let tone = (dt * 190.0 * std::f32::consts::TAU).sin() * b_env * 0.25;
                let snap = next_noise() * n_env * 0.24;
                snare += tone + snap;
            }
        }

        // Crisp 8th-note closed hats
        let hat_pos = beat * 2.0;
        let hat_frac = hat_pos - hat_pos.floor();
        let hat_dt = (hat_frac * 0.5 * 60.0 / bpm) as f32;
        let hat = next_noise() * (-hat_dt * 65.0).exp() * 0.09;

        left[i] = (pad_l + kick + snare + hat).clamp(-0.92, 0.92);
        right[i] = (pad_r + kick + snare + hat * 0.88).clamp(-0.92, 0.92);
    }

    write_stereo_wav_24(path, &left, &right, sr)?;
    let (peaks, transients) = compute_peaks_and_transients(&left, &right, 240);
    let pairs: Vec<(f32, f32)> = peaks.iter().map(|&p| (-p, p)).collect();
    write_peak_cache(peak_path, &pairs)?;
    Ok((peaks, transients))
}

fn ensure_starter_templates(templates_dir: &Path) -> Result<(), String> {
    // 1. Empty Studio
    let empty_dir = templates_dir.join("Empty Studio.mono");
    if !empty_dir.join("project.json").exists() {
        save_mono_bundle(&empty_dir, &build_empty_studio_json("Empty Studio"))?;
    }

    // 2. Vocal + Beat Session (with real synthesized 24-bit/48kHz WAV beat)
    let vox_dir = templates_dir.join("Vocal + Beat Session.mono");
    if !vox_dir.join("project.json").exists() {
        std::fs::create_dir_all(vox_dir.join("audio")).map_err(|e| e.to_string())?;
        std::fs::create_dir_all(vox_dir.join("peaks")).map_err(|e| e.to_string())?;
        let wav_path = vox_dir.join("audio/starter_beat_142bpm_fm.wav");
        let peak_path = vox_dir.join("peaks/starter_beat_142bpm_fm.peak");
        let (peaks, transients) = synthesize_starter_beat_wav(&wav_path, &peak_path)?;
        let json = build_vocal_beat_template_json(&peaks, &transients);
        save_mono_bundle(&vox_dir, &json)?;
    }

    // 3. Beat & 808 Lab (real MIDI drum + bass + keys multi-track production)
    let beat_dir = templates_dir.join("Beat & 808 Lab.mono");
    if !beat_dir.join("project.json").exists() {
        save_mono_bundle(&beat_dir, &build_beat_lab_template_json())?;
    }

    // 4. Mastering Suite
    let mast_dir = templates_dir.join("Mastering Suite.mono");
    if !mast_dir.join("project.json").exists() {
        save_mono_bundle(&mast_dir, &build_mastering_template_json())?;
    }

    Ok(())
}

fn master_inserts_json() -> serde_json::Value {
    json!([
      {
        "id": "plg_m_lineq", "kind": "linear-eq", "name": "LinearEQ", "vendor": "Monolith DSP",
        "bypass": false, "mode": "MidSide", "sidechainSourceId": null,
        "params": { "outputDb": 0, "scaleDb": 6, "phaseLatencySamples": 2048, "selectedBand": 2 },
        "eqBands": [
          { "id": 1, "enabled": true, "type": "hp", "freq": 28, "gain": 0, "q": 0.71, "slope": 24, "routing": "Stereo", "dynamicEnabled": false, "dynamicRange": 0 },
          { "id": 2, "enabled": true, "type": "ls", "freq": 72, "gain": 0.6, "q": 0.7, "routing": "Mid", "dynamicEnabled": false, "dynamicRange": 0 },
          { "id": 3, "enabled": true, "type": "bell", "freq": 240, "gain": -0.8, "q": 1.6, "routing": "Stereo", "dynamicEnabled": false, "dynamicRange": 0 },
          { "id": 4, "enabled": false, "type": "bell", "freq": 620, "gain": 0, "q": 1.2, "routing": "Stereo", "dynamicEnabled": false, "dynamicRange": 0 },
          { "id": 5, "enabled": true, "type": "bell", "freq": 1850, "gain": 0.5, "q": 1.1, "routing": "Mid", "dynamicEnabled": false, "dynamicRange": 0 },
          { "id": 6, "enabled": false, "type": "bell", "freq": 4400, "gain": 0, "q": 2.0, "routing": "Stereo", "dynamicEnabled": false, "dynamicRange": 0 },
          { "id": 7, "enabled": true, "type": "hs", "freq": 11500, "gain": 1.1, "q": 0.65, "routing": "Side", "dynamicEnabled": false, "dynamicRange": 0 },
          { "id": 8, "enabled": false, "type": "lp", "freq": 19800, "gain": 0, "q": 0.71, "slope": 12, "routing": "Stereo", "dynamicEnabled": false, "dynamicRange": 0 }
        ]
      },
      {
        "id": "plg_m_mb", "kind": "multiband-comp", "name": "MultiBand Comp", "vendor": "Monolith DSP",
        "bypass": false, "mode": "Stereo", "sidechainSourceId": null,
        "params": {
          "xover1Hz": 140, "xover2Hz": 1100, "xover3Hz": 5200,
          "b1Thresh": -18, "b1Ratio": 2.6, "b1Gain": 0.6, "b1Solo": false,
          "b2Thresh": -16, "b2Ratio": 2.1, "b2Gain": 0.2, "b2Solo": false,
          "b3Thresh": -19, "b3Ratio": 2.4, "b3Gain": 0.4, "b3Solo": false,
          "b4Thresh": -21, "b4Ratio": 2.8, "b4Gain": 0.8, "b4Solo": false
        }
      },
      {
        "id": "plg_m_warmth", "kind": "warmth", "name": "Warmth", "vendor": "Monolith DSP",
        "bypass": false, "mode": "MidSide", "sidechainSourceId": null,
        "params": { "circuit": "Tape", "drivePct": 22, "bias": 0.1, "mixPct": 35, "autoGain": true }
      },
      {
        "id": "plg_m_stereo", "kind": "stereofield", "name": "StereoField", "vendor": "Monolith DSP",
        "bypass": false, "mode": "MidSide", "sidechainSourceId": null,
        "params": { "lowWidthPct": 0, "midWidthPct": 104, "highWidthPct": 118, "bassMonoHz": 120, "haasMs": 0, "phaseSafe": true }
      },
      {
        "id": "plg_m_limiter", "kind": "clamp-limiter", "name": "Clamp Limiter", "vendor": "Monolith DSP",
        "bypass": false, "mode": "Stereo", "sidechainSourceId": null,
        "params": { "driveDb": 3.0, "ceilingDbtp": -1.0, "lookaheadMs": 1.5, "releaseMs": 65, "targetPreset": "spotify" }
      }
    ])
}

fn sculpt_eq_json(id: &str) -> serde_json::Value {
    json!({
      "id": id, "kind": "sculpt-eq", "name": "Sculpt EQ", "vendor": "Monolith DSP",
      "bypass": false, "mode": "Stereo", "sidechainSourceId": null,
      "params": { "outputDb": 0, "scaleDb": 18, "analyzerEnabled": true, "selectedBand": 1 },
      "eqBands": [
        { "id": 1, "enabled": true, "type": "hp", "freq": 80, "gain": 0, "q": 0.71, "slope": 18, "routing": "Stereo", "dynamicEnabled": false, "dynamicRange": 0 },
        { "id": 2, "enabled": false, "type": "bell", "freq": 220, "gain": 0, "q": 1.4, "routing": "Stereo", "dynamicEnabled": false, "dynamicRange": 0 },
        { "id": 3, "enabled": false, "type": "bell", "freq": 540, "gain": 0, "q": 1.4, "routing": "Stereo", "dynamicEnabled": false, "dynamicRange": 0 },
        { "id": 4, "enabled": false, "type": "bell", "freq": 1200, "gain": 0, "q": 1.4, "routing": "Stereo", "dynamicEnabled": false, "dynamicRange": 0 },
        { "id": 5, "enabled": false, "type": "bell", "freq": 3200, "gain": 0, "q": 1.4, "routing": "Stereo", "dynamicEnabled": false, "dynamicRange": 0 },
        { "id": 6, "enabled": false, "type": "bell", "freq": 6400, "gain": 0, "q": 2.2, "routing": "Stereo", "dynamicEnabled": false, "dynamicRange": 0 },
        { "id": 7, "enabled": false, "type": "hs", "freq": 11000, "gain": 0, "q": 0.75, "routing": "Stereo", "dynamicEnabled": false, "dynamicRange": 0 },
        { "id": 8, "enabled": false, "type": "lp", "freq": 18500, "gain": 0, "q": 0.71, "slope": 12, "routing": "Stereo", "dynamicEnabled": false, "dynamicRange": 0 }
      ]
    })
}

pub fn build_empty_studio_json(title: &str) -> String {
    let val = json!({
      "format": "monolith.project.bundle",
      "schemaVersion": 1,
      "bundleName": format!("{}.mono", sanitize_bundle_slug(title).to_lowercase().replace(' ', "_")),
      "savedAt": Utc::now().to_rfc3339(),
      "session": {
        "title": title,
        "sampleRate": 48000,
        "bitDepth": 24,
        "bpm": 120.0,
        "timeSigNum": 4,
        "timeSigDen": 4,
        "keyRoot": "C",
        "keyScale": "Minor",
        "tempoMap": [{ "beat": 0, "bpm": 120.0, "timeSigNum": 4, "timeSigDen": 4 }],
        "loopEnabled": true,
        "loopStartBeat": 0,
        "loopEndBeat": 16
      },
      "tracks": [
        {
          "id": "trk_aud_1", "index": 0, "name": "Audio 1", "kind": "audio", "color": "#C9853B",
          "inputSource": "WASAPI In 1-2", "outputBusId": "master", "trimDb": 0, "faderDb": 0, "pan": 0,
          "mute": false, "solo": false, "soloSafe": false, "recordArm": true, "inputMonitor": false, "phaseInvert": false,
          "groupId": null, "synthPatch": "analog-pad", "automationMode": "Read", "showAutomation": false,
          "automationLanes": [{ "param": "volume", "visible": true, "points": [{ "id": "ap_1", "beat": 0, "value": 0.78 }, { "id": "ap_2", "beat": 16, "value": 0.78 }] }],
          "inserts": [sculpt_eq_json("plg_aud_eq")], "sends": [], "heightPx": 88
        },
        {
          "id": "trk_midi_1", "index": 1, "name": "Glass Keys", "kind": "midi", "color": "#3690A4",
          "inputSource": "All MIDI Inputs", "outputBusId": "master", "trimDb": 0, "faderDb": -4.0, "pan": 0,
          "mute": false, "solo": false, "soloSafe": false, "recordArm": false, "inputMonitor": false, "phaseInvert": false,
          "groupId": null, "synthPatch": "glass-keys", "automationMode": "Read", "showAutomation": false,
          "automationLanes": [{ "param": "volume", "visible": true, "points": [{ "id": "ap_m1", "beat": 0, "value": 0.72 }, { "id": "ap_m2", "beat": 16, "value": 0.72 }] }],
          "inserts": [], "sends": [], "heightPx": 88
        },
        {
          "id": "master", "index": 2, "name": "Stereo Out", "kind": "master", "color": "#E59A3C",
          "inputSource": "Mix Sum", "outputBusId": "hw_out", "trimDb": 0, "faderDb": 0, "pan": 0,
          "mute": false, "solo": false, "soloSafe": true, "recordArm": false, "inputMonitor": false, "phaseInvert": false,
          "groupId": null, "synthPatch": "analog-pad", "automationMode": "Read", "showAutomation": false,
          "automationLanes": [], "inserts": master_inserts_json(), "sends": [], "heightPx": 72
        }
      ],
      "regions": [],
      "sourceBeats": [],
      "referenceTrack": { "loaded": false, "name": "", "filePath": "", "integratedLufs": -14.0, "mixIntegratedLufs": -14.0, "autoLoudnessMatch": true, "activeB": false, "gainOffsetDb": 0 },
      "directories": { "audio": [], "peaks": [] }
    });
    serde_json::to_string_pretty(&val).unwrap_or_default()
}

fn vox_inserts_json() -> serde_json::Value {
    let vt = json!({ "id": "plg_vt", "kind": "vocal-tune", "name": "VocalTune", "vendor": "Monolith DSP", "bypass": false, "mode": "Stereo", "sidechainSourceId": null, "params": { "root": "F", "scale": "Minor", "retuneSpeedMs": 14, "humanizePct": 32, "formantShift": 0, "preserveFormant": true, "mixPct": 100 } });
    let eq = sculpt_eq_json("plg_vox_eq");
    let ds = json!({ "id": "plg_deess", "kind": "de-esser", "name": "De-Esser", "vendor": "Monolith DSP", "bypass": false, "mode": "Stereo", "sidechainSourceId": null, "params": { "freqHz": 6850, "thresholdDb": -24, "rangeDb": -7.5, "topology": "Split-Band", "listen": false } });
    let gc = json!({ "id": "plg_vcomp", "kind": "glue-comp", "name": "GlueComp", "vendor": "Monolith DSP", "bypass": false, "mode": "Stereo", "sidechainSourceId": null, "params": { "circuit": "Opto", "thresholdDb": -16, "ratio": 3.5, "attackMs": 10, "releaseMs": 130, "kneeDb": 3.5, "mixPct": 90, "makeupDb": 2.0, "scHpfHz": 95 } });
    json!([vt, eq, ds, gc])
}

fn build_vocal_beat_template_json(peaks: &[f32], transients: &[f64]) -> String {
    let trans_beats: Vec<f64> = transients.iter().map(|t| (t * 16.0 * 100.0).round() / 100.0).collect();
    let trk_beat = json!({
      "id": "trk_beat", "index": 0, "name": "Instrumental Beat", "kind": "audio", "color": "#C9853B",
      "inputSource": "WAV Stereo", "outputBusId": "master", "trimDb": 0, "faderDb": -2.0, "pan": 0,
      "mute": false, "solo": false, "soloSafe": false, "recordArm": false, "inputMonitor": false, "phaseInvert": false,
      "groupId": null, "synthPatch": "analog-pad", "automationMode": "Read", "showAutomation": false,
      "automationLanes": [{ "param": "volume", "visible": true, "points": [{ "id": "ap_b1", "beat": 0, "value": 0.74 }, { "id": "ap_b2", "beat": 16, "value": 0.74 }] }],
      "inserts": [sculpt_eq_json("plg_beat_eq")], "sends": [], "heightPx": 88
    });
    let trk_vox = json!({
      "id": "trk_vox_lead", "index": 1, "name": "Lead Vocal", "kind": "audio", "color": "#3690A4",
      "inputSource": "WASAPI Mic In", "outputBusId": "trk_bus_vox", "trimDb": 0, "faderDb": 0, "pan": 0,
      "mute": false, "solo": false, "soloSafe": false, "recordArm": true, "inputMonitor": false, "phaseInvert": false,
      "groupId": "A", "synthPatch": "analog-pad", "automationMode": "Read", "showAutomation": false,
      "automationLanes": [{ "param": "volume", "visible": true, "points": [{ "id": "ap_v1", "beat": 0, "value": 0.78 }, { "id": "ap_v2", "beat": 16, "value": 0.78 }] }],
      "inserts": vox_inserts_json(),
      "sends": [{ "id": "snd_v1", "targetBusId": "trk_bus_fx", "levelDb": -14.0, "preFader": false, "enabled": true }],
      "heightPx": 92
    });
    let trk_bus_vox = json!({
      "id": "trk_bus_vox", "index": 2, "name": "Vox Bus", "kind": "aux", "color": "#38B2C4",
      "inputSource": "Bus 1-2", "outputBusId": "master", "trimDb": 0, "faderDb": 0, "pan": 0,
      "mute": false, "solo": false, "soloSafe": true, "recordArm": false, "inputMonitor": false, "phaseInvert": false,
      "groupId": null, "synthPatch": "analog-pad", "automationMode": "Read", "showAutomation": false,
      "automationLanes": [], "inserts": [], "sends": [], "heightPx": 64
    });
    let trk_bus_fx = json!({
      "id": "trk_bus_fx", "index": 3, "name": "FX Verb Return", "kind": "aux", "color": "#64748B",
      "inputSource": "Bus 3-4", "outputBusId": "master", "trimDb": 0, "faderDb": -6.0, "pan": 0,
      "mute": false, "solo": false, "soloSafe": true, "recordArm": false, "inputMonitor": false, "phaseInvert": false,
      "groupId": null, "synthPatch": "analog-pad", "automationMode": "Read", "showAutomation": false,
      "automationLanes": [],
      "inserts": [
        { "id": "plg_rvb", "kind": "horizon-reverb", "name": "Horizon Reverb", "vendor": "Monolith DSP", "bypass": false, "mode": "Stereo", "sidechainSourceId": null, "params": { "algorithm": "Plate", "preDelayMs": 24, "decaySec": 2.1, "dampingHz": 6400, "widthPct": 115, "mixPct": 100 } }
      ],
      "sends": [], "heightPx": 64
    });
    let trk_master = json!({
      "id": "master", "index": 4, "name": "Stereo Out", "kind": "master", "color": "#E59A3C",
      "inputSource": "Mix Sum", "outputBusId": "hw_out", "trimDb": 0, "faderDb": 0, "pan": 0,
      "mute": false, "solo": false, "soloSafe": true, "recordArm": false, "inputMonitor": false, "phaseInvert": false,
      "groupId": null, "synthPatch": "analog-pad", "automationMode": "Read", "showAutomation": false,
      "automationLanes": [], "inserts": master_inserts_json(), "sends": [], "heightPx": 72
    });
    let val = json!({
      "format": "monolith.project.bundle",
      "schemaVersion": 1,
      "bundleName": "vocal_beat_session.mono",
      "savedAt": Utc::now().to_rfc3339(),
      "session": {
        "title": "Vocal + Beat Session",
        "sampleRate": 48000,
        "bitDepth": 24,
        "bpm": 142.0,
        "timeSigNum": 4,
        "timeSigDen": 4,
        "keyRoot": "F",
        "keyScale": "Minor",
        "tempoMap": [{ "beat": 0, "bpm": 142.0, "timeSigNum": 4, "timeSigDen": 4 }],
        "loopEnabled": true,
        "loopStartBeat": 0,
        "loopEndBeat": 16
      },
      "tracks": [trk_beat, trk_vox, trk_bus_vox, trk_bus_fx, trk_master],
      "regions": [
        {
          "id": "reg_starter_beat", "trackId": "trk_beat", "name": "Starter Beat [142 BPM Fm].wav", "kind": "audio",
          "startBeat": 0, "durationBeats": 16, "offsetBeats": 0, "clipGainDb": 0,
          "fadeInBeats": 0, "fadeOutBeats": 0, "fadeInCurve": 0, "fadeOutCurve": 0, "crossfadeOutBeats": 0,
          "color": "#C9853B", "muted": false,
          "wavPath": "audio/starter_beat_142bpm_fm.wav",
          "peakCachePath": "peaks/starter_beat_142bpm_fm.peak",
          "detectedBpm": 142.0,
          "peaks": peaks,
          "transients": trans_beats
        }
      ],
      "sourceBeats": [],
      "referenceTrack": { "loaded": false, "name": "", "filePath": "", "integratedLufs": -14.0, "mixIntegratedLufs": -14.0, "autoLoudnessMatch": true, "activeB": false, "gainOffsetDb": 0 },
      "directories": { "audio": ["audio/starter_beat_142bpm_fm.wav"], "peaks": ["peaks/starter_beat_142bpm_fm.peak"] }
    });
    serde_json::to_string_pretty(&val).unwrap_or_default()
}

fn midi_note_json(id: &str, pitch: u8, start_beat: f64, duration_beats: f64, velocity: u8) -> serde_json::Value {
    json!({
        "id": id,
        "pitch": pitch,
        "startBeat": start_beat,
        "durationBeats": duration_beats,
        "velocity": velocity
    })
}

fn build_beat_lab_template_json() -> String {
    let drum_specs: &[(u8, f64, f64, u8)] = &[
        (36, 0.0, 0.4, 118), (36, 1.5, 0.4, 106), (38, 2.0, 0.35, 112), (36, 2.5, 0.4, 102),
        (36, 4.0, 0.4, 118), (36, 5.5, 0.4, 106), (38, 6.0, 0.35, 114),
        (42, 0.0, 0.25, 88), (42, 0.5, 0.25, 72), (42, 1.0, 0.25, 86), (42, 1.5, 0.25, 70),
        (42, 2.5, 0.25, 82), (42, 3.0, 0.25, 88), (46, 3.5, 0.45, 94),
        (42, 4.0, 0.25, 88), (42, 4.5, 0.25, 72), (42, 5.0, 0.25, 84), (42, 5.5, 0.25, 74),
        (42, 6.5, 0.25, 82), (42, 7.0, 0.25, 90), (46, 7.5, 0.45, 96),
    ];
    let drum_notes: Vec<serde_json::Value> = drum_specs
        .iter()
        .enumerate()
        .map(|(i, &(p, s, d, v))| midi_note_json(&format!("dn{}", i + 1), p, s, d, v))
        .collect();

    let sub_specs: &[(u8, f64, f64, u8)] = &[
        (41, 0.0, 3.5, 112),
        (37, 4.0, 3.5, 110),
        (39, 8.0, 3.5, 108),
        (36, 12.0, 3.5, 110),
    ];
    let sub_notes: Vec<serde_json::Value> = sub_specs
        .iter()
        .enumerate()
        .map(|(i, &(p, s, d, v))| midi_note_json(&format!("sn{}", i + 1), p, s, d, v))
        .collect();

    let pad_specs: &[(u8, f64, f64, u8)] = &[
        (53, 0.0, 3.75, 82), (60, 0.0, 3.75, 78), (63, 0.0, 3.75, 76),
        (49, 4.0, 3.75, 80), (56, 4.0, 3.75, 76), (60, 4.0, 3.75, 74),
        (51, 8.0, 3.75, 80), (58, 8.0, 3.75, 76), (63, 8.0, 3.75, 74),
        (48, 12.0, 3.75, 78), (55, 12.0, 3.75, 74), (63, 12.0, 3.75, 72),
    ];
    let pad_notes: Vec<serde_json::Value> = pad_specs
        .iter()
        .enumerate()
        .map(|(i, &(p, s, d, v))| midi_note_json(&format!("pn{}", i + 1), p, s, d, v))
        .collect();

    let trk_drums = json!({
      "id": "trk_drums", "index": 0, "name": "Studio Drum Kit", "kind": "midi", "color": "#C9853B",
      "inputSource": "All MIDI Inputs", "outputBusId": "master", "trimDb": 0, "faderDb": -1.5, "pan": 0,
      "mute": false, "solo": false, "soloSafe": false, "recordArm": true, "inputMonitor": false, "phaseInvert": false,
      "groupId": null, "synthPatch": "studio-kit", "automationMode": "Read", "showAutomation": false,
      "automationLanes": [], "inserts": [sculpt_eq_json("plg_dk_eq")], "sends": [], "heightPx": 86
    });
    let trk_808 = json!({
      "id": "trk_808", "index": 1, "name": "Sub 808 Bass", "kind": "midi", "color": "#BC4B5B",
      "inputSource": "All MIDI Inputs", "outputBusId": "master", "trimDb": 0, "faderDb": -3.5, "pan": 0,
      "mute": false, "solo": false, "soloSafe": false, "recordArm": false, "inputMonitor": false, "phaseInvert": false,
      "groupId": null, "synthPatch": "sub-808", "automationMode": "Read", "showAutomation": false,
      "automationLanes": [],
      "inserts": [{ "id": "plg_808_warm", "kind": "warmth", "name": "Warmth", "vendor": "Monolith DSP", "bypass": false, "mode": "Stereo", "sidechainSourceId": null, "params": { "circuit": "Transformer", "drivePct": 34, "bias": 0.14, "mixPct": 48, "autoGain": true } }],
      "sends": [], "heightPx": 86
    });
    let trk_pad = json!({
      "id": "trk_pad", "index": 2, "name": "Analog Pad — Fm", "kind": "midi", "color": "#6372AD",
      "inputSource": "All MIDI Inputs", "outputBusId": "master", "trimDb": 0, "faderDb": -7.5, "pan": 0,
      "mute": false, "solo": false, "soloSafe": false, "recordArm": false, "inputMonitor": false, "phaseInvert": false,
      "groupId": null, "synthPatch": "analog-pad", "automationMode": "Read", "showAutomation": false,
      "automationLanes": [], "inserts": [sculpt_eq_json("plg_pad_eq")], "sends": [], "heightPx": 86
    });
    let trk_master = json!({
      "id": "master", "index": 3, "name": "Stereo Out", "kind": "master", "color": "#E59A3C",
      "inputSource": "Mix Sum", "outputBusId": "hw_out", "trimDb": 0, "faderDb": 0, "pan": 0,
      "mute": false, "solo": false, "soloSafe": true, "recordArm": false, "inputMonitor": false, "phaseInvert": false,
      "groupId": null, "synthPatch": "analog-pad", "automationMode": "Read", "showAutomation": false,
      "automationLanes": [], "inserts": master_inserts_json(), "sends": [], "heightPx": 72
    });
    let regions = json!([
      { "id": "reg_drums_1", "trackId": "trk_drums", "name": "Main Trap Pattern (A)", "kind": "midi", "startBeat": 0, "durationBeats": 8, "offsetBeats": 0, "clipGainDb": 0, "fadeInBeats": 0, "fadeOutBeats": 0, "fadeInCurve": 0, "fadeOutCurve": 0, "crossfadeOutBeats": 0, "color": "#C9853B", "muted": false, "midiNotes": drum_notes },
      { "id": "reg_drums_2", "trackId": "trk_drums", "name": "Main Trap Pattern (B)", "kind": "midi", "startBeat": 8, "durationBeats": 8, "offsetBeats": 0, "clipGainDb": 0, "fadeInBeats": 0, "fadeOutBeats": 0, "fadeInCurve": 0, "fadeOutCurve": 0, "crossfadeOutBeats": 0, "color": "#C9853B", "muted": false, "midiNotes": drum_notes },
      { "id": "reg_808_1", "trackId": "trk_808", "name": "Sub 808 Progression", "kind": "midi", "startBeat": 0, "durationBeats": 16, "offsetBeats": 0, "clipGainDb": 0, "fadeInBeats": 0, "fadeOutBeats": 0, "fadeInCurve": 0, "fadeOutCurve": 0, "crossfadeOutBeats": 0, "color": "#BC4B5B", "muted": false, "midiNotes": sub_notes },
      { "id": "reg_pad_1", "trackId": "trk_pad", "name": "Fm7 Chords", "kind": "midi", "startBeat": 0, "durationBeats": 16, "offsetBeats": 0, "clipGainDb": 0, "fadeInBeats": 0, "fadeOutBeats": 0, "fadeInCurve": 0, "fadeOutCurve": 0, "crossfadeOutBeats": 0, "color": "#6372AD", "muted": false, "midiNotes": pad_notes }
    ]);

    let val = json!({
      "format": "monolith.project.bundle",
      "schemaVersion": 1,
      "bundleName": "beat_808_lab.mono",
      "savedAt": Utc::now().to_rfc3339(),
      "session": {
        "title": "Beat & 808 Lab",
        "sampleRate": 48000,
        "bitDepth": 24,
        "bpm": 140.0,
        "timeSigNum": 4,
        "timeSigDen": 4,
        "keyRoot": "F",
        "keyScale": "Minor",
        "tempoMap": [{ "beat": 0, "bpm": 140.0, "timeSigNum": 4, "timeSigDen": 4 }],
        "loopEnabled": true,
        "loopStartBeat": 0,
        "loopEndBeat": 16
      },
      "tracks": [trk_drums, trk_808, trk_pad, trk_master],
      "regions": regions,
      "sourceBeats": [],
      "referenceTrack": { "loaded": false, "name": "", "filePath": "", "integratedLufs": -14.0, "mixIntegratedLufs": -14.0, "autoLoudnessMatch": true, "activeB": false, "gainOffsetDb": 0 },
      "directories": { "audio": [], "peaks": [] }
    });
    serde_json::to_string_pretty(&val).unwrap_or_default()
}

fn build_mastering_template_json() -> String {
    let val = json!({
      "format": "monolith.project.bundle",
      "schemaVersion": 1,
      "bundleName": "mastering_suite.mono",
      "savedAt": Utc::now().to_rfc3339(),
      "session": {
        "title": "Mastering Suite",
        "sampleRate": 48000,
        "bitDepth": 24,
        "bpm": 120.0,
        "timeSigNum": 4,
        "timeSigDen": 4,
        "keyRoot": "C",
        "keyScale": "Major",
        "tempoMap": [{ "beat": 0, "bpm": 120.0, "timeSigNum": 4, "timeSigDen": 4 }],
        "loopEnabled": false,
        "loopStartBeat": 0,
        "loopEndBeat": 32
      },
      "tracks": [
        {
          "id": "trk_print", "index": 0, "name": "2-Track Stereo Mix", "kind": "audio", "color": "#38B2C4",
          "inputSource": "Stereo Import", "outputBusId": "master", "trimDb": 0, "faderDb": 0, "pan": 0,
          "mute": false, "solo": false, "soloSafe": false, "recordArm": false, "inputMonitor": false, "phaseInvert": false,
          "groupId": null, "synthPatch": "analog-pad", "automationMode": "Read", "showAutomation": false,
          "automationLanes": [], "inserts": [], "sends": [], "heightPx": 112
        },
        {
          "id": "master", "index": 1, "name": "Stereo Out", "kind": "master", "color": "#E59A3C",
          "inputSource": "Master Bus", "outputBusId": "hw_out", "trimDb": 0, "faderDb": 0, "pan": 0,
          "mute": false, "solo": false, "soloSafe": true, "recordArm": false, "inputMonitor": false, "phaseInvert": false,
          "groupId": null, "synthPatch": "analog-pad", "automationMode": "Read", "showAutomation": false,
          "automationLanes": [], "inserts": master_inserts_json(), "sends": [], "heightPx": 72
        }
      ],
      "regions": [],
      "sourceBeats": [],
      "referenceTrack": { "loaded": false, "name": "", "filePath": "", "integratedLufs": -14.0, "mixIntegratedLufs": -14.0, "autoLoudnessMatch": true, "activeB": false, "gainOffsetDb": 0 },
      "directories": { "audio": [], "peaks": [] }
    });
    serde_json::to_string_pretty(&val).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_discovery_never_lists_an_unpublished_recovery_or_deletes_its_data() {
        let dir = std::env::temp_dir().join(format!(
            "monolith_scan_{}_{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let token = "a0123456789bcdefa0123456789bcdef";
        let stage = dir.join(format!(".recover-{token}"));
        let valid = [
            "recover-take", ".recover-mine", ".recover-a0123456789bcdefa0123456789bcdef.mono",
            "Recovered - My mix.mono", ".recover-zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz",
        ];
        for name in valid {
            save_mono_bundle(&dir.join(name), r#"{"session":{"title":"User song"}}"#).unwrap();
        }
        save_mono_bundle(&stage, r#"{"session":{"title":"Still restoring"}}"#).unwrap();
        let listed = scan_bundle_dir(&dir, false);
        assert_eq!(listed.len(), valid.len());
        assert!(valid.iter().all(|name| listed.iter().any(|item| &item.name == name)));
        assert!(summarize_bundle(&stage, false).is_none());
        assert!(stage.join("project.json").exists());
        std::fs::rename(&stage, dir.join("Recovered - Complete.mono")).unwrap();
        assert_eq!(scan_bundle_dir(&dir, false).len(), valid.len() + 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn recovery_staging_preserves_prior_data_on_failure_and_isolates_writers() {
        let dir = std::env::temp_dir().join(format!(
            "monolith_recovery_{}_{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let path = dir.join("scratch_recovery.mono.json");
        replace_app_data(&path, |file| file.write_all(b"original")).unwrap();
        let failed = replace_app_data(&path, |file| {
            file.write_all(b"partial")?;
            Err(io::Error::other("simulated write failure"))
        });
        assert!(failed.is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"original");

        // Finish another write in between staging and committing this one.
        replace_app_data(&path, |outer| {
            outer.write_all(b"new")?;
            replace_app_data(&path, |inner| inner.write_all(b"other writer"))?;
            assert_eq!(std::fs::read(&path)?, b"other writer");
            outer.write_all(b" session")
        })
        .unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"new session");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn settings_parser_and_atomic_bundle_preserve_user_projects_across_updates() {
        assert!(parse_settings_resilient("null").is_none());
        assert!(parse_settings_resilient("[]").is_none());
        // Legacy partial settings JSON (missing new updater / last_opened_bundle fields)
        let legacy = r#"{
            "projects_root": "D:\\Studio\\MyMonolithProjects",
            "custom_plugin_paths": ["C:\\VST3"]
        }"#;
        let parsed = parse_settings_resilient(legacy).expect("should parse partial settings");
        assert_eq!(
            parsed.projects_root.as_deref(),
            Some("D:\\Studio\\MyMonolithProjects")
        );
        assert_eq!(parsed.custom_plugin_paths, vec!["C:\\VST3"]);
        assert!(parsed.auto_check_updates);

        // Atomic save_mono_bundle creates project.json + preserves .bak on second save without losing user stems
        let tmp = std::env::temp_dir().join(format!(
            "monolith_ws_preserve_{}_{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let templates_dir = tmp.join("Templates");
        std::fs::create_dir_all(&templates_dir).expect("templates dir");
        ensure_starter_templates(&templates_dir).expect("create starter templates");

        // Customize one template and confirm re-running ensure_starter_templates never overwrites it
        let custom_empty = templates_dir.join("Empty Studio.mono").join("project.json");
        std::fs::write(&custom_empty, "{\"custom\":true}").expect("write marker");
        ensure_starter_templates(&templates_dir).expect("re-run ensure templates");
        assert_eq!(
            std::fs::read_to_string(&custom_empty).unwrap(),
            "{\"custom\":true}"
        );

        let proj_dir = tmp.join("Projects").join("Track.mono");
        std::fs::create_dir_all(proj_dir.join("audio")).expect("audio dir");
        std::fs::write(proj_dir.join("audio/stem.wav"), b"RIFF").expect("user stem");
        save_mono_bundle(&proj_dir, "{\"v\":1}").expect("first save");
        save_mono_bundle(&proj_dir, "{\"v\":2}").expect("second save");
        assert_eq!(load_mono_bundle(&proj_dir).unwrap(), "{\"v\":2}");
        assert_eq!(
            std::fs::read_to_string(proj_dir.join("project.json.bak")).unwrap(),
            "{\"v\":1}"
        );
        assert!(proj_dir.join("audio/stem.wav").exists());

        // Verify Save As Copy creates independent destination with audio/peaks & keeps original untouched
        let projects_dir = tmp.join("Projects");
        let (copy_dir, copy_json) = save_bundle_to_target(
            Some(&proj_dir.to_string_lossy()),
            &projects_dir,
            "Track Remix Copy",
            r#"{"format":"monolith.project.bundle","schemaVersion":1,"session":{"title":"Track"}}"#,
            false,
            false,
        )
        .expect("save copy");
        let copy_path = PathBuf::from(&copy_dir);
        assert!(copy_path.join("audio/stem.wav").exists());
        assert_eq!(load_mono_bundle(&copy_path.join("track remix copy.monolith")).unwrap(), copy_json);
        assert_eq!(load_mono_bundle(&proj_dir.join("track.monolith")).unwrap(), r#"{"v":2}"#);
        let renamed = proj_dir.join("Song.monolith");
        std::fs::rename(proj_dir.join("track.monolith"), &renamed).unwrap();
        save_mono_bundle(&proj_dir, r#"{"v":3}"#).unwrap();
        assert_eq!(load_mono_bundle(&renamed).unwrap(), r#"{"v":3}"#);
        assert!(!proj_dir.join("Project.monolith").exists());
        std::fs::rename(&renamed,proj_dir.join("Project.monolith")).unwrap();
        let tacos=r#"{"session":{"title":"Tacos"}}"#;
        save_mono_bundle(&proj_dir,tacos).unwrap();
        assert_eq!(load_mono_bundle(&proj_dir.join("tacos.monolith")).unwrap(),tacos);
        assert_eq!(load_mono_bundle(&proj_dir).unwrap(),tacos);
        assert!(!proj_dir.join("Project.monolith").exists());
        assert!(proj_dir.exists());
        assert!(copy_json.contains("Track Remix Copy"));

        let err = save_bundle_to_target(
            Some(&proj_dir.to_string_lossy()),
            &projects_dir,
            "Track Remix Copy",
            r#"{"format":"monolith.project.bundle","schemaVersion":1,"session":{"title":"Track"}}"#,
            false,
            false,
        )
        .unwrap_err();
        assert!(err.contains("already exists"));

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
