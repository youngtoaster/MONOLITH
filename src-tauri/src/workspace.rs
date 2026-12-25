//! Persistent workspace & Projects Folder manager for Monolith DAW.
//! Handles AppData settings (`projects_root`, `recent_projects`, `audio_config`,
//! `custom_plugin_paths`), first-launch setup initialization, native Windows
//! file/folder pickers via `rfd`, starter template WAV synthesis, and `.mono`
//! project/template CRUD inside `<ProjectsFolder>/Projects/` and `<ProjectsFolder>/Templates/`.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::audio::decode::{compute_peaks_and_transients, import_audio_to_bundle, write_stereo_wav_24, ImportedAudioAsset};
use crate::audio::engine::AudioDeviceConfig;
use crate::project::publication::{move_exclusive, BundleStage};
use crate::project::bundle::{
    file_identity, load_mono_bundle, manifest_revision, project_writer, save_existing_mono_bundle, save_mono_bundle,
    save_staged_mono_bundle, write_peak_cache, Folder,
};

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
    /// Identifies the exact manifest the user saw when confirming removal.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manifest_revision: Option<String>,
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

#[cfg(target_os = "android")]
static ANDROID_DATA_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

#[cfg(target_os = "android")]
pub(crate) fn set_android_data_dir(path: PathBuf) -> io::Result<()> {
    std::fs::create_dir_all(&path)?;
    match ANDROID_DATA_DIR.set(path.clone()) {
        Ok(()) => Ok(()),
        Err(_) if ANDROID_DATA_DIR.get() == Some(&path) => Ok(()),
        Err(_) => Err(io::Error::other("Android app data directory changed")),
    }
}

#[cfg(target_os = "android")]
pub fn app_settings_dir() -> PathBuf {
    ANDROID_DATA_DIR.get().expect("Android data initialized before workspace access").clone()
}

#[cfg(not(target_os = "android"))]
pub fn app_settings_dir() -> PathBuf {
    let base = std::env::var_os("APPDATA")
        .or_else(|| std::env::var_os("LOCALAPPDATA"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    base.join(if crate::is_windows_preview_build() {
        "com.monolith.daw.preview"
    } else {
        "com.monolith.daw"
    })
}

pub fn app_settings_path() -> PathBuf {
    app_settings_dir().join("app_settings.json")
}

pub fn recovery_session_path() -> PathBuf {
    app_settings_dir().join("scratch_recovery.mono.json")
}

#[cfg(target_os = "android")]
pub fn default_projects_folder() -> PathBuf {
    app_settings_dir().join("Monolith Projects")
}
#[cfg(not(target_os = "android"))]
pub fn default_projects_folder() -> PathBuf {
    if crate::is_windows_preview_build() {
        return app_settings_dir().join("Monolith Projects");
    }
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
            return scope_preview_workspace(parsed);
        }
    }
    let bak = path.with_extension("bak.json");
    if let Ok(raw) = std::fs::read_to_string(&bak) {
        if let Some(parsed) = parse_settings_resilient(&raw) {
            return scope_preview_workspace(parsed);
        }
    }
    AppPersistedSettings::default()
}

// Never silently adopt another channel's workspace or its last-opened
// bundle, even if a user has manually copied settings into the preview dir.
fn scope_preview_workspace(mut settings: AppPersistedSettings) -> AppPersistedSettings {
    if !crate::is_windows_preview_build() { return settings; }
    let root = default_projects_folder();
    if settings.projects_root.as_deref().map(Path::new) != Some(root.as_path()) {
        settings.projects_root = None;
    }
    let canonical = root.canonicalize().ok();
    let in_preview = |value: &str| canonical.as_ref().is_some_and(|root| {
        Path::new(value).canonicalize().is_ok_and(|path| path.starts_with(root))
    });
    settings.recent_bundles.retain(|path| in_preview(path));
    if settings.last_opened_bundle.as_deref().is_some_and(|path| !in_preview(path)) {
        settings.last_opened_bundle = None;
    }
    settings
}

// Keep the last good file in place until a complete replacement is on disk.
// Each writer stages in the same directory, including concurrent app instances.
fn replace_app_data(
    path: &Path,
    write: impl FnOnce(&mut std::fs::File) -> io::Result<()>,
) -> io::Result<()> {
    stage_app_data(path, write, |tmp| std::fs::rename(tmp, path))
}

fn stage_app_data<T>(
    path: &Path,
    write: impl FnOnce(&mut std::fs::File) -> io::Result<()>,
    publish: impl FnOnce(&Path) -> io::Result<T>,
) -> io::Result<T> {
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
    let committed = staged.and_then(|()| publish(&tmp));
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

// This is the single unsaved draft protected across application updates,
// not the separate opt-in edit recovery history. Only the document that
// accepted this exact backup may retire it, after a successful Save.
#[derive(Debug, Serialize)]
pub struct RestartBackup {
    pub project_json: String,
    pub revision: String,
}

const PRIOR_BACKUP: &str = "An earlier restart backup is still available in Projects. Save this draft to a project before updating. The earlier backup was not replaced.";

fn publish_restart(path: &Path, raw: &str) -> Result<String, String> {
    let parent = path.parent().ok_or("Missing restart backup folder.")?;
    std::fs::create_dir_all(parent).map_err(|e| format!("Cannot prepare restart backup: {e}"))?;
    let _guard = project_writer(parent)?;
    if path.symlink_metadata().is_ok() {
        return Err(PRIOR_BACKUP.into());
    }
    stage_app_data(path, |file| file.write_all(raw.as_bytes()), |tmp| {
        let receipt = format!("{}:{}", file_identity(tmp)?, manifest_revision(raw));
        move_exclusive(tmp, path)?;
        Ok(receipt)
    }).map_err(|error| {
        if error.kind() == io::ErrorKind::AlreadyExists || path.symlink_metadata().is_ok() {
            PRIOR_BACKUP.into()
        } else {
            format!("Cannot save restart backup: {error}. Save the project before updating.")
        }
    })
}

fn read_restart(path: &Path) -> Result<Option<RestartBackup>, String> {
    match path.symlink_metadata() {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("Cannot check the restart backup: {e}")),
        Ok(_) if !plain_workspace_entry(path, false) => return Err("Invalid restart backup file.".into()),
        Ok(_) => {}
    }
    let identity = file_identity(path).map_err(|e| format!("Cannot identify restart backup: {e}"))?;
    let project_json = std::fs::read_to_string(path).map_err(|e| format!("Cannot read restart backup: {e}"))?;
    if !file_identity(path).is_ok_and(|id| id == identity) {
        return Err("The restart backup changed. Reopen Projects to refresh.".into());
    }
    let revision = format!("{identity}:{}", manifest_revision(&project_json));
    Ok(Some(RestartBackup { project_json, revision }))
}

fn retire_restart(path: &Path, expected: &str) -> Result<bool, String> {
    let _guard = project_writer(path.parent().ok_or("Missing restart backup folder.")?)?;
    let Some(current) = read_restart(path)? else { return Ok(true); };
    if current.revision != expected {
        return Ok(false);
    }
    std::fs::remove_file(path).map_err(|e| format!("Cannot retire restart backup: {e}"))?;
    Ok(true)
}

pub fn save_recovery_session_json(project_json: &str) -> Result<String, String> {
    publish_restart(&recovery_session_path(), project_json)
}

pub fn load_recovery_session_json() -> Result<Option<RestartBackup>, String> {
    read_restart(&recovery_session_path())
}

pub fn clear_recovery_session_json(expected_revision: &str) -> Result<bool, String> {
    retire_restart(&recovery_session_path(), expected_revision)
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
    let name = Path::new(bundle_dir).file_name().and_then(|name| name.to_str());
    if !name.is_some_and(|name| name.starts_with("Recovered - ")) {
        return Err("The restored project is no longer in Projects.".into());
    }
    record_created_project(bundle_dir)
}

// Copies are created without activating them. Only the renderer knows whether
// the user has edited or replaced the source before the worker completed.
pub fn record_created_project(bundle_dir: &str) -> Result<(), String> {
    let mut settings = load_app_settings();
    let root = settings.projects_root.as_deref().ok_or("Projects folder is unavailable.")?;
    let path = Path::new(bundle_dir);
    if path.parent() != Some(&Path::new(root).join("Projects"))
        || path.extension().and_then(|s| s.to_str()) != Some("mono")
        || !path.symlink_metadata().is_ok_and(|meta| meta.is_dir())
        || !path.join("project.json").symlink_metadata().is_ok_and(|meta| meta.is_file())
    {
        return Err("The new project is no longer in Projects.".into());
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

fn supported_bundle(doc: &serde_json::Value) -> bool {
    doc["format"] == "monolith.project.bundle"
        && doc["schemaVersion"] == 1
        && doc["session"].is_object()
        && doc["tracks"].is_array()
        && doc["regions"].is_array()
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
        manifest_revision: (supported_bundle(&val) && is_project_folder(p)).then(|| manifest_revision(&raw)),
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
    workspace_status_for(load_app_settings())
}

fn workspace_status_for(settings: AppPersistedSettings) -> WorkspaceStatus {
    let suggested = default_projects_folder().to_string_lossy().to_string();
    let valid_root = settings
        .projects_root
        .as_ref()
        .filter(|r| !r.trim().is_empty() && Path::new(r).exists())
        .cloned();

    if let Some(root) = valid_root {
        let root_path = PathBuf::from(&root);
        let trash = root_path.join(TRASH);
        let trash = trash.canonicalize().ok().filter(|_| plain_workspace_entry(&trash, true));
        let archived = |path: &Path| trash.as_ref().is_some_and(|folder| path.starts_with(folder));
        let mut projects = scan_bundle_dir(&root_path.join("Projects"), false);
        let templates = scan_bundle_dir(&root_path.join("Templates"), true);
        let mut known: std::collections::HashSet<PathBuf> = projects.iter().chain(&templates)
            .filter_map(|item| std::fs::canonicalize(&item.bundle_dir).ok()).collect();
        for path in &settings.recent_bundles {
            let dir = Path::new(path);
            if let Ok(identity) = dir.canonicalize() {
                if !archived(&identity) && known.insert(identity) {
                    if let Some(item) = summarize_bundle(dir, false) {
                        projects.push(item);
                    }
                }
            }
        }
        let last_opened_bundle = settings
            .last_opened_bundle
            .filter(|b| !b.trim().is_empty() && !is_recovery_staging(Path::new(b))
                && Path::new(b).join("project.json").exists()
                && !Path::new(b).canonicalize().is_ok_and(|path| archived(&path)));
        WorkspaceStatus {
            needs_setup: false,
            projects_root: Some(root),
            last_opened_bundle,
            suggested_default: suggested,
            bounces_dir: Some(root_path.join("Bounces").to_string_lossy().to_string()),
            library_dir: {
                let library = root_path.join("Library");
                let _ = std::fs::create_dir_all(&library);
                let _ = ensure_starter_loops(&library);
                Some(library.to_string_lossy().to_string())
            },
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
    if crate::is_windows_preview_build() && root != default_projects_folder() {
        return Err("Use the separate suggested Windows preview Projects folder.".into());
    }
    #[cfg(target_os = "android")]
    if root != default_projects_folder() {
        return Err("Choose the private MONOLITH Projects folder on Android.".into());
    }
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
    let _ = ensure_starter_loops(&root.join("Library"));

    let mut settings = load_app_settings();
    settings.projects_root = Some(root.to_string_lossy().to_string());
    save_app_settings(&settings)?;

    Ok(get_workspace_status())
}

#[derive(Clone, Copy, PartialEq)]
enum NewBundle {
    Project,
    ImportedManifest,
    Template,
}

fn duplicate_template(slug: &str) -> String {
    format!("Template \"{slug}.mono\" already exists. Choose a different template name.")
}

// A fast duplicate check avoids copying large audio unnecessarily. It is *not*
// authorization to write: publication itself is always a no-replace move.
fn template_slug(parent: &Path, title: &str) -> Result<String, String> {
    let slug = sanitize_bundle_slug(title);
    let existing = std::fs::read_dir(parent).map_err(|e| format!("Cannot list templates: {e}"))?;
    for entry in existing {
        let name = entry.map_err(|e| e.to_string())?.file_name();
        if let Some(stem) = name.to_str().and_then(|n| n.strip_suffix(".mono")) {
            if sanitize_bundle_slug(stem).eq_ignore_ascii_case(&slug) {
                return Err(duplicate_template(stem));
            }
        }
    }
    for starter in ["Vocal + Beat Session", "Beat & 808 Lab"] {
        if starter.eq_ignore_ascii_case(title) {
            return Ok(starter.into());
        }
    }
    Ok(slug)
}

fn write_new_bundle(
    source: Option<&Folder<'_>>,
    parent: &Path,
    title: &str,
    kind: NewBundle,
    raw: &str,
    copy_assets: impl FnOnce(&mut serde_json::Value, &Path) -> Result<(), String>,
) -> Result<(PathBuf, String, String), String> {
    let title = title.trim();
    if title.is_empty() {
        return Err("Enter a name for the project or template.".into());
    }
    let mut doc: serde_json::Value =
        serde_json::from_str(raw).map_err(|e| format!("Invalid project JSON: {e}"))?;
    if !supported_bundle(&doc) {
        return Err("Unsupported or incomplete project manifest.".into());
    }
    if kind == NewBundle::Project && source.is_some() {
        // Defense in depth for a direct native caller. The complete nested
        // preflight uses the renderer's shared manifest validator.
        let session = &doc["session"];
        if !session["keyRoot"].is_string()
            || !session["keyScale"].is_string()
            || !session["bpm"].as_f64().is_some_and(|bpm| bpm.is_finite() && bpm > 0.0)
        {
            return Err("Invalid template key or tempo. Choose another template or restore a valid copy.".into());
        }
    }
    let mut stage = BundleStage::new(parent)?;
    let slug = match kind {
        NewBundle::Template => template_slug(parent, title)?,
        NewBundle::ImportedManifest => sanitize_bundle_slug(title),
        NewBundle::Project => {
            doc["session"]["playheadBeat"] = json!(0);
            sanitize_bundle_slug(title)
        }
    };
    if let Some(source) = source { source.verify()?; }
    copy_assets(&mut doc, stage.path())?;
    for number in 1u32..=10_000 {
        let suffix = if number == 1 {
            String::new()
        } else {
            format!(" {number}")
        };
        // A media import is still awaiting first Save. Its default name
        // must resolve to this copy, not truncate back to the source.
        let (candidate, filename) = if kind == NewBundle::ImportedManifest && number > 1 {
            let base: String = title.chars().take(64 - suffix.len()).collect();
            let name = format!("{}{suffix}", base.trim_end());
            let filename = format!("{}.mono", sanitize_bundle_slug(&name));
            (name, filename)
        } else {
            (format!("{title}{suffix}"), format!("{slug}{suffix}.mono"))
        };
        let target = parent.join(&filename);
        if kind != NewBundle::Template && target.symlink_metadata().is_ok() {
            continue;
        }
        doc["bundleName"] = json!(filename);
        doc["savedAt"] = json!(Utc::now().to_rfc3339());
        doc["session"]["title"] = json!(candidate);
        let updated = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
        let (entry, receipt) = save_staged_mono_bundle(stage.path(), &updated)?;
        if let Some(source) = source { source.verify()?; }
        match stage.publish(&target) {
            Ok(()) => {
                Folder::source(Some(&target), Some(&receipt))?;
                return Ok((target, updated, receipt));
            }
            Err(error)
                if error.kind() == io::ErrorKind::AlreadyExists
                    || target.symlink_metadata().is_ok() =>
            {
                if kind == NewBundle::Template {
                    return Err(duplicate_template(&slug));
                }
                // Another session won this name while our media was staging.
                // Keep the audio and restamp only our private manifests.
                std::fs::remove_file(entry).map_err(|e| e.to_string())?;
                std::fs::remove_file(stage.path().join("project.json"))
                    .map_err(|e| e.to_string())?;
            }
            Err(error) => return Err(format!("Cannot publish {}: {error}", target.display())),
        }
    }
    Err("Too many projects use that name. Choose another name.".into())
}

pub fn create_and_open_empty_project(
    project_name: &str,
) -> Result<(String, String, String), String> {
    let (dir, doc, receipt) = create_unopened_project(None, project_name, None)?;
    record_last_opened_bundle(&dir);
    Ok((dir, doc, receipt))
}

// The native host caches live instances by insert ID. A new project made
// from a template must load its saved state, not a still-open source's knobs.
// Track IDs own routing, regions, notebook mix scenes and automation; leave
// those, plug-in UIDs, preset bytes and parameter IDs exactly as saved.
fn fresh_template_slots(doc: &mut serde_json::Value) -> Result<(), String> {
    use std::sync::atomic::{AtomicU32, Ordering};
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let prefix = format!(
        "template-{:016x}{:08x}{:08x}",
        Utc::now().timestamp_nanos_opt().unwrap_or_default(),
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    );
    let mut slot = 0usize;
    for track in doc["tracks"]
        .as_array_mut()
        .ok_or("Invalid template tracks.")?
    {
        let inserts = track
            .get_mut("inserts")
            .and_then(|value| value.as_array_mut())
            .ok_or("Invalid template insert list.")?;
        for insert in inserts {
            if !insert.is_object() {
                return Err("Invalid template plug-in.".into());
            }
            insert["id"] = json!(format!("{prefix}-{slot}"));
            slot += 1;
        }
    }
    Ok(())
}

const TEMPLATE_CHANGED: &str = "The template changed or is no longer available. Choose it again in Projects. No project was created.";

pub fn create_unopened_project(
    template_bundle_dir: Option<&str>,
    project_name: &str,
    expected_template_revision: Option<&str>,
) -> Result<(String, String, String), String> {
    let root = load_app_settings()
        .projects_root
        .ok_or_else(|| "Projects Folder is not configured yet.".to_string())?;
    create_project_in(
        &Path::new(&root).join("Projects"),
        template_bundle_dir.map(Path::new),
        project_name,
        expected_template_revision,
    )
}

fn create_project_in(
    projects: &Path,
    source: Option<&Path>,
    project_name: &str,
    expected_template_revision: Option<&str>,
) -> Result<(String, String, String), String> {
    // No files are created until the copy is bound to the exact document
    // checked by the renderer. Hold the source writer guard through staging
    // to serialize with MONOLITH's saves and Trash/Restore moves.
    let guard = match source {
        Some(path) if expected_template_revision.is_some() && plain_workspace_entry(path, true) => {
            Some(project_writer(path)?)
        }
        Some(_) => return Err(TEMPLATE_CHANGED.into()),
        None if expected_template_revision.is_some() => return Err(TEMPLATE_CHANGED.into()),
        None => None,
    };
    let read_checked = |folder: &Folder<'_>| -> Result<String, String> {
        if !plain_workspace_entry(folder.path, true) {
            return Err(TEMPLATE_CHANGED.into());
        }
        let raw = load_mono_bundle(folder.path).map_err(|_| TEMPLATE_CHANGED)?;
        folder.verify().map_err(|_| TEMPLATE_CHANGED)?;
        if expected_template_revision != Some(folder.receipt(&raw).as_str()) {
            return Err(TEMPLATE_CHANGED.into());
        }
        Ok(raw)
    };
    let raw = match &guard {
        Some(writer) => read_checked(&writer.folder)?,
        None => build_empty_studio_json(project_name.trim()),
    };
    let (dir, doc, receipt) = write_new_bundle(
        guard.as_ref().map(|writer| &writer.folder),
        projects,
        project_name,
        NewBundle::Project,
        &raw,
        |doc, stage| {
            if let Some(writer) = &guard {
                fresh_template_slots(doc)?;
                crate::project::media::copy_playable_template_media(doc, writer.folder.path, stage)?;
                // Also catch in-place edits by a tool that doesn't take our
                // writer lock. Errors only remove this operation's stage.
                read_checked(&writer.folder)?;
            } else {
                crate::project::media::copy_template_media(doc, None, stage)?;
            }
            Ok(())
        },
    )?;
    Ok((dir.to_string_lossy().into_owned(), doc, receipt))
}

// The user's selection may be a complete MONOLITH folder that was
// renamed. Test the direct markers only: do not read its content or
// search nested foreign projects before opening that exact session.
pub fn has_project_markers(root: &Path) -> bool {
    plain_workspace_entry(root, true)
        && plain_workspace_entry(&root.join("project.json"), false)
        && plain_workspace_entry(&root.join("audio"), true)
        && plain_workspace_entry(&root.join("peaks"), true)
}

// User-selected files and shell launch arguments are not authority to
// turn an arbitrary containing folder into a writable project. A linked
// .monolith opens the containing song, not an independent loose document.
pub fn load_selected_project(path: &Path) -> Result<(String, String, String), String> {
    const CHOOSE: &str = "Open the original .mono folder or its .monolith file. For a loose JSON backup, use File > Import / Export .mono Manifest.";
    let manifest = path.file_name().is_some_and(|name| name.eq_ignore_ascii_case("project.json"));
    let clickable = |file: &Path| file.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("monolith"));
    let root = if plain_workspace_entry(path, true) {
        path
    } else if (manifest || clickable(path)) && plain_workspace_entry(path, false) {
        path.parent().ok_or(CHOOSE)?
    } else {
        return Err(CHOOSE.into());
    };
    if !plain_workspace_entry(root, true) {
        return Err(CHOOSE.into());
    }
    // Serialize the read with in-place Save and Trash. Keep valid external
    // projects and legacy complete folders even after a folder rename.
    let writer = project_writer(root)?;
    let named = root.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("mono"));
    if !named && !has_project_markers(root) {
        return Err(CHOOSE.into());
    }
    for (name, directory) in [("project.json", false), ("audio", true), ("peaks", true), ("project.json.bak", false)] {
        let child = root.join(name);
        if plain_workspace_entry(&child, directory) {
            continue;
        }
        if !child.symlink_metadata().is_err_and(|e| e.kind() == io::ErrorKind::NotFound) {
            return Err(CHOOSE.into());
        }
    }
    for entry in std::fs::read_dir(root).map_err(|e| format!("Cannot check project entries: {e}"))? {
        let file = entry.map_err(|e| e.to_string())?.path();
        if clickable(&file) && !plain_workspace_entry(&file, false) {
            return Err(CHOOSE.into());
        }
    }
    // Loading through the directory rejects ambiguous clickable entries.
    let result = crate::project::bundle::load_open_project(root)?;
    if path != root && !std::fs::read_to_string(path).is_ok_and(|raw| raw == result.1) {
        return Err("The selected file and the project folder disagree. Keep both versions and import the JSON backup separately.".into());
    }
    writer.folder.verify()?;
    Ok(result)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum ProjectImportFormat {
    Logic,
    FlStudio,
}

impl ProjectImportFormat {
    fn label(self) -> &'static str {
        match self { Self::Logic => "Logic", Self::FlStudio => "FL Studio" }
    }
}

// Foreign imports become projects only after all required audio and the
// manifest are ready. A private, owned stage never changes workspace history.
pub(crate) struct StagedProjectImport {
    stage: BundleStage,
    projects: PathBuf,
    name: String,
    format: ProjectImportFormat,
    media: HashMap<String, String>,
}

type ProjectImportStage = (StagedProjectImport, String, HashMap<String, ImportedAudioAsset>);

pub(crate) fn stage_project_import(
    format: ProjectImportFormat,
    expected_root: Option<&str>,
    name: &str,
    sources: &[String],
    rate: u32,
    progress: impl FnMut(usize, usize, &str) -> Result<(), String>,
) -> Result<ProjectImportStage, String> {
    let root = load_app_settings().projects_root.ok_or("Choose your Projects folder first.")?;
    if expected_root.is_some_and(|expected| expected != root) {
        return Err(format!("The Projects folder changed. Try the {} import again.", format.label()));
    }
    stage_project_import_in(&Path::new(&root).join("Projects"), format, name, sources, rate, progress)
}

fn stage_project_import_in(
    projects: &Path,
    format: ProjectImportFormat,
    name: &str,
    sources: &[String],
    rate: u32,
    mut progress: impl FnMut(usize, usize, &str) -> Result<(), String>,
) -> Result<ProjectImportStage, String> {
    if !plain_workspace_entry(projects, true) {
        return Err("Choose your Projects folder first.".into());
    }
    let name = name.trim();
    if name.is_empty() || (format == ProjectImportFormat::Logic && sources.is_empty()) || sources.iter().any(|s| s.is_empty()) {
        return Err(format!("This {} project has no audio to import.", format.label()));
    }
    let stage = BundleStage::new(projects)?;
    let mut assets = HashMap::new();
    let total = sources.iter().collect::<HashSet<_>>().len();
    for source in sources {
        if assets.contains_key(source) { continue; }
        progress(assets.len(), total, source)?;
        let file = Path::new(source);
        if !plain_workspace_entry(file, false) {
            return Err(format!("{} audio is no longer available: {}", format.label(), file.display()));
        }
        // The normal session loader only sees the published WAVs, not the
        // private folder's paths. Drop the decode buffer as each file finishes.
        let asset = import_audio_to_bundle(file, stage.path(), rate).map_err(|error| {
            if format == ProjectImportFormat::FlStudio {
                let name = file.file_name().unwrap_or(file.as_os_str());
                if error.ends_with("Export it as stereo WAV and try again.") {
                    format!("Could not import FL Studio audio {name:?}: {error}")
                } else {
                    let reason = error.trim_end().trim_end_matches('.');
                    format!("Could not import FL Studio audio {name:?}: {reason}. Replace the sample with playable audio and try again.")
                }
            } else { error }
        })?;
        assets.insert(source.clone(), asset);
    }
    let media = assets.values().map(|a| (a.wav_relative_path.clone(), a.peak_relative_path.clone())).collect();
    Ok((StagedProjectImport { stage, projects: projects.to_owned(), name: name.to_owned(), format, media },
        build_empty_studio_json(name), assets))
}

#[derive(Debug, Serialize)]
pub(crate) struct PublishedProjectImport {
    pub(crate) bundle_dir: String,
    pub(crate) project_json: String,
    pub(crate) manifest_revision: String,
    pub(crate) media_revision: String,
}

impl StagedProjectImport {
    pub(crate) fn token(&self) -> String {
        self.stage.path().parent().unwrap().file_name().unwrap().to_string_lossy().into_owned()
    }

    pub(crate) fn publish(self, raw: &str) -> Result<PublishedProjectImport, String> {
        let root = load_app_settings().projects_root.ok_or("Choose your Projects folder first.")?;
        self.publish_in(&Path::new(&root).join("Projects"), raw)
    }

    fn publish_in(self, projects: &Path, raw: &str) -> Result<PublishedProjectImport, String> {
        let label = self.format.label();
        if projects != self.projects || !plain_workspace_entry(projects, true) {
            return Err(format!("The Projects folder changed. Try the {label} import again."));
        }
        let mut media_revision = None;
        let (dir, saved, receipt) = write_new_bundle(None, projects, &self.name, NewBundle::Project, raw,
            |doc, destination| {
                let invalid = format!("The {label} import no longer matches its staged audio. Import it again.");
                let listed = |field| -> Result<HashSet<&str>, String> {
                    doc["directories"][field].as_array().ok_or_else(|| invalid.clone())?
                        .iter().map(|path| path.as_str().ok_or_else(|| invalid.clone())).collect()
                };
                if listed("audio")? != self.media.keys().map(String::as_str).collect::<HashSet<_>>()
                    || listed("peaks")? != self.media.values().map(String::as_str).collect::<HashSet<_>>()
                { return Err(invalid); }
                let regions = doc["regions"].as_array().filter(|regions| !regions.is_empty())
                    .ok_or_else(|| invalid.clone())?;
                let mut used = HashSet::new();
                for clip in regions {
                    // FL can import MIDI-only arrangements and missing-media
                    // placeholders already disclosed in its confirmation.
                    // These must not point to any managed or external audio.
                    if self.format == ProjectImportFormat::FlStudio
                        && clip["wavPath"].is_null() && clip["peakCachePath"].is_null()
                        && (clip["kind"] == "midi" || (clip["kind"] == "audio" && clip["muted"] == true))
                    { continue; }
                    let wav = clip["wavPath"].as_str().ok_or_else(|| invalid.clone())?;
                    let peak = self.media.get(wav).ok_or_else(|| invalid.clone())?;
                    if clip["kind"] != "audio" || clip["peakCachePath"].as_str() != Some(peak.as_str()) {
                        return Err(invalid);
                    }
                    used.insert(wav);
                }
                if used.len() != self.media.len() { return Err(invalid); }
                media_revision = Some(crate::project::media::import_media_receipt(doc, self.stage.path())?);
                if used.is_empty() { return Ok(()); }
                if !["audio", "peaks"].iter().all(|part| plain_workspace_entry(&self.stage.path().join(part), true)) {
                    return Err(invalid);
                }
                for wav in used {
                    let path = self.stage.path().join(wav);
                    if !plain_workspace_entry(&path, false) { return Err(invalid); }
                    crate::audio::decode::check_audio_start(&path)?;
                }
                for part in ["audio", "peaks"] {
                    // Both directories are ours, on the same filesystem. The
                    // final writer still publishes the completed bundle once.
                    std::fs::rename(self.stage.path().join(part), destination.join(part))
                        .map_err(|error| format!("Cannot stage {label} {part}: {error}"))?;
                }
                Ok(())
            })?;
        Ok(PublishedProjectImport {
            bundle_dir: dir.to_string_lossy().into_owned(), project_json: saved,
            manifest_revision: receipt,
            media_revision: media_revision.ok_or("The imported project did not produce a media receipt.")?,
        })
    }
}

pub(crate) fn verify_published_project_import(
    bundle: &Path, manifest_receipt: &str, media_receipt: &str,
) -> Result<(), String> {
    let root = load_app_settings().projects_root.ok_or("Choose your Projects folder first.")?;
    verify_published_project_import_in(&Path::new(&root).join("Projects"), bundle, manifest_receipt, media_receipt)
}

fn verify_published_project_import_in(
    projects: &Path, bundle: &Path, manifest_receipt: &str, media_receipt: &str,
) -> Result<(), String> {
    const CHANGED: &str = "The imported project moved or changed before it could open. Check its location and audio, or import it again.";
    if bundle.parent() != Some(projects) || !plain_workspace_entry(projects, true) {
        return Err(CHANGED.into());
    }
    // Read only. This is a preflight, not a lock against later changes by
    // other processes. Recents is recorded separately after adoption.
    let manifest = bundle.join("project.json");
    if !plain_workspace_entry(bundle, true)
        || !["audio", "peaks"].iter().all(|kind| plain_workspace_entry(&bundle.join(kind), true))
    { return Err(CHANGED.into()); }
    let folder = Folder::source(Some(bundle), Some(manifest_receipt)).map_err(|_| CHANGED)?
        .ok_or(CHANGED)?;
    let mut entry = None;
    for item in std::fs::read_dir(bundle).map_err(|_| CHANGED)? {
        let path = item.map_err(|_| CHANGED)?.path();
        if path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("monolith")) && entry.replace(path).is_some() {
            return Err(CHANGED.into());
        }
    }
    let entry = entry.ok_or(CHANGED)?;
    let document_stamp = |path: &Path| -> Result<_, String> {
        if !plain_workspace_entry(path, false) { return Err(CHANGED.into()); }
        let stat = std::fs::symlink_metadata(path).map_err(|_| CHANGED)?;
        Ok((file_identity(path).map_err(|_| CHANGED)?, stat.len(), stat.modified().ok()))
    };
    let checked = (document_stamp(&entry)?, document_stamp(&manifest)?);
    let raw = std::fs::read_to_string(&entry).map_err(|_| CHANGED)?;
    if folder.receipt(&raw) != manifest_receipt || !std::fs::read_to_string(&manifest).is_ok_and(|mirror| mirror == raw) {
        return Err(CHANGED.into());
    }
    let doc = serde_json::from_str(&raw).map_err(|_| CHANGED)?;
    let current_media = crate::project::media::import_media_receipt(&doc, bundle)
        .map_err(|e| format!("{CHANGED} {e}"))?;
    if current_media != media_receipt || checked != (document_stamp(&entry)?, document_stamp(&manifest)?) {
        return Err(CHANGED.into());
    }
    folder.verify().map_err(|_| CHANGED.into())
}

// A JSON backup carries relative media names, not the recordings or the
// authority to write the old project. The artist selects the source folder;
// stage only the listed media and publish a distinct, unactivated copy.
pub fn import_manifest_copy(
    source: &Path,
    raw: &str,
    expected_revision: Option<&str>,
) -> Result<(String, String, String), String> {
    let root = load_app_settings().projects_root.ok_or("Choose your Projects folder first.")?;
    import_manifest_in(&Path::new(&root).join("Projects"), source, raw, expected_revision)
}

fn import_manifest_in(
    projects: &Path,
    source: &Path,
    raw: &str,
    expected_revision: Option<&str>,
) -> Result<(String, String, String), String> {
    if !projects.is_dir() {
        return Err("Choose your Projects folder first.".into());
    }
    // The old project.json may be exactly what this backup is restoring.
    // Only a real .mono directory is needed; validate every linked file below.
    if !plain_workspace_entry(source, true)
        || !source.extension().and_then(|s| s.to_str()).is_some_and(|ext| ext.eq_ignore_ascii_case("mono"))
    {
        return Err("Choose the original .mono project folder containing this backup’s audio.".into());
    }
    let guard = match expected_revision {
        Some(_) => Folder::source(Some(source), expected_revision)?,
        None => Some(Folder::open(source)?),
    };
    crate::project::media::check_copy_parent(source, projects)?;
    let doc: serde_json::Value = serde_json::from_str(raw).map_err(|e| format!("Invalid manifest: {e}"))?;
    let name = doc["session"]["title"].as_str().ok_or("Missing project title.")?;
    let (dir, saved, receipt) = write_new_bundle(
        guard.as_ref(), projects, name, NewBundle::ImportedManifest, raw,
        |doc, stage| {
            fresh_template_slots(doc)?;
            crate::project::media::copy_manifest_media(doc, source, stage)
        },
    )?;
    Ok((dir.to_string_lossy().into_owned(), saved, receipt))
}

pub fn save_project_as_template(
    source_bundle_dir: Option<&str>,
    template_name: &str,
    project_json: &str,
    expected_revision: Option<&str>,
) -> Result<WorkspaceBundleSummary, String> {
    let root = load_app_settings()
        .projects_root
        .ok_or_else(|| "Projects Folder is not configured yet.".to_string())?;
    save_template_in(
        &PathBuf::from(root).join("Templates"), source_bundle_dir.map(Path::new),
        template_name, project_json, expected_revision,
    )
}

fn save_template_in(
    templates: &Path,
    source: Option<&Path>,
    template_name: &str,
    project_json: &str,
    expected_revision: Option<&str>,
) -> Result<WorkspaceBundleSummary, String> {
    let guard = Folder::source(source, expected_revision)?;
    let (dir, _, _) = write_new_bundle(
        guard.as_ref(),
        templates,
        template_name,
        NewBundle::Template,
        project_json,
        |doc, stage| crate::project::media::copy_template_media(doc, source, stage),
    )?;
    summarize_bundle(&dir, true).ok_or_else(|| "Saved template could not be indexed.".to_string())
}

// The existence check alone can race the project/template creator. Keep
// the same duplicate prompt if another writer wins during the media copy.
fn save_to_new_destination(
    source: Option<&Folder<'_>>,
    parent: &Path,
    target: &Path,
    write: impl FnOnce(&Path) -> Result<(String, String), String>,
) -> Result<(String, String), String> {
    let duplicate = || {
        let name = target.file_name().unwrap_or_default().to_string_lossy();
        format!("A project named \"{name}\" already exists in this folder.")
    };
    if target.symlink_metadata().is_ok() {
        return Err(duplicate());
    }
    let mut stage = BundleStage::new(parent)?;
    if let Some(source) = source { source.verify()?; }
    let (updated, receipt) = write(stage.path())?;
    if let Some(source) = source { source.verify()?; }
    match stage.publish(target) {
        Ok(()) => {
            Folder::source(Some(target), Some(&receipt))?;
            Ok((updated, receipt))
        }
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists || target.symlink_metadata().is_ok() => Err(duplicate()),
        Err(error) => Err(format!("Cannot publish {}: {error}", target.display())),
    }
}

const COPY_NEEDS_DIFFERENT_DESTINATION: &str =
    "Choose a different project name or folder. A copy cannot replace the open project.";

pub fn save_bundle_to_target(
    source_bundle_dir: Option<&str>,
    projects_parent_dir: &Path,
    project_name: &str,
    project_json: &str,
    _legacy_overwrite: bool,
    expected_revision: Option<&str>,
) -> Result<(String, String, String), String> {
    let clean_title = project_name.trim();
    if clean_title.is_empty() {
        return Err("Enter a project name before saving.".to_string());
    }
    let slug = sanitize_bundle_slug(clean_title);
    let target_dir = projects_parent_dir.join(format!("{slug}.mono"));
    let src_opt = source_bundle_dir
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let same_target = src_opt.as_ref().map(|s| s == &target_dir).unwrap_or(false);

    let write = |output: &Path| -> Result<(String, String), String> {
        let mut val: serde_json::Value =
            serde_json::from_str(project_json).map_err(|e| format!("Invalid project JSON: {e}"))?;
        if !same_target {
            crate::project::media::copy_project_media(&val, src_opt.as_deref(), output)?;
        }
        val["bundleName"] = json!(format!("{slug}.mono"));
        val["savedAt"] = json!(Utc::now().to_rfc3339());
        val["session"]["title"] = json!(clean_title);
        let updated = serde_json::to_string_pretty(&val).map_err(|e| e.to_string())?;
        let (_, receipt) = if same_target {
            save_existing_mono_bundle(output, &updated, expected_revision)?
        } else {
            save_staged_mono_bundle(output, &updated)?
        };
        Ok((updated, receipt))
    };
    // Older clients can request an overwrite. Never merge another
    // folder into a project: media can be linked to the open original.
    let (updated, receipt) = if same_target {
        write(&target_dir)?
    } else {
        let guard = Folder::source(src_opt.as_deref(), expected_revision)?;
        if let Some(source) = &src_opt {
            crate::project::media::check_copy_parent(source, projects_parent_dir)?;
        }
        save_to_new_destination(guard.as_ref(), projects_parent_dir, &target_dir, write)?
    };

    // Save As always keeps its source, including temporary sessions.
    // Another open window can have saved new work into the same folder.
    Ok((target_dir.to_string_lossy().to_string(), updated, receipt))
}

#[allow(clippy::too_many_arguments)]
pub fn save_project_as_bundle(
    source_bundle_dir: Option<&str>,
    target_parent_dir: Option<&str>,
    project_name: &str,
    project_json: &str,
    switch_active: bool,
    overwrite: bool,
    expected_revision: Option<&str>,
    naming_scratch: bool,
) -> Result<(String, String, String), String> {
    let parent_dir = if let Some(custom) = target_parent_dir.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        PathBuf::from(custom)
    } else if let Some(root) = load_app_settings().projects_root {
        PathBuf::from(root).join("Projects")
    } else {
        return Err("Projects Folder is not configured yet.".to_string());
    };

    // Neither Save As nor Save Copy may become an in-place Save when a
    // proposed suffix is truncated or two titles have the same folder slug.
    // Only explicitly naming the still-open working session for the first
    // time may reuse its own folder. The writer still verifies its receipt.
    if !(switch_active && naming_scratch) {
        let file = format!("{}.mono", sanitize_bundle_slug(project_name));
        if source_bundle_dir.is_some_and(|source| Path::new(source.trim()) == parent_dir.join(file)) {
            return Err(COPY_NEEDS_DIFFERENT_DESTINATION.into());
        }
    }

    let (bundle_dir, updated, receipt) = save_bundle_to_target(
        source_bundle_dir,
        &parent_dir,
        project_name,
        project_json,
        overwrite,
        expected_revision,
    )?;

    if switch_active {
        record_last_opened_bundle(&bundle_dir);
    }
    Ok((bundle_dir, updated, receipt))
}

// A recent project can live anywhere. Only a direct, real project folder
// under Projects or Templates can be removed from the library.
fn plain_workspace_entry(path: &Path, directory: bool) -> bool {
    let Ok(meta) = path.symlink_metadata() else { return false };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return false;
        }
    }
    if directory { meta.is_dir() } else { meta.is_file() }
}

// There is no automatic expiry or purge. The source folder itself moves
// with all audio, alternate takes and user files. Each removal gets its own
// slot so two projects with the same name can coexist without a sidecar.
const TRASH: &str = ".monolith-trash-v1";

#[derive(Debug, Serialize)]
pub struct TrashedBundle {
    #[serde(flatten)]
    pub item: WorkspaceBundleSummary,
    pub trashed_at: String,
}

fn removal_stamp(slot: &Path) -> Option<DateTime<Utc>> {
    let name = slot.file_name()?.to_str()?;
    if name.len() != 32 || !name.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some(DateTime::from_timestamp_nanos(i64::from_str_radix(&name[..16], 16).ok()?))
}

fn plain_directory(path: &Path, create: bool) -> Result<bool, String> {
    if create {
        if let Err(e) = std::fs::create_dir(path) {
            if e.kind() != io::ErrorKind::AlreadyExists {
                return Err(format!("Cannot prepare Trash: {e}"));
            }
        }
    }
    if plain_workspace_entry(path, true) {
        return Ok(true);
    }
    if !create && path.symlink_metadata().is_err_and(|e| e.kind() == io::ErrorKind::NotFound) {
        return Ok(false);
    }
    Err("Trash is unavailable. Check the workspace folders.".into())
}

fn is_project_folder(path: &Path) -> bool {
    path.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| ext.eq_ignore_ascii_case("mono"))
        && plain_workspace_entry(path, true)
        && plain_workspace_entry(&path.join("project.json"), false)
}

fn read_trash(root: &Path) -> Result<Vec<TrashedBundle>, String> {
    let mut items = vec![];
    let trash = root.join(TRASH);
    if !plain_directory(&trash, false)? {
        return Ok(items);
    }
    for kind in ["Projects", "Templates"] {
        let group = trash.join(kind);
        if !plain_directory(&group, false)? {
            continue;
        }
        for entry in std::fs::read_dir(&group).map_err(|e| e.to_string())? {
            let slot = entry.map_err(|e| e.to_string())?.path();
            let Some(stamp) = removal_stamp(&slot) else { continue };
            if !plain_workspace_entry(&slot, true) { continue; }
            for entry in std::fs::read_dir(&slot).map_err(|e| e.to_string())? {
                let path = entry.map_err(|e| e.to_string())?.path();
                if !is_project_folder(&path) { continue; }
                if let Some(item) = summarize_bundle(&path, kind == "Templates") {
                    if item.manifest_revision.is_some() {
                        items.push(TrashedBundle { item, trashed_at: stamp.to_rfc3339() });
                    }
                }
            }
        }
    }
    items.sort_by(|a, b| b.trashed_at.cmp(&a.trashed_at));
    Ok(items)
}

pub fn list_workspace_trash() -> Result<Vec<TrashedBundle>, String> {
    let root = load_app_settings().projects_root.ok_or("Projects Folder is not configured.")?;
    read_trash(Path::new(&root))
}

fn move_confirmed_bundle(
    root: &Path,
    target: &Path,
    expected_revision: &str,
    active: Option<&Path>,
    playback: Option<&Path>,
    restore: bool,
) -> Result<PathBuf, String> {
    let invalid = "Only a managed .mono project or template can be moved here.";
    let parent = target.parent().ok_or(invalid)?;
    let trash = root.join(TRASH);
    let group = if restore { parent.parent().ok_or(invalid)? } else { parent };
    let kind = match group.file_name().and_then(|name| name.to_str()) {
        Some(kind @ ("Projects" | "Templates")) => kind,
        _ => return Err(invalid.into()),
    };
    let library = root.join(kind);
    let removed = trash.join(kind);
    if !plain_workspace_entry(&library, true)
        || (restore && (group != removed || removal_stamp(parent).is_none()
            || !plain_workspace_entry(&trash, true) || !plain_workspace_entry(&removed, true)
            || !plain_workspace_entry(parent, true)))
        || (!restore && parent != library)
        || !is_project_folder(target)
    {
        return Err(invalid.into());
    }
    let folder = target.canonicalize().map_err(|_| invalid)?;
    let studio = root.canonicalize().map_err(|_| invalid)?;
    if folder.ancestors().nth(if restore { 4 } else { 2 }) != Some(studio.as_path()) {
        return Err(invalid.into());
    }
    // The last successfully prepared graph may still be playing even
    // after a different project opened and failed audio preparation.
    for protected in [active, playback].into_iter().flatten() {
        let protected = protected.canonicalize()
            .map_err(|_| "Cannot verify the current project's location. Close and reopen it first.")?;
        if protected.starts_with(&folder) || folder.starts_with(protected) {
            return Err("This project is in use. Open a different project first.".into());
        }
    }
    // Serialize with Save through the last validation and the directory move.
    // The writer's identity survives a rename, even on Restore.
    let writer = project_writer(&folder)?;
    let changed = "This project changed. Reopen Projects and check it before moving it.";
    let raw = std::fs::read_to_string(folder.join("project.json")).map_err(|_| changed)?;
    if expected_revision != manifest_revision(&raw)
        || !serde_json::from_str(&raw).is_ok_and(|doc| supported_bundle(&doc))
        || load_mono_bundle(&folder).as_deref() != Ok(raw.as_str())
    {
        return Err(changed.into());
    }
    let name = target.file_name().ok_or(invalid)?;
    let destination = if restore {
        library.join(name)
    } else {
        use std::sync::atomic::{AtomicU32, Ordering};
        static SEQUENCE: AtomicU32 = AtomicU32::new(0);
        plain_directory(&trash, true)?;
        plain_directory(&removed, true)?;
        let slot = removed.join(format!(
            "{:016x}{:08x}{:08x}",
            Utc::now().timestamp_nanos_opt().ok_or("Invalid system date.")?,
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir(&slot).map_err(|e| format!("Cannot reserve space in Trash: {e}"))?;
        slot.join(name)
    };
    writer.folder.verify()?;
    match move_exclusive(&folder, &destination) {
        Ok(()) => {
            if restore {
                // Only remove the exact, now-empty slot. Never remove any
                // other files in it or search for abandoned slots to purge.
                let _ = std::fs::remove_dir(parent);
            }
            Ok(destination)
        }
        Err(error) => {
            if !restore {
                if let Some(slot) = destination.parent() { let _ = std::fs::remove_dir(slot); }
            }
            if restore && destination.symlink_metadata().is_ok() {
                return Err(format!(
                    "{} already exists. Move it elsewhere first. The copy in Trash is unchanged.",
                    name.to_string_lossy()
                ));
            }
            Err(format!("Could not move the project: {error}"))
        }
    }
}

pub fn move_workspace_bundle(
    bundle_dir: &str,
    expected_revision: &str,
    active_bundle_dir: Option<&str>,
    playback: Option<&Path>,
    restore: bool,
) -> Result<String, String> {
    let settings = load_app_settings();
    let root = settings.projects_root.as_deref().ok_or("Projects Folder is not configured.")?;
    let moved = move_confirmed_bundle(
        Path::new(root),
        Path::new(bundle_dir),
        expected_revision,
        active_bundle_dir.map(Path::new),
        playback,
        restore,
    )?;
    Ok(moved.to_string_lossy().into_owned())
}

#[cfg(not(target_os = "android"))]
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

#[cfg(target_os = "android")]
pub fn open_path_in_explorer(_path: &str) -> Result<(), String> {
    Err("Android keeps Projects in MONOLITH's private app storage. Use the Projects screen.".into())
}

#[cfg(not(target_os = "android"))]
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

#[cfg(not(target_os = "android"))]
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

#[cfg(not(target_os = "android"))]
pub fn pick_audio_file_dialog(title: &str) -> Option<String> {
    rfd::FileDialog::new()
        .set_title(title)
        .add_filter("Audio Files", &["wav", "mp3", "flac", "ogg", "m4a", "aac"])
        .pick_file()
        .map(|p| p.to_string_lossy().to_string())
}

#[cfg(not(target_os = "android"))]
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

#[cfg(not(target_os = "android"))]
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
    fn install(
        dir: PathBuf,
        build: impl FnOnce(&Path) -> Result<String, String>,
    ) -> Result<(), String> {
        // Existing and in-progress folders are never ours to replace.
        if dir.symlink_metadata().is_ok() {
            return Ok(());
        }
        let mut stage = BundleStage::new(dir.parent().ok_or("Missing template folder.")?)?;
        let raw = build(stage.path())?;
        save_mono_bundle(stage.path(), &raw)?;
        match stage.publish(&dir) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists || dir.symlink_metadata().is_ok() => Ok(()),
            Err(e) => Err(format!("Cannot create {}: {e}", dir.display())),
        }
    }
    install(templates_dir.join("Empty Studio.mono"), |_| {
        Ok(build_empty_studio_json("Empty Studio"))
    })?;
    install(templates_dir.join("Vocal + Beat Session.mono"), |stage| {
        std::fs::create_dir(stage.join("audio")).map_err(|e| e.to_string())?;
        std::fs::create_dir(stage.join("peaks")).map_err(|e| e.to_string())?;
        let wav = stage.join("audio/starter_beat_142bpm_fm.wav");
        let peak = stage.join("peaks/starter_beat_142bpm_fm.peak");
        let (peaks, transients) = synthesize_starter_beat_wav(&wav, &peak)?;
        Ok(build_vocal_beat_template_json(&peaks, &transients))
    })?;
    install(templates_dir.join("Beat & 808 Lab.mono"), |_| {
        Ok(build_beat_lab_template_json())
    })?;
    install(templates_dir.join("Mastering Suite.mono"), |_| {
        Ok(build_mastering_template_json())
    })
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
          "inputSource": "Audio input", "outputBusId": "master", "trimDb": 0, "faderDb": 0, "pan": 0,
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

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LibraryLoop {
    pub name: String,
    pub path: String,
}

fn library_dir() -> Result<PathBuf, String> {
    let status = get_workspace_status();
    status
        .library_dir
        .map(PathBuf::from)
        .ok_or_else(|| "Set your Projects Folder first so the loop library stays organized.".to_string())
}

fn ensure_starter_loops(library: &Path) -> Result<(), String> {
    std::fs::create_dir_all(library).map_err(|e| format!("Cannot create Library folder: {e}"))?;
    let loops = [
        ("Drum loop 90.wav", 90.0, LoopKind::Drums),
        ("Drum loop 120.wav", 120.0, LoopKind::Drums),
        ("Drum loop 140.wav", 140.0, LoopKind::Drums),
        ("Bass loop 120.wav", 120.0, LoopKind::Bass),
        ("Pad loop 120.wav", 120.0, LoopKind::Pad),
    ];
    for (name, bpm, kind) in loops {
        let path = library.join(name);
        if path.exists() {
            continue;
        }
        synthesize_library_loop(&path, bpm, kind)?;
    }
    Ok(())
}

#[derive(Clone, Copy)]
enum LoopKind {
    Drums,
    Bass,
    Pad,
}

fn synthesize_library_loop(path: &Path, bpm: f64, kind: LoopKind) -> Result<(), String> {
    let sr = 48_000_u32;
    let beats = 8.0_f64;
    let frames = ((beats * 60.0 / bpm) * sr as f64).round() as usize;
    let mut left = vec![0.0_f32; frames];
    let mut right = vec![0.0_f32; frames];
    let spb = sr as f64 * 60.0 / bpm;
    let mut rng = 0x51F0_1234_u32;
    let mut noise = || {
        rng ^= rng << 13;
        rng ^= rng >> 17;
        rng ^= rng << 5;
        (rng as f32 / u32::MAX as f32) * 2.0 - 1.0
    };
    for i in 0..frames {
        let beat = i as f64 / spb;
        let t = (i as f64 / sr as f64) as f32;
        let step = beat.fract();
        let sample = match kind {
            LoopKind::Drums => {
                let kick = if (beat % 1.0) < 0.08 || ((beat - 2.5).rem_euclid(4.0)) < 0.06 {
                    let env = (-(step.min((beat - 2.5).rem_euclid(4.0)) as f32) * 18.0).exp();
                    (t * 52.0 * std::f32::consts::TAU).sin() * env * 0.72
                } else { 0.0 };
                let snare = if ((beat - 1.0).rem_euclid(2.0)) < 0.05 {
                    noise() * (-(step as f32) * 22.0).exp() * 0.38
                } else { 0.0 };
                let hat = noise() * (-( (beat * 2.0).fract() as f32) * 40.0).exp() * 0.12;
                kick + snare + hat
            }
            LoopKind::Bass => {
                let freq = if beat < 4.0 { 55.0 } else { 49.0 };
                let env = 0.55 + 0.2 * (-(step as f32) * 3.0).exp();
                (t * freq * std::f32::consts::TAU).sin() * env * 0.42
            }
            LoopKind::Pad => {
                let chord = if beat < 4.0 { [220.0, 261.63, 329.63] } else { [196.0, 246.94, 293.66] };
                chord.iter().map(|freq| (t * freq * std::f32::consts::TAU).sin()).sum::<f32>() * 0.12
            }
        };
        left[i] = sample;
        right[i] = sample * 0.97;
    }
    write_stereo_wav_24(path, &left, &right, sr)
}

pub fn list_library_loops() -> Result<Vec<LibraryLoop>, String> {
    let library = library_dir()?;
    ensure_starter_loops(&library)?;
    let mut loops = Vec::new();
    let entries = std::fs::read_dir(&library).map_err(|e| format!("Cannot read the loop library: {e}"))?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        let lower = name.to_ascii_lowercase();
        if path.is_file() && [".wav", ".mp3", ".flac", ".ogg", ".m4a", ".aac"].iter().any(|ext| lower.ends_with(ext)) {
            loops.push(LibraryLoop {
                name: path.file_stem().and_then(|s| s.to_str()).unwrap_or(name).to_string(),
                path: path.to_string_lossy().to_string(),
            });
        }
    }
    loops.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(loops)
}

pub fn resolve_library_loop(source_path: &str) -> Result<PathBuf, String> {
    let library = library_dir()?.canonicalize().map_err(|e| format!("Cannot open the loop library: {e}"))?;
    let source = PathBuf::from(source_path).canonicalize().map_err(|_| "That loop is not in the Library folder.".to_string())?;
    if !source.starts_with(&library) || !source.is_file() {
        return Err("That loop is not in the Library folder.".into());
    }
    Ok(source)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project::bundle::{load_open_project, project_revision};

    struct TemplateStudio(PathBuf);
    impl TemplateStudio {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!(
                "monolith-template-{}-{}",
                std::process::id(),
                Utc::now().timestamp_nanos_opt().unwrap()
            ));
            std::fs::create_dir(&root).unwrap();
            Self(root)
        }
    }
    impl Drop for TemplateStudio {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn removal_fixture(root: &Path, name: &str) -> (PathBuf, String) {
        let folder = root.join(name);
        let raw = build_empty_studio_json("Fixture");
        save_mono_bundle(&folder, &raw).unwrap();
        std::fs::write(folder.join("audio/take.wav"), b"retain all takes").unwrap();
        (folder, manifest_revision(&raw))
    }

    #[test]
    fn selected_project_loads_clickable_and_legacy_folders_without_adopting_a_loose_document() {
        use std::fs;
        let studio = TemplateStudio::new();
        let root = &studio.0;
        let song = root.join("Song.mono");
        let raw = build_empty_studio_json("Song");
        let entry = PathBuf::from(save_mono_bundle(&song, &raw).unwrap());
        let expected = load_open_project(&song).unwrap();
        assert_eq!(load_selected_project(&entry).unwrap(), expected);
        assert_eq!(load_selected_project(&song.join("project.json")).unwrap(), expected);
        let lock = project_writer(&song).unwrap();
        assert!(load_selected_project(&entry).is_err());
        drop(lock);
        assert_eq!(load_selected_project(&song).unwrap(), expected);
        let loose = root.join("copy.monolith");
        fs::write(&loose, &raw).unwrap();
        assert!(load_selected_project(&loose).unwrap_err().contains("original .mono"));
        assert!(!root.join("project.json").exists());
        let unrelated = song.join("backup.json");
        fs::write(&unrelated, &raw).unwrap();
        assert!(load_selected_project(&unrelated).is_err());
        fs::write(song.join("project.json"), "another version").unwrap();
        assert!(load_selected_project(&song.join("project.json")).unwrap_err().contains("disagree"));
        fs::remove_file(song.join("project.json")).unwrap();
        assert_eq!(load_selected_project(&entry).unwrap(), expected);
        fs::write(song.join("project.json"), &raw).unwrap();
        let duplicate = song.join("other.monolith");
        fs::write(&duplicate, &raw).unwrap();
        assert!(load_selected_project(&entry).unwrap_err().contains("Multiple"));
        fs::remove_file(&duplicate).unwrap();
        fs::remove_file(&entry).unwrap();
        assert_eq!(load_selected_project(&song).unwrap(), expected);
        let moved = root.join("Legacy studio project");
        fs::rename(&song, &moved).unwrap();
        assert!(has_project_markers(&moved));
        assert!(!has_project_markers(root));
        fs::write(moved.join("nearby.flp"), b"unrelated").unwrap();
        fs::create_dir(moved.join("nearby.logicx")).unwrap();
        let (dir, reopened, revision) = load_selected_project(&moved).unwrap();
        assert_eq!(reopened, raw);
        assert_eq!(Path::new(&dir), moved);
        let changed = build_empty_studio_json("New name");
        let (_, saved) = save_existing_mono_bundle(&moved, &changed, Some(&revision)).unwrap();
        assert_eq!(load_selected_project(&moved).unwrap(), (dir, changed.clone(), saved.clone()));
        save_existing_mono_bundle(&moved, &raw, Some(&saved)).unwrap();
        assert_eq!(load_selected_project(&moved).unwrap().1, raw);
        assert_eq!(fs::read_to_string(&loose).unwrap(), raw);
        assert_eq!(fs::read(moved.join("nearby.flp")).unwrap(), b"unrelated");
        fs::remove_dir(moved.join("peaks")).unwrap();
        assert!(!has_project_markers(&moved));
        assert!(load_selected_project(&moved).unwrap_err().contains("original .mono"));
    }

    #[cfg(unix)]
    #[test]
    fn selected_project_rejects_linked_files_and_wrong_media_root() {
        use std::os::unix::fs::symlink;
        use std::fs;
        let studio = TemplateStudio::new();
        let song = studio.0.join("Song.mono");
        let other = studio.0.join("Other.mono");
        let raw = build_empty_studio_json("Song");
        let entry = PathBuf::from(save_mono_bundle(&song, &raw).unwrap());
        let foreign = save_mono_bundle(&other, &raw).unwrap();
        fs::remove_file(&entry).unwrap();
        symlink(&foreign, &entry).unwrap();
        assert!(load_selected_project(&song).is_err());
        assert!(load_selected_project(&entry).is_err());
        fs::remove_file(&entry).unwrap();
        fs::remove_dir(song.join("audio")).unwrap();
        symlink(other.join("audio"), song.join("audio")).unwrap();
        assert!(!has_project_markers(&song));
        assert!(load_selected_project(&song).is_err());
        assert_eq!(load_selected_project(Path::new(&foreign)).unwrap().1, raw);
    }

    #[test]
    fn logic_import_retries_after_unreadable_media_without_leaving_a_blank_project() {
        let studio = TemplateStudio::new();
        let root = &studio.0;
        let projects = root.join("Projects");
        let (prior, _) = removal_fixture(&projects, "Logic Song.mono");
        let prior_json = std::fs::read(prior.join("project.json")).unwrap();
        let prior_take = std::fs::read(prior.join("audio/take.wav")).unwrap();
        let first = root.join("first.wav");
        let second = root.join("second.caf");
        let open = |p: &Path| p.to_string_lossy().into_owned();
        let sources = [open(&first), open(&second), open(&first)];
        let source_pcm = vec![0.1; 4000];
        write_stereo_wav_24(&first, &source_pcm, &source_pcm, 44_100).unwrap();
        std::fs::write(&second, b"caff\0\x01\0\0desc").unwrap();
        let original = std::fs::read(&first).unwrap();
        for format in [ProjectImportFormat::Logic, ProjectImportFormat::FlStudio] {
            let mut seen = Vec::new();
            let failure = stage_project_import_in(&projects, format, "Logic Song", &sources, 48_000,
                |done, total, _| {
                    seen.push((done, total));
                    Ok(())
                }).err().unwrap();
            assert!(failure.ends_with("Export it as stereo WAV and try again."), "{failure}");
            assert_eq!(failure.matches("try again").count(), 1, "{failure}");
            assert!(!failure.contains("again..") && !failure.contains("AIFF"), "{failure}");
            assert_eq!(seen, [(0, 2), (1, 2)]);
            assert_eq!(std::fs::read_dir(&projects).unwrap().count(), 1);
        }
        assert_eq!(std::fs::read(prior.join("project.json")).unwrap(), prior_json);
        assert_eq!(std::fs::read(prior.join("audio/take.wav")).unwrap(), prior_take);
        assert_eq!(std::fs::read(&first).unwrap(), original);

        std::fs::write(&second, include_bytes!("../tests/fixtures/caf-alac-stereo.caf")).unwrap();
        let (pending, fresh, assets) = stage_project_import_in(&projects, ProjectImportFormat::Logic, "Logic Song", &sources, 48_000,
            |_, _, _| Ok(())).unwrap();
        assert_eq!(assets.len(), 2, "only stage each distinct source once");
        assert_eq!(scan_bundle_dir(&projects, false).len(), 1);
        assert!(pending.stage.path().join(&assets[&sources[0]].wav_relative_path).is_file());
        let mut doc: serde_json::Value = serde_json::from_str(&fresh).unwrap();
        let regions: Vec<_> = assets.values().map(|a| json!({
            "kind": "audio", "wavPath": a.wav_relative_path, "peakCachePath": a.peak_relative_path,
        })).collect();
        doc["regions"] = json!(regions);
        doc["directories"] = json!({
            "audio": assets.values().map(|a| &a.wav_relative_path).collect::<Vec<_>>(),
            "peaks": assets.values().map(|a| &a.peak_relative_path).collect::<Vec<_>>(),
        });
        let published = pending.publish_in(&projects, &doc.to_string()).unwrap();
        let dest = Path::new(&published.bundle_dir);
        let saved = published.project_json;
        let receipt = published.manifest_revision;
        assert_eq!(dest.file_name().unwrap(), "Logic Song 2.mono");
        assert_eq!(std::fs::read_dir(&projects).unwrap().count(), 2);
        assert_eq!(load_open_project(dest).unwrap().1, saved);
        Folder::source(Some(dest), Some(&receipt)).unwrap();
        assert!(assets.values().all(|a| dest.join(&a.wav_relative_path).is_file()));
        assert_eq!(std::fs::read(prior.join("project.json")).unwrap(), prior_json);
    }

    #[test]
    fn cancel_or_invalid_logic_manifest_drops_only_owned_private_media() {
        let studio = TemplateStudio::new();
        let root = &studio.0;
        let projects = root.join("Projects");
        let (prior, _) = removal_fixture(&projects, "Prior.mono");
        let orphan = projects.join(".monolith-stage-some-other-operation");
        std::fs::create_dir(&orphan).unwrap();
        let first = root.join("first.caf");
        let audio = include_bytes!("../tests/fixtures/caf-alac-stereo.caf");
        std::fs::write(&first, audio).unwrap();
        let source = first.to_string_lossy().into_owned();
        let stage = || stage_project_import_in(&projects, ProjectImportFormat::Logic, "Test", std::slice::from_ref(&source), 48_000,
            |_, _, _| Ok(())).unwrap();
        let (pending, _, _) = stage();
        let own = pending.stage.path().parent().unwrap().to_owned();
        drop(pending);
        assert!(!own.exists());
        let (pending, empty, _) = stage();
        let own = pending.stage.path().parent().unwrap().to_owned();
        assert!(pending.publish_in(&projects, &empty).is_err());
        assert!(!own.exists());
        assert_eq!(std::fs::read_dir(&projects).unwrap().count(), 2);
        assert!(prior.join("project.json").is_file() && orphan.is_dir());
        assert_eq!(std::fs::read(&first).unwrap(), audio.as_slice());
    }

    #[test]
    fn fl_import_decode_and_manifest_failures_leave_no_public_or_private_bundle_then_retry() {
        let studio = TemplateStudio::new();
        let projects = studio.0.join("Projects");
        let (prior, _) = removal_fixture(&projects, "Prior.mono");
        let prior_json = std::fs::read(prior.join("project.json")).unwrap();
        let first = studio.0.join("Lead.wav");
        let second = studio.0.join("Double.wav");
        let pcm = vec![0.25; 4000];
        write_stereo_wav_24(&first, &pcm, &pcm, 48_000).unwrap();
        std::fs::write(&second, b"not a playable WAV").unwrap();
        let sources = [first.to_string_lossy().into_owned(), second.to_string_lossy().into_owned()];
        let first_bytes = std::fs::read(&first).unwrap();
        let prior_only = || {
            assert_eq!(std::fs::read_dir(&projects).unwrap().count(), 1);
            assert_eq!(std::fs::read(prior.join("project.json")).unwrap(), prior_json);
            assert_eq!(std::fs::read(&first).unwrap(), first_bytes);
        };
        let result = stage_project_import_in(&projects, ProjectImportFormat::FlStudio, "FL Mix", &sources, 48_000,
            |completed, total, _| {
                assert_eq!(total, 2);
                assert_eq!(scan_bundle_dir(&projects, false).len(), 1);
                if completed == 1 {
                    let media = std::fs::read_dir(&projects).unwrap().map(Result::unwrap)
                        .find(|e| e.file_name().to_string_lossy().starts_with(".monolith-stage-")).unwrap()
                        .path().join("bundle/audio");
                    assert_eq!(std::fs::read_dir(media).unwrap().count(), 1);
                }
                Ok(())
            });
        assert!(result.err().unwrap().contains("Double.wav"));
        prior_only();

        write_stereo_wav_24(&second, &pcm, &pcm, 44_100).unwrap();
        let stage = || stage_project_import_in(&projects, ProjectImportFormat::FlStudio,
            "FL Mix", &sources, 48_000, |_, _, _| Ok(())).unwrap();
        let (pending, raw, _) = stage();
        assert!(pending.publish_in(&projects, &raw).unwrap_err().contains("staged audio"));
        prior_only();
        let (pending, raw, assets) = stage();
        let mut doc: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let mut regions: Vec<_> = assets.values().map(|a| json!({
            "kind": "audio", "wavPath": a.wav_relative_path, "peakCachePath": a.peak_relative_path,
        })).collect();
        regions.extend([json!({"kind": "midi", "midiNotes": []}), json!({"kind":"audio", "muted": true})]);
        doc["regions"] = json!(regions);
        doc["directories"] = json!({
            "audio": assets.values().map(|a| &a.wav_relative_path).collect::<Vec<_>>(),
            "peaks": assets.values().map(|a| &a.peak_relative_path).collect::<Vec<_>>(),
        });
        let published = pending.publish_in(&projects, &doc.to_string()).unwrap();
        let path = published.bundle_dir;
        assert_eq!(load_open_project(Path::new(&path)).unwrap(),
            (path.clone(), published.project_json, published.manifest_revision));
        assert_eq!(std::fs::read_dir(&projects).unwrap().count(), 2);
        assert!(assets.values().all(|a| Path::new(&path).join(&a.wav_relative_path).is_file()));
        assert_eq!(std::fs::read(prior.join("project.json")).unwrap(), prior_json);
        assert_eq!(std::fs::read(&first).unwrap(), first_bytes);
    }

    #[test]
    fn fl_import_checks_its_destination_and_keeps_media_free_midi_and_muted_placeholders() {
        let studio = TemplateStudio::new();
        let projects = studio.0.join("Projects");
        let elsewhere = studio.0.join("Second Projects");
        std::fs::create_dir(&projects).unwrap();
        std::fs::create_dir(&elsewhere).unwrap();
        let unrelated = projects.join(".monolith-stage-another-operation");
        std::fs::create_dir(&unrelated).unwrap();
        let stage = || stage_project_import_in(&projects, ProjectImportFormat::FlStudio,
            "FL Pattern bank", &[], 48_000, |_, _, _| Ok(())).unwrap();
        let (pending, raw, assets) = stage();
        assert!(assets.is_empty());
        let mut doc: serde_json::Value = serde_json::from_str(&raw).unwrap();
        doc["regions"] = json!([{"kind":"midi", "midiNotes":[]}, {"kind":"audio", "muted":true}]);
        assert!(pending.publish_in(&elsewhere, &doc.to_string()).unwrap_err().contains("folder changed"));
        assert_eq!(std::fs::read_dir(&projects).unwrap().count(), 1);
        assert_eq!(std::fs::read_dir(&elsewhere).unwrap().count(), 0);

        let (pending, _, _) = stage();
        doc["regions"][1]["muted"] = json!(false);
        assert!(pending.publish_in(&projects, &doc.to_string()).is_err());
        assert_eq!(std::fs::read_dir(&projects).unwrap().count(), 1);
        let (pending, _, _) = stage();
        doc["regions"][1]["muted"] = json!(true);
        let published = pending.publish_in(&projects, &doc.to_string()).unwrap();
        assert!(Path::new(&published.bundle_dir).join("audio").is_dir());
        assert!(unrelated.is_dir());
        assert_eq!(std::fs::read_dir(&projects).unwrap().count(), 2);
    }

    #[test]
    fn import_preflight_rejects_moved_folder_rewritten_manifest_and_missing_or_replaced_audio() {
        use std::fs;
        let studio = TemplateStudio::new();
        let projects = studio.0.join("Projects");
        fs::create_dir(&projects).unwrap();
        let sample = studio.0.join("Lead.wav");
        write_stereo_wav_24(&sample, &[0.2; 1024], &[0.2; 1024], 48_000).unwrap();
        let source = sample.to_string_lossy().into_owned();
        let (stage, raw, assets) = stage_project_import_in(&projects, ProjectImportFormat::FlStudio,
            "FL Ready", std::slice::from_ref(&source), 48_000, |_, _, _| Ok(())).unwrap();
        let asset = &assets[&source];
        let mut doc: serde_json::Value = serde_json::from_str(&raw).unwrap();
        doc["regions"] = json!([{"kind":"audio","wavPath":asset.wav_relative_path,"peakCachePath":asset.peak_relative_path}]);
        doc["directories"] = json!({"audio":[asset.wav_relative_path],"peaks":[asset.peak_relative_path]});
        let published = stage.publish_in(&projects, &doc.to_string()).unwrap();
        let path = Path::new(&published.bundle_dir);
        let mirror = path.join("project.json");
        let entry = path.join("fl ready.monolith");
        let verify = || verify_published_project_import_in(&projects, path, &published.manifest_revision, &published.media_revision);
        let list = || fs::read_dir(path).unwrap().map(|e| e.unwrap().file_name()).collect::<HashSet<_>>();
        let files = list();
        let before = (fs::read(&entry).unwrap(), fs::read(&mirror).unwrap());
        verify().unwrap();
        assert_eq!(list(), files);
        assert_eq!((fs::read(&entry).unwrap(), fs::read(&mirror).unwrap()), before);
        let original_id = file_identity(&mirror).unwrap();
        fs::write(&mirror, b"same folder and same file id, different manifest").unwrap();
        assert_eq!(file_identity(&mirror).unwrap(), original_id);
        assert!(verify().unwrap_err().contains("moved or changed"));
        let rewritten = build_empty_studio_json("Later edit");
        fs::write(&mirror, &rewritten).unwrap();
        fs::write(&entry, &rewritten).unwrap();
        Folder::source(Some(path), Some(&published.manifest_revision)).unwrap();
        assert!(verify().unwrap_err().contains("moved or changed"));
        fs::write(&entry, &before.0).unwrap();
        fs::write(&mirror, &before.1).unwrap();
        verify().unwrap();

        let wave = path.join(&asset.wav_relative_path);
        let parked = studio.0.join("original-managed.wav");
        fs::rename(&wave, &parked).unwrap();
        assert!(verify().unwrap_err().contains("Cannot read audio/"));
        fs::copy(&parked, &wave).unwrap();
        assert!(verify().unwrap_err().contains("moved or changed"));
        fs::remove_file(&wave).unwrap();
        fs::rename(&parked, &wave).unwrap();
        verify().unwrap();

        let moved = studio.0.join("Moved ready copy.mono");
        fs::rename(path, &moved).unwrap();
        assert!(verify().unwrap_err().contains("moved or changed"));
        save_mono_bundle(path, &published.project_json).unwrap();
        for relative in [&asset.wav_relative_path, &asset.peak_relative_path] {
            fs::copy(moved.join(relative), path.join(relative)).unwrap();
        }
        assert!(verify().unwrap_err().contains("moved or changed"));
        assert_eq!(fs::read(moved.join("project.json")).unwrap(), before.1);
        verify_published_project_import_in(&studio.0, &moved, &published.manifest_revision, &published.media_revision).unwrap();
    }

    #[test]
    fn importing_manifest_stages_an_independent_copy_and_preserves_the_original_and_playhead() {
        use std::fs;
        let studio = TemplateStudio::new();
        let root = &studio.0;
        let (source, _) = removal_fixture(root, "Song.mono");
        let (_, original, expected) = load_open_project(&source).unwrap();
        fs::write(source.join("project.json.bak"), b"older edit").unwrap();
        let mut backup: serde_json::Value = serde_json::from_str(&original).unwrap();
        backup["session"]["title"] = json!("Song");
        backup["session"]["playheadBeat"] = json!(7.25);
        backup["tracks"][0]["inserts"] = json!([{"id":"old","stateChunkB64":"U29uZw=="}]);
        backup["regions"] = json!([{"wavPath":"audio/voice.wav"}]);
        backup["directories"] = json!({
            "audio":["audio/voice.wav"], "peaks":["peaks/empty.peak", "peaks/absent.peak"]
        });
        fs::write(source.join("peaks/empty.peak"), []).unwrap();
        let raw = backup.to_string();
        let restore = || import_manifest_in(root, &source, &raw, Some(&expected));
        assert!(restore().unwrap_err().contains("voice.wav"));
        assert_eq!(fs::read_dir(root).unwrap().count(), 1);
        let wave = source.join("audio/voice.wav");
        for invalid in [&b""[..], b"an interrupted recording with no WAV header"] {
            fs::write(&wave, invalid).unwrap();
            assert!(restore().unwrap_err().contains("voice.wav"));
            assert_eq!(fs::read_dir(root).unwrap().count(), 1);
        }
        let spec = hound::WavSpec {
            channels: 2, sample_rate: 48_000, bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        hound::WavWriter::create(&wave, spec).unwrap().finalize().unwrap();
        assert!(fs::metadata(&wave).unwrap().len() > 0);
        assert!(restore().unwrap_err().contains("voice.wav"));
        assert_eq!(fs::read_dir(root).unwrap().count(), 1);
        assert_eq!(load_mono_bundle(&source).unwrap(), original);
        assert_eq!(fs::read(source.join("project.json.bak")).unwrap(), b"older edit");
        synthesize_starter_beat_wav(&wave, &source.join("peaks/voice.peak")).unwrap();
        let (dir, imported, receipt) = restore().unwrap();
        let copy = root.join("Song 2.mono");
        assert!(!copy.join("peaks/empty.peak").exists());
        assert_eq!(Path::new(&dir), copy);
        assert_eq!(load_open_project(&copy).unwrap(), (dir, imported.clone(), receipt));
        let doc: serde_json::Value = serde_json::from_str(&imported).unwrap();
        assert_eq!(doc["session"]["playheadBeat"], 7.25);
        assert_ne!(doc["tracks"][0]["inserts"][0]["id"], "old");
        assert_eq!(doc["tracks"][0]["inserts"][0]["stateChunkB64"], "U29uZw==");
        let copied = copy.join("audio/voice.wav");
        assert_eq!(fs::read(&wave).unwrap(), fs::read(&copied).unwrap());
        assert!(!copy.join("audio/take.wav").exists());
        fs::write(&copied, b"new take in copy").unwrap();
        assert!(fs::metadata(&wave).unwrap().len() > 1_000_000);
        assert_eq!(load_mono_bundle(&source).unwrap(), original);
        assert_eq!(fs::read(source.join("project.json.bak")).unwrap(), b"older edit");
        fs::rename(&source, root.join("Archived.mono")).unwrap();
        save_mono_bundle(&source, &original).unwrap();
        fs::write(&wave, b"different song").unwrap();
        assert!(restore().unwrap_err().contains("original project folder"));
        assert!(!root.join("Song 3.mono").exists());

        // A separately chosen source can supply the recordings even when
        // only the JSON backup survived. Never repair the source in place.
        let orphan = root.join("Media only.mono");
        fs::create_dir_all(orphan.join("audio")).unwrap();
        let archived = root.join("Archived.mono/audio/voice.wav");
        fs::copy(&archived, orphan.join("audio/voice.wav")).unwrap();
        let (new_folder, _, _) = import_manifest_in(root, &orphan, &raw, None).unwrap();
        assert_eq!(fs::read(Path::new(&new_folder).join("audio/voice.wav")).unwrap(), fs::read(&archived).unwrap());
        assert!(!orphan.join("project.json").exists());
    }

    #[test]
    fn importing_manifest_keeps_first_save_collision_suffix_inside_the_name_budget() {
        use std::fs;
        let studio = TemplateStudio::new();
        let root = &studio.0;
        let title = "A".repeat(64);
        let source = root.join(format!("{title}.mono"));
        let mut doc: serde_json::Value =
            serde_json::from_str(&build_empty_studio_json(&title)).unwrap();
        doc["regions"] = json!([{"wavPath":"audio/voice.wav"}]);
        doc["directories"] = json!({"audio":["audio/voice.wav"], "peaks":[]});
        let raw = doc.to_string();
        save_mono_bundle(&source, &raw).unwrap();
        let wave = source.join("audio/voice.wav");
        crate::audio::decode::write_stereo_wav_24(&wave, &[0.4], &[-0.4], 48_000).unwrap();
        let original_wave = fs::read(&wave).unwrap();
        let original = load_open_project(&source).unwrap();
        for number in 2..=3 {
            let (copy, imported, receipt) =
                import_manifest_in(root, &source, &raw, Some(&original.2)).unwrap();
            let name = format!("{} {number}", "A".repeat(62));
            assert_eq!(Path::new(&copy), root.join(format!("{name}.mono")));
            let parsed: serde_json::Value = serde_json::from_str(&imported).unwrap();
            assert_eq!(parsed["session"]["title"], name);
            let (saved, _, _) =
                save_bundle_to_target(Some(&copy), root, &name, &imported, false, Some(&receipt)).unwrap();
            assert_eq!(saved, copy);
            assert_eq!(fs::read(Path::new(&saved).join("audio/voice.wav")).unwrap(), original_wave);
            assert_eq!(load_open_project(&source).unwrap(), original);
            assert_eq!(fs::read(&wave).unwrap(), original_wave);
        }
    }

    #[test]
    fn stale_save_cannot_recreate_a_trashed_project_or_replace_a_new_occupant() {
        let studio = TemplateStudio::new();
        let root = &studio.0;
        let parent = root.join("Projects");
        let (folder, summary) = removal_fixture(&parent, "Mix.mono");
        let (_, source, accepted) = load_open_project(&folder).unwrap();
        let archive = move_confirmed_bundle(root, &folder, &summary, None, None, false).unwrap();
        let local_edit = build_empty_studio_json("Local edits");
        let check = || {
            assert!(save_existing_mono_bundle(&folder, &local_edit, Some(&accepted)).is_err());
            assert!(save_bundle_to_target(
                folder.to_str(),
                &parent,
                "Mix",
                &local_edit,
                true,
                Some(&accepted)
            )
            .is_err());
            assert_eq!(load_mono_bundle(&archive).unwrap(), source);
            assert_eq!(
                std::fs::read(archive.join("audio/take.wav")).unwrap(),
                b"retain all takes"
            );
        };
        check();
        assert!(!folder.exists());
        let replacement = build_empty_studio_json("Other window");
        save_mono_bundle(&folder, &replacement).unwrap();
        std::fs::write(folder.join("audio/different.wav"), b"other audio").unwrap();
        let before = std::fs::read_dir(&folder).unwrap().count();
        check();
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), before);
        assert_eq!(load_mono_bundle(&folder).unwrap(), replacement);
        assert_eq!(
            std::fs::read_to_string(folder.join("project.json")).unwrap(),
            replacement
        );
        assert!(!folder.join("project.json.bak").exists());
        assert_eq!(
            std::fs::read(folder.join("audio/different.wav")).unwrap(),
            b"other audio"
        );
        let error = save_bundle_to_target(
            folder.to_str(), &parent, "Separate", &local_edit, false, Some(&accepted),
        ).unwrap_err();
        assert!(error.contains("original project folder") && !error.contains("Save As"));
        assert!(!parent.join("Separate.mono").exists());
    }

    #[test]
    fn trash_and_restore_serialize_with_a_real_save_lock() {
        let studio = TemplateStudio::new();
        let root = &studio.0;
        let (folder, summary) = removal_fixture(root, "Projects/Song.mono");
        let (_, source, accepted) = load_open_project(&folder).unwrap();
        let move_it = |path: &Path, restore| {
            move_confirmed_bundle(root, path, &summary, None, None, restore)
        };
        let lock = project_writer(&folder).unwrap();
        assert!(move_it(&folder, false).unwrap_err().contains("another window"));
        assert!(!root.join(TRASH).exists());
        assert_eq!(load_mono_bundle(&folder).unwrap(), source);
        drop(lock);
        let archived = move_it(&folder, false).unwrap();
        assert!(!folder.exists());
        let lock = project_writer(&archived).unwrap();
        assert!(move_it(&archived, true).unwrap_err().contains("another window"));
        assert_eq!(load_mono_bundle(&archived).unwrap(), source);
        assert!(!folder.exists());
        drop(lock);
        assert_eq!(move_it(&archived, true).unwrap(), folder);
        // A move back to the original path preserves the folder's identity.
        let update = build_empty_studio_json("Latest");
        save_existing_mono_bundle(&folder, &update, Some(&accepted)).unwrap();
        assert_eq!(load_mono_bundle(&folder).unwrap(), update);
        assert_eq!(std::fs::read_to_string(folder.join("project.json.bak")).unwrap(), source);
        assert_eq!(std::fs::read(folder.join("audio/take.wav")).unwrap(), b"retain all takes");
    }

    #[test]
    fn a_duplicate_manifest_in_a_replacement_folder_cannot_supply_another_take() {
        use std::fs;
        let studio = TemplateStudio::new();
        let root = &studio.0;
        let parent = root.join("Projects");
        let templates = root.join("Templates");
        let song = parent.join("Song.mono");
        let mut doc: serde_json::Value = serde_json::from_str(&build_empty_studio_json("Song")).unwrap();
        doc["directories"]["audio"] = json!(["audio/Lead.wav"]);
        doc["regions"] = json!([{"wavPath":"audio/Lead.wav"}]);
        let original = doc.to_string();
        let audio = "audio/Lead.wav";
        let wave = |folder: &Path, level: f32| {
            let path = folder.join(audio);
            write_stereo_wav_24(&path, &[level; 512], &[-level; 512], 48000).unwrap();
            fs::read(path).unwrap()
        };
        save_mono_bundle(&song, &original).unwrap();
        let before = wave(&song, 0.23);
        let (_, _, accepted) = load_open_project(&song.join("song.monolith")).unwrap();
        let archive = move_confirmed_bundle(
            root, &song, &manifest_revision(&original), None, None, false,
        ).unwrap();
        doc["session"]["notebook"] = json!({"lyrics":"Unsaved local line"});
        let edits = doc.to_string();
        save_mono_bundle(&song, &build_empty_studio_json("Prior")).unwrap();
        let replacement = wave(&song, 0.67);
        assert_ne!(replacement, before);
        for identity in [&original, &build_empty_studio_json("Different project")] {
            save_mono_bundle(&song, identity).unwrap();
            let backup = fs::read(song.join("project.json.bak")).unwrap();
            let error = save_existing_mono_bundle(&song, &edits, Some(&accepted)).unwrap_err();
            assert!(error.contains("original project folder") && !error.contains("Save As"), "{error}");
            for switch in [false, true] {
                let error = save_project_as_bundle(
                    song.to_str(), parent.to_str(), "Separate", &edits, switch, false, Some(&accepted), false,
                ).unwrap_err();
                assert!(error.contains("original project folder") && !error.contains("Save As"));
                assert!(!parent.join("Separate.mono").exists());
            }
            assert!(save_template_in(&templates, Some(&song), "Vocals", &edits, Some(&accepted)).is_err());
            assert!(!templates.join("Vocals.mono").exists());
            assert_eq!(load_mono_bundle(&song).unwrap(), *identity);
            assert_eq!(fs::read_to_string(song.join("project.json")).unwrap(), *identity);
            assert_eq!(fs::read(song.join("project.json.bak")).unwrap(), backup);
            assert_eq!(fs::read(song.join(audio)).unwrap(), replacement);
            assert_eq!(load_mono_bundle(&archive).unwrap(), original);
            assert_eq!(fs::read(archive.join(audio)).unwrap(), before);
        }
    }

    #[test]
    fn a_newer_edit_in_the_original_folder_allows_independent_preservation() {
        let studio = TemplateStudio::new();
        let parent = &studio.0;
        let song = parent.join("Song.mono");
        let mut doc: serde_json::Value = serde_json::from_str(&build_empty_studio_json("Song")).unwrap();
        doc["directories"]["audio"] = json!(["audio/Lead.wav"]);
        let original = doc.to_string();
        save_mono_bundle(&song, &original).unwrap();
        std::fs::write(song.join("audio/Lead.wav"), b"original performance").unwrap();
        let (_, _, first) = load_open_project(&song).unwrap();
        doc["session"]["notebook"] = json!({"lyrics":"Other window"});
        let other = doc.to_string();
        save_existing_mono_bundle(&song, &other, Some(&first)).unwrap();
        doc["session"]["notebook"] = json!({"lyrics":"Local version"});
        let local = doc.to_string();
        assert!(save_existing_mono_bundle(&song, &local, Some(&first)).unwrap_err().contains("Save As"));
        assert!(save_bundle_to_target(song.to_str(), parent, "No receipt", &local, false, None).is_err());
        let (copy, raw, _) = save_bundle_to_target(
            song.to_str(), parent, "Separate", &local, false, Some(&first),
        ).unwrap();
        let template = save_template_in(&parent.join("Templates"), Some(&song), "Reusable", &local, Some(&first)).unwrap();
        for dest in [copy, template.bundle_dir] {
            assert_eq!(std::fs::read(Path::new(&dest).join("audio/Lead.wav")).unwrap(), b"original performance");
            assert!(load_mono_bundle(Path::new(&dest)).unwrap().contains("Local version"));
        }
        assert!(raw.contains("Local version"));
        assert_eq!(load_mono_bundle(&song).unwrap(), other);
        assert_eq!(std::fs::read_to_string(song.join("project.json.bak")).unwrap(), original);
    }

    #[test]
    fn a_source_replaced_during_staging_cannot_publish_a_copy_or_template() {
        for template in [false, true] {
            let studio = TemplateStudio::new();
            let root = &studio.0;
            let (source, _) = removal_fixture(root, "Source.mono");
            let target = root.join("Separate.mono");
            let doc = load_mono_bundle(&source).unwrap();
            let guard = Folder::open(&source).unwrap();
            let replace = || {
                std::fs::rename(&source, root.join("Older.mono")).unwrap();
                save_mono_bundle(&source, &doc).unwrap();
                std::fs::write(source.join("audio/take.wav"), b"another take").unwrap();
            };
            if template {
                let error = write_new_bundle(
                    Some(&guard), root, "Separate", NewBundle::Template, &doc,
                    |_, _| { replace(); Ok(()) },
                ).unwrap_err();
                assert!(error.contains("moved or was replaced"));
            } else {
                let error = save_to_new_destination(Some(&guard), root, &target, |stage| {
                    let (_, receipt) = save_staged_mono_bundle(stage, &doc)?;
                    replace();
                    Ok((doc.clone(), receipt))
                }).unwrap_err();
                assert!(error.contains("moved or was replaced"));
            }
            assert!(!target.exists());
            assert_eq!(std::fs::read_dir(root).unwrap().count(), 2);
            assert_eq!(std::fs::read(root.join("Older.mono/audio/take.wav")).unwrap(), b"retain all takes");
            assert_eq!(std::fs::read(source.join("audio/take.wav")).unwrap(), b"another take");
        }
    }

    #[test]
    fn a_committed_receipt_can_never_authorize_a_later_occupant() {
        use std::fs;
        let studio = TemplateStudio::new();
        let parent = &studio.0;
        let title = "Original";
        let (source, raw, received) = write_new_bundle(
            None, parent, title, NewBundle::Project, &build_empty_studio_json(title),
            |_, _| Ok(()),
        ).unwrap();
        assert_eq!(received, load_open_project(&source).unwrap().2);
        fs::write(source.join("audio/Lead.wav"), b"source performance").unwrap();
        let (path, published, receipt) = save_bundle_to_target(
            source.to_str(), parent, "Version", &raw, false, Some(&received),
        ).unwrap();
        let copy = Path::new(&path);
        let archived = parent.join("Archived.mono");
        // The directory is already visible; simulate a competing move before
        // the command serializes its response and the next copy begins.
        fs::rename(copy, &archived).unwrap();
        save_mono_bundle(copy, &published).unwrap();
        fs::write(copy.join("audio/Lead.wav"), b"another performance").unwrap();
        assert_eq!(receipt, load_open_project(&archived).unwrap().2);
        assert_ne!(receipt, load_open_project(copy).unwrap().2);
        assert!(Folder::source(Some(copy), Some(&receipt)).is_err());
        assert!(save_bundle_to_target(
            copy.to_str(), parent, "Rescue", &published, false, Some(&receipt),
        ).is_err());
        assert!(!parent.join("Rescue.mono").exists());
        assert_eq!(fs::read(archived.join("audio/Lead.wav")).unwrap(), b"source performance");
        assert_eq!(fs::read(copy.join("audio/Lead.wav")).unwrap(), b"another performance");
    }

    #[test]
    fn only_the_confirmed_inactive_library_entry_can_be_removed() {
        let studio = TemplateStudio::new();
        let root = &studio.0;
        let (current, _) = removal_fixture(root, "Projects/Current.mono");
        let (playing, _) = removal_fixture(root, "Projects/Playing.mono");
        let (other, revision) = removal_fixture(root, "Projects/Other.mono");
        let remove = |target: &Path, revision: &str| {
            move_confirmed_bundle(root, target, revision, Some(&current), Some(&playing), false)
        };
        for protected in [&current, &playing] {
            let item = summarize_bundle(protected, false).unwrap();
            let error = remove(protected, &item.manifest_revision.unwrap()).unwrap_err();
            assert!(error.contains("in use"));
            assert_eq!(std::fs::read(protected.join("audio/take.wav")).unwrap(), b"retain all takes");
        }
        assert!(remove(&other, "").is_err());
        let mut edited: serde_json::Value =
            serde_json::from_str(&load_mono_bundle(&other).unwrap()).unwrap();
        // Same save time and name, new musical content: older approval cannot apply.
        edited["session"]["bpm"] = json!(142);
        save_mono_bundle(&other, &edited.to_string()).unwrap();
        assert!(remove(&other, &revision).unwrap_err().contains("changed"));
        assert!(other.join("audio/take.wav").is_file());
        let approved = summarize_bundle(&other, false).unwrap().manifest_revision.unwrap();
        remove(&other, &approved).unwrap();
        assert!(!other.exists());
        assert!(current.is_dir() && playing.is_dir());
        let (template, revision) = removal_fixture(root, "Templates/Voice.mono");
        remove(&template, &revision).unwrap();
        assert!(!template.exists());
    }

    #[test]
    fn trash_restores_the_entire_original_folder_and_never_replaces_a_newer_project() {
        for kind in ["Projects", "Templates"] {
            let studio = TemplateStudio::new();
            let root = &studio.0;
            let name = format!("{kind}/Voice.mono");
            let (original, revision) = removal_fixture(root, &name);
            let manifest = load_mono_bundle(&original).unwrap();
            std::fs::write(original.join("lyric notes.txt"), b"extra").unwrap();
            std::fs::write(original.join("peaks/noise.peak"), b"cached").unwrap();
            let archived = move_confirmed_bundle(root, &original, &revision, None, None, false).unwrap();
            assert!(!original.exists());
            assert_eq!(load_mono_bundle(&archived).unwrap(), manifest);
            assert!(scan_bundle_dir(&root.join(kind), kind == "Templates").is_empty());
            let rows = read_trash(root).unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].item.is_template, kind == "Templates");
            assert_eq!(Path::new(&rows[0].item.bundle_dir), archived);
            assert!(DateTime::parse_from_rfc3339(&rows[0].trashed_at).is_ok());
            // A second project with the same name arrived after the move.
            let (_, second_revision) = removal_fixture(root, &name);
            std::fs::write(original.join("audio/take.wav"), b"newer take").unwrap();
            let restore = || move_confirmed_bundle(root, &archived, &revision, None, None, true);
            assert!(restore().unwrap_err().contains("already exists"));
            assert_eq!(std::fs::read(original.join("audio/take.wav")).unwrap(), b"newer take");
            assert_eq!(std::fs::read(archived.join("audio/take.wav")).unwrap(), b"retain all takes");
            let newer = move_confirmed_bundle(root, &original, &second_revision, None, None, false).unwrap();
            assert_eq!(read_trash(root).unwrap().len(), 2);
            assert_ne!(archived, newer);
            assert!(move_confirmed_bundle(root, &archived, &revision, Some(&archived), None, true).is_err());
            assert!(move_confirmed_bundle(root, &archived, "stale", None, None, true).is_err());
            assert_eq!(restore().unwrap(), original);
            assert_eq!(load_mono_bundle(&original).unwrap(), manifest);
            assert_eq!(std::fs::read(original.join("lyric notes.txt")).unwrap(), b"extra");
            assert_eq!(std::fs::read(original.join("peaks/noise.peak")).unwrap(), b"cached");
            assert_eq!(std::fs::read(original.join("audio/take.wav")).unwrap(), b"retain all takes");
            assert_eq!(std::fs::read(newer.join("audio/take.wav")).unwrap(), b"newer take");
            assert_eq!(read_trash(root).unwrap().len(), 1);
        }
    }

    #[test]
    fn trash_items_do_not_return_to_projects_or_resume_through_recents() {
        let studio = TemplateStudio::new();
        let root = &studio.0;
        let (original, revision) = removal_fixture(root, "Projects/Voice.mono");
        let (external, _) = removal_fixture(root, "Other/Session.mono");
        let moved = move_confirmed_bundle(root, &original, &revision, None, None, false).unwrap();
        let moved = moved.to_string_lossy().into_owned();
        let settings = AppPersistedSettings {
            projects_root: Some(root.to_string_lossy().into_owned()),
            recent_bundles: vec![moved.clone(), external.to_string_lossy().into_owned()],
            last_opened_bundle: Some(moved),
            ..AppPersistedSettings::default()
        };
        let ws = workspace_status_for(settings);
        assert!(ws.last_opened_bundle.is_none());
        assert_eq!(ws.projects.len(), 1);
        assert_eq!(Path::new(&ws.projects[0].bundle_dir), external);
        assert_eq!(read_trash(root).unwrap().len(), 1);
    }

    #[test]
    fn abandoned_or_unrecognized_trash_folders_are_never_reused_or_purged() {
        let studio = TemplateStudio::new();
        let root = &studio.0;
        assert!(read_trash(root).unwrap().is_empty());
        assert!(!root.join(TRASH).exists());
        let stale = root.join(TRASH).join("Projects/00000000000000000000000000000000");
        std::fs::create_dir_all(&stale).unwrap();
        std::fs::write(stale.join("notes.txt"), b"unrelated").unwrap();
        let (outside, revision) = removal_fixture(root, &format!("{TRASH}/Projects/unmanaged/Old.mono"));
        let (valid, approved) = removal_fixture(root, "Projects/Temporary.mono");
        assert!(read_trash(root).unwrap().is_empty());
        assert!(move_confirmed_bundle(root, &outside, &revision, None, None, true).is_err());
        let moved = move_confirmed_bundle(root, &valid, &approved, None, None, false).unwrap();
        let extra = moved.parent().unwrap().join("other.txt");
        std::fs::write(&extra, b"another file").unwrap();
        move_confirmed_bundle(root, &moved, &approved, None, None, true).unwrap();
        assert_eq!(std::fs::read(stale.join("notes.txt")).unwrap(), b"unrelated");
        assert_eq!(std::fs::read(extra).unwrap(), b"another file");
        assert!(outside.join("audio/take.wav").is_file());
    }

    #[cfg(unix)]
    #[test]
    fn trash_never_traverses_a_linked_destination_or_slot() {
        use std::os::unix::fs::symlink;
        let studio = TemplateStudio::new();
        let root = &studio.0;
        let (original, revision) = removal_fixture(root, "Projects/My Song.mono");
        let (outside, _) = removal_fixture(root, "External/Old.mono");
        symlink(root.join("External"), root.join(TRASH)).unwrap();
        assert!(move_confirmed_bundle(root, &original, &revision, None, None, false).is_err());
        assert!(read_trash(root).is_err());
        assert!(original.is_dir() && outside.is_dir());
        let other = TemplateStudio::new();
        let slot_dir = other.0.join(TRASH).join("Projects");
        std::fs::create_dir_all(&slot_dir).unwrap();
        std::fs::create_dir(other.0.join("Projects")).unwrap();
        let slot = slot_dir.join("00000000000000000000000000000000");
        symlink(root.join("Projects"), &slot).unwrap();
        assert!(read_trash(&other.0).unwrap().is_empty());
        assert!(move_confirmed_bundle(&other.0, &slot.join("My Song.mono"), &revision, None, None, true).is_err());
        assert!(original.join("audio/take.wav").exists());
    }

    #[test]
    fn removal_rejects_external_nested_or_ambiguous_projects() {
        let studio = TemplateStudio::new();
        let root = &studio.0;
        for name in [
            "Projects/Notes",
            "Projects/Session.mono/audio/Other.mono",
            "External/Other.mono",
            "Projects/../Elsewhere.mono",
            "Projects/.recover-0123456789abcdef0123456789abcdef",
        ] {
            let (folder, revision) = removal_fixture(root, name);
            assert!(move_confirmed_bundle(root, &folder, &revision, None, None, false).is_err());
            assert!(folder.join("audio/take.wav").exists());
        }
        let (folder, revision) = removal_fixture(root, "Projects/Conflict.mono");
        std::fs::write(folder.join("fixture.monolith"), b"different content").unwrap();
        assert!(move_confirmed_bundle(root, &folder, &revision, None, None, false).is_err());
        std::fs::write(folder.join("project.json"), b"{}").unwrap();
        std::fs::write(folder.join("fixture.monolith"), b"{}").unwrap();
        assert!(move_confirmed_bundle(root, &folder, &manifest_revision("{}"), None, None, false).is_err());
        assert!(folder.join("audio/take.wav").exists());
        assert!(move_confirmed_bundle(root, &root.join("Projects"), "", None, None, false).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn removal_does_not_follow_folder_links_or_aliases_of_the_current_session() {
        use std::os::unix::fs::symlink;
        let studio = TemplateStudio::new();
        let root = &studio.0;
        let (folder, revision) = removal_fixture(root, "Projects/Source.mono");
        let alias = root.join("Projects/Alias.mono");
        symlink(&folder, &alias).unwrap();
        assert!(move_confirmed_bundle(root, &alias, &revision, None, None, false).is_err());
        assert!(move_confirmed_bundle(root, &folder, &revision, Some(&alias), None, false).is_err());
        assert!(move_confirmed_bundle(root, &folder, &revision, Some(&folder.join("audio")), None, false).is_err());
        let (external, revision) = removal_fixture(root, "Elsewhere/Voice.mono");
        symlink(root.join("Elsewhere"), root.join("Templates")).unwrap();
        let linked = root.join("Templates/Voice.mono");
        assert!(move_confirmed_bundle(root, &linked, &revision, None, None, false).is_err());
        assert!(external.join("audio/take.wav").exists());
        assert!(folder.join("audio/take.wav").exists());
    }

    #[test]
    fn same_name_templates_are_exclusive_and_parallel_projects_are_numbered() {
        let studio = TemplateStudio::new();
        let templates = studio.0.join("Templates");
        let projects = studio.0.join("Projects");
        let barrier = std::sync::Barrier::new(8);
        std::thread::scope(|scope| {
            let jobs = (0..8)
                .map(|_| {
                    scope.spawn(|| {
                        let raw = build_empty_studio_json("Original");
                        barrier.wait();
                        let template = write_new_bundle(
                            None,
                            &templates,
                            "Vocal?Mix",
                            NewBundle::Template,
                            &raw,
                            |_, _| Ok(()),
                        );
                        let (dir, json, _) =
                            write_new_bundle(None, &projects, "Jam", NewBundle::Project, &raw, |_, _| Ok(()))
                                .unwrap();
                        assert_eq!(load_mono_bundle(&dir).unwrap(), json);
                        let doc: serde_json::Value = serde_json::from_str(&json).unwrap();
                        assert_eq!(
                            doc["bundleName"],
                            dir.file_name().unwrap().to_str().unwrap()
                        );
                        assert_eq!(
                            doc["session"]["title"],
                            dir.file_stem().unwrap().to_str().unwrap()
                        );
                        (template, dir)
                    })
                })
                .collect::<Vec<_>>();
            let results = jobs
                .into_iter()
                .map(|job| job.join().unwrap())
                .collect::<Vec<_>>();
            assert_eq!(
                results.iter().filter(|(result, _)| result.is_ok()).count(),
                1
            );
            assert!(results
                .iter()
                .filter_map(|(result, _)| result.as_ref().err())
                .all(|e| e.contains("already exists")));
            assert_eq!(
                results
                    .iter()
                    .map(|(_, dir)| dir)
                    .collect::<std::collections::HashSet<_>>()
                    .len(),
                8
            );
        });
        assert!(projects.join("Jam.mono").is_dir());
        assert!(projects.join("Jam 8.mono").is_dir());
        assert_eq!(scan_bundle_dir(&projects, false).len(), 8);
        assert_eq!(scan_bundle_dir(&templates, true).len(), 1);
        let file = templates.join("Vocal_Mix.mono");
        let original = load_mono_bundle(&file).unwrap();
        let err = write_new_bundle(
            None,
            &templates,
            "Vocal/Mix",
            NewBundle::Template,
            &build_empty_studio_json("Other"),
            |_, _| panic!("duplicate entered asset copy"),
        )
        .unwrap_err();
        assert!(err.contains("different template name"));
        assert_eq!(load_mono_bundle(&file).unwrap(), original);
    }

    #[test]
    fn template_creation_requires_the_same_folder_and_manifest_checked_before_discard() {
        let studio = TemplateStudio::new();
        let projects = studio.0.join("Projects");
        let template = studio.0.join("Third-party.mono");
        let original = build_empty_studio_json("Third-party");
        save_mono_bundle(&template, &original).unwrap();
        let (_, _, receipt) = load_selected_project(&template).unwrap();
        assert_eq!(create_project_in(&projects, Some(&template), "New", None).unwrap_err(), TEMPLATE_CHANGED);
        let mut wrong: serde_json::Value = serde_json::from_str(&original).unwrap();
        wrong["session"]["keyRoot"] = json!({});
        let invalid = wrong.to_string();
        save_mono_bundle(&template, &invalid).unwrap();
        assert_eq!(create_project_in(&projects, Some(&template), "New", Some(&receipt)).unwrap_err(), TEMPLATE_CHANGED);
        let (_, _, bad_receipt) = load_selected_project(&template).unwrap();
        assert!(create_project_in(&projects, Some(&template), "New", Some(&bad_receipt))
            .unwrap_err().contains("Invalid template key"));
        assert_eq!(load_mono_bundle(&template).unwrap(), invalid);

        // A different directory can contain identical JSON, but its media
        // does not belong to the template the user reviewed.
        let moved = studio.0.join("Moved.mono");
        std::fs::rename(&template, &moved).unwrap();
        save_mono_bundle(&template, &original).unwrap();
        assert_eq!(create_project_in(&projects, Some(&template), "New", Some(&receipt)).unwrap_err(), TEMPLATE_CHANGED);
        assert!(!projects.exists());
        assert_eq!(load_mono_bundle(&template).unwrap(), original);
        assert_eq!(load_mono_bundle(&moved).unwrap(), invalid);
    }

    #[test]
    fn verified_creation_preserves_starter_and_legacy_templates_and_copies_media() {
        let studio = TemplateStudio::new();
        let templates = studio.0.join("Templates");
        let projects = studio.0.join("Projects");
        std::fs::create_dir(&templates).unwrap();
        ensure_starter_templates(&templates).unwrap();
        for row in scan_bundle_dir(&templates, true) {
            let template = Path::new(&row.bundle_dir);
            let (_, raw, receipt) = load_selected_project(template).unwrap();
            let (path, copied, created_receipt) = create_project_in(&projects, Some(template), &row.title, Some(&receipt)).unwrap();
            let path = Path::new(&path);
            assert_eq!(load_selected_project(path).unwrap().2, created_receipt);
            assert_eq!(load_mono_bundle(template).unwrap(), raw);
            assert_eq!(load_mono_bundle(path).unwrap(), copied);
            let source: serde_json::Value = serde_json::from_str(&raw).unwrap();
            let cloned: serde_json::Value = serde_json::from_str(&copied).unwrap();
            assert_eq!(cloned["session"]["playheadBeat"], 0);
            for (source_track, cloned_track) in source["tracks"].as_array().unwrap().iter()
                .zip(cloned["tracks"].as_array().unwrap())
            {
                for (source_slot, cloned_slot) in source_track["inserts"].as_array().unwrap().iter()
                    .zip(cloned_track["inserts"].as_array().unwrap())
                {
                    assert_ne!(source_slot["id"], cloned_slot["id"]);
                }
            }
            for wav in cloned["directories"]["audio"].as_array().unwrap() {
                let relative = wav.as_str().unwrap();
                let original = std::fs::read(template.join(relative)).unwrap();
                assert_eq!(std::fs::read(path.join(relative)).unwrap(), original);
                crate::audio::decode::check_audio_start(&path.join(relative)).unwrap();
                std::fs::write(path.join(relative), b"independent copy").unwrap();
                assert_eq!(std::fs::read(template.join(relative)).unwrap(), original);
            }
        }
        let legacy = templates.join("Older.mono");
        std::fs::create_dir(&legacy).unwrap();
        let raw = build_empty_studio_json("Older");
        std::fs::write(legacy.join("project.json"), &raw).unwrap();
        let (_, _, receipt) = load_selected_project(&legacy).unwrap();
        let (created, _, _) = create_project_in(&projects, Some(&legacy), "Legacy", Some(&receipt)).unwrap();
        assert!(Path::new(&created).join("legacy.monolith").is_file());
        assert_eq!(std::fs::read_dir(legacy).unwrap().count(), 1);
    }

    #[test]
    fn template_creation_rejects_unplayable_required_audio_but_allows_optional_peak_caches() {
        let studio = TemplateStudio::new();
        let template = studio.0.join("Imported.mono");
        let projects = studio.0.join("Projects");
        let mut doc: serde_json::Value = serde_json::from_str(&build_empty_studio_json("Imported")).unwrap();
        doc["regions"] = json!([{
            "id": "phrase", "name": "Lead", "trackId":"trk_aud_1", "kind":"audio",
            "startBeat":0, "durationBeats":4, "wavPath":"audio/lead.wav",
            "peakCachePath":"peaks/missing.peak",
            "takeFolder":{"takes":[{"wavPath":"audio/alternate.wav","peakCachePath":"peaks/empty.peak"}]},
        }]);
        doc["directories"] = json!({
            "audio":["audio/lead.wav","audio/alternate.wav"], "peaks":["peaks/missing.peak","peaks/empty.peak"],
        });
        let original = doc.to_string();
        save_mono_bundle(&template, &original).unwrap();
        let lead = template.join("audio/lead.wav");
        let alternate = template.join("audio/alternate.wav");
        let mut wav = hound::WavWriter::create(&lead, hound::WavSpec {
            channels: 2, sample_rate: 48_000, bits_per_sample: 16, sample_format: hound::SampleFormat::Int,
        }).unwrap();
        wav.write_sample(12345i16).unwrap();
        wav.write_sample(-12345i16).unwrap();
        wav.finalize().unwrap();
        let valid = std::fs::read(&lead).unwrap();
        assert_eq!(&valid[36..40], b"data");
        std::fs::write(template.join("peaks/empty.peak"), []).unwrap();
        let (_, _, receipt) = load_selected_project(&template).unwrap();

        for damaged in [b"".as_slice(), b"not audio", &valid[..44]] {
            std::fs::write(&alternate, damaged).unwrap();
            let error = create_project_in(&projects, Some(&template), "New", Some(&receipt)).unwrap_err();
            assert!(error.contains("Cannot play audio/alternate.wav"), "{error}");
            assert!(error.contains("choose another template"), "{error}");
            assert_eq!(std::fs::read_dir(&projects).unwrap().count(), 0);
            assert_eq!(load_mono_bundle(&template).unwrap(), original);
            assert_eq!(std::fs::read(&lead).unwrap(), valid);
            assert_eq!(std::fs::read(&alternate).unwrap(), damaged);
        }
        std::fs::write(&alternate, &valid).unwrap();
        let (created, _, _) = create_project_in(&projects, Some(&template), "New", Some(&receipt)).unwrap();
        let out = Path::new(&created);
        assert_eq!(std::fs::read(out.join("audio/lead.wav")).unwrap(), valid);
        assert_eq!(std::fs::read(out.join("audio/alternate.wav")).unwrap(), valid);
        assert!(!out.join("peaks/missing.peak").exists());
        assert_eq!(std::fs::metadata(out.join("peaks/empty.peak")).unwrap().len(), 0);
        assert_eq!(std::fs::read_dir(&projects).unwrap().count(), 1);
    }

    #[test]
    fn template_instances_get_fresh_slots_without_changing_routing_or_preset_data() {
        let mut source: serde_json::Value =
            serde_json::from_str(&build_empty_studio_json("Session")).unwrap();
        source["tracks"][0]["inserts"]
            .as_array_mut()
            .unwrap()
            .push(json!({
                "id":"live-gain", "kind":"external", "externalUid":"gain", "externalFormat":"CLAP",
                "stateChunkB64":"U2F2ZWQgcmV2ZXJi", "externalParams":{"7":0.1875},
                "sidechainSourceId":"trk_midi_1", "logicSource":{"Slot":4,"Raw":"opaque"}
            }));
        source["regions"] = json!([{"id":"clip","trackId":"trk_aud_1"}]);
        source["session"]["notebook"] = json!({"mixes":[{"tracks":[{"id":"trk_aud_1"}]}]});
        let mut seen = std::collections::HashSet::new();
        for _ in 0..2 {
            let mut copy = source.clone();
            fresh_template_slots(&mut copy).unwrap();
            for (i, track) in copy["tracks"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .enumerate()
            {
                for (j, slot) in track["inserts"]
                    .as_array_mut()
                    .unwrap()
                    .iter_mut()
                    .enumerate()
                {
                    let old = source["tracks"][i]["inserts"][j]["id"].clone();
                    assert_ne!(slot["id"], old);
                    assert!(seen.insert(slot["id"].as_str().unwrap().to_owned()));
                    slot["id"] = old;
                }
            }
            assert_eq!(copy, source);
        }
    }

    #[test]
    fn a_late_new_project_cannot_be_overwritten_by_an_inflight_save_as() {
        let studio = TemplateStudio::new();
        let root = &studio.0;
        let target = root.join("Late.mono");
        let raw = build_empty_studio_json("Late");
        let competing = build_empty_studio_json("Winner");
        let result = save_to_new_destination(None, root, &target, |stage| {
            let (_, receipt) = save_staged_mono_bundle(stage, &raw)?;
            std::fs::write(stage.join("audio/same.wav"), b"first copy").unwrap();
            assert!(!target.exists());
            assert!(scan_bundle_dir(root, false).is_empty());
            let (dir, _, _) =
                write_new_bundle(None, root, "Late", NewBundle::Project, &competing, |_, temp| {
                    std::fs::create_dir(temp.join("audio")).unwrap();
                    std::fs::write(temp.join("audio/same.wav"), b"winning take").unwrap();
                    Ok(())
                })?;
            assert_eq!(dir, target);
            std::fs::write(target.join("winner.marker"), b"independent").unwrap();
            Ok((raw.clone(), receipt))
        });
        assert_eq!(
            result.unwrap_err(),
            "A project named \"Late.mono\" already exists in this folder."
        );
        assert_eq!(
            std::fs::read(target.join("audio/same.wav")).unwrap(),
            b"winning take"
        );
        assert_eq!(
            std::fs::read(target.join("winner.marker")).unwrap(),
            b"independent"
        );
        assert_eq!(std::fs::read_dir(root).unwrap().count(), 1);
        assert_eq!(
            load_mono_bundle(&target).unwrap(),
            std::fs::read_to_string(target.join("project.json")).unwrap()
        );
    }

    #[test]
    fn standalone_save_as_preserves_media_and_never_replaces_an_existing_destination() {
        let studio = TemplateStudio::new();
        let root = &studio.0;
        let src = root.join("Original.mono");
        let dest = root.join("Replica.mono");
        let raw = build_empty_studio_json("Original");
        save_mono_bundle(&src, &raw).unwrap();
        let assets = ["audio/extra.wav", "audio/comp/take.wav", "peaks/take.peak"];
        for (i, name) in assets.iter().enumerate() {
            let path = src.join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, vec![i as u8; 4097 + i]).unwrap();
        }
        let accepted = project_revision(&src, &raw).unwrap();
        let save =
            |overwrite| save_bundle_to_target(src.to_str(), root, "Replica", &raw, overwrite, Some(&accepted));
        let (folder, copy, _) = save(false).unwrap();
        assert_eq!(Path::new(&folder), dest);
        assert_eq!(
            load_mono_bundle(&dest.join("replica.monolith")).unwrap(),
            copy
        );
        assert_eq!(
            std::fs::read_to_string(dest.join("project.json")).unwrap(),
            copy
        );
        let mut restored: serde_json::Value = serde_json::from_str(&copy).unwrap();
        let original: serde_json::Value = serde_json::from_str(&raw).unwrap();
        for key in ["bundleName", "savedAt"] {
            restored[key] = original[key].clone();
        }
        restored["session"]["title"] = original["session"]["title"].clone();
        assert_eq!(restored, original);
        for path in assets {
            assert_eq!(
                std::fs::read(src.join(path)).unwrap(),
                std::fs::read(dest.join(path)).unwrap()
            );
        }
        std::fs::write(src.join(assets[0]), b"changed").unwrap();
        assert!(save(false).unwrap_err().contains("already exists"));
        assert_eq!(std::fs::read(dest.join(assets[0])).unwrap(), vec![0; 4097]);
        assert!(save(true).unwrap_err().contains("already exists"));
        assert_eq!(std::fs::read(dest.join(assets[0])).unwrap(), vec![0; 4097]);
        assert!(!dest.join("project.json.bak").exists());
        assert_eq!(load_mono_bundle(&src).unwrap(), raw);
        assert!(save_bundle_to_target(src.to_str(), root, "Original", &raw, false, Some(&accepted)).is_ok());
    }

    #[test]
    fn missing_required_audio_cannot_create_a_broken_project_or_copy() {
        let studio = TemplateStudio::new();
        let root = &studio.0;
        let src = root.join("Original.mono");
        let original = build_empty_studio_json("Original");
        save_mono_bundle(&src, &original).unwrap();
        let accepted = project_revision(&src, &original).unwrap();
        let file = "audio/missing.wav";
        // An incomplete file list must not conceal a missing take, reference or beat.
        for (field, value) in [
            ("directories", json!({"audio":[file],"peaks":[]})),
            ("regions", json!([{"wavPath":file}])),
            (
                "regions",
                json!([{"takeFolder":{"takes":[{"wavPath":file}]}}]),
            ),
            ("sourceBeats", json!([{"wavRelativePath":file}])),
            ("referenceTrack", json!({"loaded":true,"filePath":file})),
        ] {
            let mut doc: serde_json::Value = serde_json::from_str(&original).unwrap();
            doc[field] = value;
            for active in [false, true] {
                let err = save_project_as_bundle(
                    src.to_str(),
                    root.to_str(),
                    "Replica",
                    &doc.to_string(),
                    active,
                    false,
                    Some(&accepted),
                    false,
                )
                .unwrap_err();
                assert!(err.contains(file), "{err}");
                assert_eq!(std::fs::read_dir(root).unwrap().count(), 1);
                assert_eq!(load_mono_bundle(&src).unwrap(), original);
            }
        }
    }

    #[test]
    fn retry_after_relink_keeps_nested_audio_and_allows_missing_optional_peak_cache() {
        let studio = TemplateStudio::new();
        let root = &studio.0;
        let src = root.join("Original.mono");
        let mut doc: serde_json::Value =
            serde_json::from_str(&build_empty_studio_json("Original")).unwrap();
        doc["regions"] = json!([{"wavPath":"audio/takes/lead.wav","peakCachePath":"peaks/lead.peak"}]);
        doc["directories"] = json!({"audio":["audio/takes/lead.wav"],"peaks":["peaks/lead.peak"]});
        let raw = doc.to_string();
        save_mono_bundle(&src, &raw).unwrap();
        let accepted = project_revision(&src, &raw).unwrap();
        let save = |source: Option<&str>| save_bundle_to_target(
            source, root, "Replica", &raw, false, source.map(|_| accepted.as_str()),
        );
        assert!(save(None).is_err());
        let path = "audio/takes/lead.wav";
        let wav = src.join(path);
        std::fs::create_dir(wav.parent().unwrap()).unwrap();
        std::fs::write(&wav, b"").unwrap();
        assert!(save(src.to_str()).unwrap_err().contains(path));
        assert!(!root.join("Replica.mono").exists());
        // In-place Save can still preserve edits while audio is offline.
        assert!(save_bundle_to_target(src.to_str(), root, "Original", &raw, false, Some(&accepted)).is_ok());
        std::fs::write(&wav, b"restored take").unwrap();
        let (copy, updated, _) = save(src.to_str()).unwrap();
        let copy = Path::new(&copy);
        assert_eq!(load_mono_bundle(copy).unwrap(), updated);
        assert!(!copy.join("peaks/lead.peak").exists());
        std::fs::write(&wav, b"new take").unwrap();
        assert_eq!(std::fs::read(copy.join(path)).unwrap(), b"restored take");
    }

    #[test]
    fn copy_cannot_recurse_into_its_own_stage_or_create_nested_destinations() {
        let studio = TemplateStudio::new();
        let root = &studio.0;
        let src = root.join("Original.mono");
        let original = build_empty_studio_json("Original");
        save_mono_bundle(&src, &original).unwrap();
        let accepted = project_revision(&src, &original).unwrap();
        let nested = |parent: &Path| {
            let err =
                save_bundle_to_target(src.to_str(), parent, "Replica", &original, false, Some(&accepted)).unwrap_err();
            assert!(err.contains("outside"), "{err}");
        };
        for kind in ["audio", "peaks"] {
            let dir = src.join(kind);
            nested(&dir);
            nested(&dir.join("new folder"));
            assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        }
        #[cfg(unix)]
        {
            let linked = root.join("Shortcut");
            std::os::unix::fs::symlink(src.join("audio"), &linked).unwrap();
            nested(&linked.join("extra"));
            assert!(!src.join("audio/extra").exists());
        }
        assert_eq!(load_mono_bundle(&src).unwrap(), original);
    }

    #[cfg(unix)]
    #[test]
    fn folder_cycles_and_external_links_abort_without_publishing_a_partial_copy() {
        use std::os::unix::fs::symlink;
        let studio = TemplateStudio::new();
        let root = &studio.0;
        let outside = root.join("private.wav");
        std::fs::write(&outside, b"outside session").unwrap();
        let original = build_empty_studio_json("Original");
        for (name, target) in [
            ("Linked", outside.clone()),
            ("Cyclic", root.join("Cyclic.mono/audio")),
            ("Broken", root.join("gone")),
        ] {
            let src = root.join(format!("{name}.mono"));
            save_mono_bundle(&src, &original).unwrap();
            std::fs::write(src.join("peaks/keep.peak"), b"cache").unwrap();
            symlink(target, src.join("audio/link")).unwrap();
            let accepted = project_revision(&src, &original).unwrap();
            let before = std::fs::read_dir(root).unwrap().count();
            let err =
                save_bundle_to_target(src.to_str(), root, "Replica", &original, false, Some(&accepted)).unwrap_err();
            assert!(err.contains("link"), "{err}");
            assert!(!root.join("Replica.mono").exists());
            assert_eq!(std::fs::read_dir(root).unwrap().count(), before);
            assert_eq!(load_mono_bundle(&src).unwrap(), original);
            assert_eq!(std::fs::read(&outside).unwrap(), b"outside session");
        }
    }

    #[test]
    fn first_save_preserves_the_working_folder_on_failure_and_success() {
        let studio = TemplateStudio::new();
        let root = &studio.0;
        let source = root.join("Untitled Session.mono");
        let dest = root.join("Song.mono");
        let raw = build_empty_studio_json("Untitled Session");
        save_mono_bundle(&source, &raw).unwrap();
        std::fs::write(source.join("audio/first.wav"), b"first take").unwrap();
        let accepted = project_revision(&source, &raw).unwrap();
        assert!(save_bundle_to_target(source.to_str(), root, "Song", "invalid", false, Some(&accepted)).is_err());
        assert!(!dest.exists());
        assert_eq!(
            std::fs::read(source.join("audio/first.wav")).unwrap(),
            b"first take"
        );
        assert_eq!(std::fs::read_dir(root).unwrap().count(), 1);
        let (_, saved, _) =
            save_bundle_to_target(source.to_str(), root, "Song", &raw, false, Some(&accepted)).unwrap();
        assert_eq!(
            std::fs::read(dest.join("audio/first.wav")).unwrap(),
            b"first take"
        );
        assert_eq!(load_mono_bundle(&dest).unwrap(), saved);
        assert_eq!(load_mono_bundle(&source).unwrap(), raw);
        assert_eq!(std::fs::read(source.join("audio/first.wav")).unwrap(), b"first take");
    }

    #[test]
    fn save_copy_cannot_write_the_open_project_even_with_overwrite_approval() {
        let studio = TemplateStudio::new();
        let root = &studio.0;
        let source = root.join("Band_Mix.mono");
        let original = build_empty_studio_json("Band_Mix");
        let edits = build_empty_studio_json("Unsaved");
        save_mono_bundle(&source, &original).unwrap();
        let take = source.join("audio/take.wav");
        std::fs::write(&take, b"keep this take").unwrap();
        let accepted = project_revision(&source, &original).unwrap();
        let copy = |name, overwrite| {
            save_project_as_bundle(source.to_str(), root.to_str(), name, &edits, false, overwrite, Some(&accepted), false)
        };
        for name in ["Band_Mix", "Band?Mix"] {
            for overwrite in [false, true] {
                assert_eq!(copy(name, overwrite).unwrap_err(), COPY_NEEDS_DIFFERENT_DESTINATION);
            }
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&source, root.join("Alias.mono")).unwrap();
            assert!(copy("Alias", true).unwrap_err().contains("already exists"));
        }
        #[cfg(windows)]
        assert!(copy("band_mix", true).unwrap_err().contains("already exists"));
        let (other, updated, _) = copy("Backup", false).unwrap();
        assert_eq!(load_mono_bundle(Path::new(&other)).unwrap(), updated);
        assert_eq!(std::fs::read(Path::new(&other).join("audio/take.wav")).unwrap(), b"keep this take");
        assert_eq!(load_mono_bundle(&source).unwrap(), original);
        assert_eq!(std::fs::read_to_string(source.join("project.json")).unwrap(), original);
        assert!(!source.join("project.json.bak").exists());
        assert_eq!(std::fs::read(take).unwrap(), b"keep this take");
    }

    #[test]
    fn save_as_cannot_disguise_a_same_folder_write_as_a_new_version() {
        use std::fs;
        let studio = TemplateStudio::new();
        let parent = &studio.0;
        let long = "A".repeat(64);
        for (original, collision) in [
            (long.as_str(), format!("{long} v2")),
            ("Café", "Cafè".to_owned()),
            ("Chorus", "Chorus".to_owned()),
            ("Take 🎙", "Take ?".to_owned()),
        ] {
            let slug = sanitize_bundle_slug(original);
            assert_eq!(slug, sanitize_bundle_slug(&collision));
            let current = parent.join(format!("{slug}.mono"));
            let previous = build_empty_studio_json("Previous version");
            let saved = build_empty_studio_json(original);
            save_mono_bundle(&current, &previous).unwrap();
            save_mono_bundle(&current, &saved).unwrap();
            let wave = current.join("audio/lead.wav");
            fs::write(&wave, b"original performance").unwrap();
            let (_, _, receipt) = load_open_project(&current).unwrap();
            let edit = build_empty_studio_json(&collision);
            for (switch_active, naming_scratch) in [(true, false), (false, false), (false, true)] {
                for overwrite in [false, true] {
                    let error = save_project_as_bundle(
                        current.to_str(), parent.to_str(), &collision, &edit,
                        switch_active, overwrite, Some(&receipt), naming_scratch,
                    ).unwrap_err();
                    assert_eq!(error, COPY_NEEDS_DIFFERENT_DESTINATION);
                }
            }
            assert_eq!(load_mono_bundle(&current).unwrap(), saved);
            assert_eq!(fs::read_to_string(current.join("project.json")).unwrap(), saved);
            assert_eq!(fs::read_to_string(current.join("project.json.bak")).unwrap(), previous);
            assert_eq!(fs::read(wave).unwrap(), b"original performance");
        }
    }

    #[test]
    fn saving_an_older_window_never_removes_another_windows_approved_save() {
        let studio = TemplateStudio::new();
        let root = &studio.0;
        let (old_folder, old_doc, _) = write_new_bundle(
            None,
            root, "Untitled Session", NewBundle::Project, &build_empty_studio_json("Untitled Session"),
            |_, _| Ok(()),
        ).unwrap();
        let accepted = project_revision(&old_folder, &old_doc).unwrap();
        std::fs::write(old_folder.join("audio/a.wav"), b"take A").unwrap();
        let other = root.join("Band.mono");
        let other_doc = build_empty_studio_json("Band");
        save_mono_bundle(&other, &other_doc).unwrap();
        std::fs::write(other.join("audio/b.wav"), b"take B").unwrap();
        let other_receipt = project_revision(&other, &other_doc).unwrap();
        // Current clients refuse both cross-folder overwrite requests,
        // even with a legacy approval and media linked between the projects.
        std::fs::hard_link(other.join("audio/b.wav"), old_folder.join("audio/b.wav")).unwrap();
        for switch_active in [true, false] {
            assert!(save_project_as_bundle(
                other.to_str(), root.to_str(), "Untitled Session", &other_doc, switch_active, true, Some(&other_receipt), false,
            ).unwrap_err().contains("already exists"));
        }
        assert_eq!(std::fs::read(other.join("audio/b.wav")).unwrap(), b"take B");
        // Simulate an older second window saving directly into A's working
        // folder. Directory identity alone is not proof of ownership.
        let approved = build_empty_studio_json("Approved save from B");
        save_mono_bundle(&old_folder, &approved).unwrap();
        std::fs::write(old_folder.join("Artist notes.txt"), b"local notes").unwrap();
        let (dest, saved, _) = save_bundle_to_target(
            old_folder.to_str(), root, "Mix", &old_doc, false, Some(&accepted),
        ).unwrap();
        assert_eq!(load_mono_bundle(&other).unwrap(), other_doc);
        assert_eq!(std::fs::read(other.join("audio/b.wav")).unwrap(), b"take B");
        assert_eq!(load_mono_bundle(&old_folder).unwrap(), approved);
        assert_eq!(std::fs::read(old_folder.join("audio/b.wav")).unwrap(), b"take B");
        assert_eq!(std::fs::read(old_folder.join("Artist notes.txt")).unwrap(), b"local notes");
        assert_eq!(load_mono_bundle(Path::new(&dest)).unwrap(), saved);
        assert_eq!(std::fs::read(Path::new(&dest).join("audio/a.wav")).unwrap(), b"take A");
        assert_eq!(std::fs::read_dir(root).unwrap().count(), 3);
    }

    #[test]
    fn a_late_writer_keeps_both_manifests_and_audio_after_a_template_race() {
        let studio = TemplateStudio::new();
        let root = &studio.0;
        let target = root.join("Shared.mono");
        let other = build_empty_studio_json("Other session");
        let ours = build_empty_studio_json("Shared");
        let pending = write_new_bundle(None, root, "Shared", NewBundle::Template, &ours, |_, stage| {
            assert!(!target.exists());
            assert!(scan_bundle_dir(root, true).is_empty());
            std::fs::create_dir(&target).unwrap();
            std::fs::write(target.join("shared.monolith"), &other).unwrap();
            std::fs::write(target.join("project.json"), &other).unwrap();
            std::fs::create_dir(target.join("audio")).unwrap();
            std::fs::write(target.join("audio/first.wav"), b"keep this take").unwrap();
            std::fs::create_dir(stage.join("audio")).unwrap();
            std::fs::write(stage.join("audio/first.wav"), b"our take").unwrap();
            Ok(())
        });
        assert!(pending.unwrap_err().contains("already exists"));
        assert_eq!(load_mono_bundle(&target).unwrap(), other);
        assert_eq!(
            std::fs::read_to_string(target.join("project.json")).unwrap(),
            other
        );
        assert_eq!(
            std::fs::read(target.join("audio/first.wav")).unwrap(),
            b"keep this take"
        );
        assert_eq!(std::fs::read_dir(root).unwrap().count(), 1);
    }

    #[test]
    fn exclusive_publication_never_replaces_even_an_empty_directory_or_strands_a_retry() {
        let studio = TemplateStudio::new();
        let root = &studio.0;
        let target = root.join("Partial.mono");
        let raw = build_empty_studio_json("Partial");
        for empty in [true, false] {
            let pending = write_new_bundle(None, root, "Partial", NewBundle::Template, &raw, |_, _| {
                std::fs::create_dir(&target).unwrap();
                if !empty {
                    std::fs::create_dir(target.join("project.json")).unwrap();
                }
                Ok(())
            });
            assert!(pending.is_err());
            assert!(scan_bundle_dir(root, true).is_empty());
            assert!(!target.join("partial.monolith").exists());
            if !empty {
                std::fs::remove_dir(target.join("project.json")).unwrap();
            }
            // Only the test removes its own deliberately placed obstruction.
            std::fs::remove_dir(&target).unwrap();
            assert_eq!(std::fs::read_dir(root).unwrap().count(), 0);
        }
        let (path, saved, _) =
            write_new_bundle(None, root, "Partial", NewBundle::Template, &raw, |_, _| Ok(())).unwrap();
        assert_eq!(path, target);
        assert_eq!(
            load_mono_bundle(&path.join("partial.monolith")).unwrap(),
            saved
        );
    }

    #[test]
    fn a_fully_staged_bundle_stays_private_until_single_directory_commit() {
        let studio = TemplateStudio::new();
        let root = &studio.0;
        let raw = build_empty_studio_json("Finished");
        let target = root.join("Finished.mono");
        let mut stage = BundleStage::new(root).unwrap();
        save_mono_bundle(stage.path(), &raw).unwrap();
        assert!(scan_bundle_dir(root, false).is_empty());
        assert!(scan_bundle_dir(root, true).is_empty());
        assert!(!target.exists());
        stage.publish(&target).unwrap();
        assert_eq!(scan_bundle_dir(root, false).len(), 1);
        assert_eq!(load_mono_bundle(&target).unwrap(), raw);
        assert_eq!(
            load_mono_bundle(&target.join("finished.monolith")).unwrap(),
            raw
        );
    }

    #[test]
    fn failed_staging_never_publishes_a_partial_template_or_discards_neighboring_files() {
        let studio = TemplateStudio::new();
        let root = &studio.0;
        let raw = build_empty_studio_json("Original");
        let target = root.join("Live.mono");
        for invalid in [
            r#"{"session":false}"#,
            r#"{"format":"monolith.project.bundle","schemaVersion":1,"tracks":[],"regions":[],"session":false}"#,
        ] {
            assert!(
                write_new_bundle(None, root, "Live", NewBundle::Template, invalid, |_, _| Ok(())).is_err()
            );
            assert!(!target.exists());
        }
        let result = write_new_bundle(None, root, "Live", NewBundle::Template, &raw, |_, stage| {
            std::fs::write(stage.join("partial.wav"), b"partial").unwrap();
            save_mono_bundle(stage, &raw).unwrap();
            assert!(scan_bundle_dir(root, true).is_empty());
            Err("Disk full".into())
        });
        assert!(result.unwrap_err().contains("Disk full"));
        assert!(scan_bundle_dir(root, true).is_empty());
        assert!(!target.exists());
        let result = write_new_bundle(None, root, "Live", NewBundle::Template, &raw, |_, _| {
            assert!(!target.exists());
            std::fs::create_dir(&target).unwrap();
            std::fs::write(target.join("keep.txt"), b"unrelated").unwrap();
            Err("Disk full".into())
        });
        assert!(result.is_err());
        assert_eq!(
            std::fs::read(target.join("keep.txt")).unwrap(),
            b"unrelated"
        );
        assert!(scan_bundle_dir(root, true).is_empty());
    }

    #[test]
    fn template_round_trip_never_mutates_starters_and_copies_only_linked_assets() {
        let studio = TemplateStudio::new();
        let templates = &studio.0;
        ensure_starter_templates(templates).unwrap();
        for item in scan_bundle_dir(templates, true) {
            let source = Path::new(&item.bundle_dir);
            let title = source.file_stem().unwrap().to_str().unwrap();
            let initial = load_mono_bundle(source).unwrap();
            let err = write_new_bundle(
                None,
                templates,
                title,
                NewBundle::Template,
                &build_empty_studio_json("Replacement"),
                |_, _| Ok(()),
            )
            .unwrap_err();
            assert!(err.contains("already exists"));
            assert_eq!(load_mono_bundle(source).unwrap(), initial);
        }
        let source = templates.join("Vocal + Beat Session.mono");
        let raw = load_mono_bundle(&source).unwrap();
        let relative = "audio/starter_beat_142bpm_fm.wav";
        let original = std::fs::read(source.join(relative)).unwrap();
        assert!(original.len() > 100_000);
        std::fs::write(source.join("audio/outtake.wav"), b"not referenced").unwrap();
        let copy = |name, doc: &str| {
            write_new_bundle(None, templates, name, NewBundle::Template, doc, |doc, stage| {
                crate::project::media::copy_template_media(doc, Some(&source), stage)
            })
        };
        let (dir, saved, _) = copy("Reuse", &raw).unwrap();
        assert_eq!(
            load_mono_bundle(&dir.join("reuse.monolith")).unwrap(),
            saved
        );
        assert_eq!(std::fs::read(dir.join(relative)).unwrap(), original);
        assert!(!dir.join("audio/outtake.wav").exists());
        std::fs::write(dir.join(relative), b"changed").unwrap();
        assert_eq!(std::fs::read(source.join(relative)).unwrap(), original);

        let mut doc: serde_json::Value = serde_json::from_str(&raw).unwrap();
        doc["regions"][0]["takeFolder"] = json!({"takes":[{"wavPath":"audio/missing.wav"}]});
        doc["directories"]["audio"] = json!([relative, "audio/missing.wav"]);
        assert!(copy("Broken", &doc.to_string()).is_err());
        assert!(!templates.join("Broken.mono").exists());
        assert_eq!(scan_bundle_dir(templates, true).len(), 5);
    }

    #[test]
    fn starter_install_never_uses_or_overwrites_an_existing_unpublished_folder() {
        let studio = TemplateStudio::new();
        let source = studio.0.join("Vocal + Beat Session.mono");
        let audio = source.join("audio/starter_beat_142bpm_fm.wav");
        std::fs::create_dir_all(audio.parent().unwrap()).unwrap();
        std::fs::write(&audio, b"user audio").unwrap();
        ensure_starter_templates(&studio.0).unwrap();
        assert_eq!(std::fs::read(audio).unwrap(), b"user audio");
        assert!(!source.join("project.json").exists());
    }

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
    fn restart_backup_preserves_previous_bytes_on_update_and_requires_exact_receipt() {
        let studio = TemplateStudio::new();
        let file = studio.0.join("scratch_recovery.mono.json");
        let draft = build_empty_studio_json("Restart draft");
        let revision = publish_restart(&file, &draft).unwrap();
        let loaded = read_restart(&file).unwrap().unwrap();
        assert_eq!(loaded.revision, revision);
        assert_eq!(loaded.project_json, draft);
        assert!(publish_restart(&file, "newer").unwrap_err().contains("Save this draft"));
        assert!(!retire_restart(&file, "").unwrap());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), draft);
        let other_writer = project_writer(&studio.0).unwrap();
        assert!(retire_restart(&file, &revision).is_err());
        assert!(publish_restart(&file, "second app window").is_err());
        drop(other_writer);
        // Replacing the contents in place must invalidate the old revision.
        std::fs::write(&file, "a changed draft").unwrap();
        assert!(!retire_restart(&file, &revision).unwrap());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "a changed draft");
        // Two windows restored the same old document. The slower Save must
        // not clear a different file, even one with byte-identical JSON.
        std::fs::rename(&file, studio.0.join("previous")).unwrap();
        let later = publish_restart(&file, &draft).unwrap();
        assert_ne!(revision, later);
        // An immediate reuse of the name may inherit the first draft's
        // creation time on NTFS. The staged receipt must still match.
        assert_eq!(read_restart(&file).unwrap().unwrap().revision, later);
        assert!(!retire_restart(&file, &revision).unwrap());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), draft);
        assert!(retire_restart(&file, &later).unwrap());
        assert!(read_restart(&file).unwrap().is_none());
    }

    #[test]
    fn restart_backup_two_concurrent_updates_publish_one_complete_draft() {
        let studio = TemplateStudio::new();
        let path = studio.0.join("scratch_recovery.mono.json");
        let barrier = std::sync::Barrier::new(2);
        let results = std::thread::scope(|scope| {
            let update = |name: &str| {
                let raw = build_empty_studio_json(name);
                barrier.wait();
                publish_restart(&path, &raw).map(|receipt| (receipt, raw))
            };
            let another = scope.spawn(move || update("Second window"));
            [update("First window"), another.join().unwrap()]
        });
        let winners: Vec<_> = results.into_iter().flatten().collect();
        assert_eq!(winners.len(), 1);
        let saved = read_restart(&path).unwrap().unwrap();
        assert_eq!(winners[0], (saved.revision, saved.project_json));
        assert_eq!(std::fs::read_dir(&studio.0).unwrap().count(), 1);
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
        let (_, _, accepted) = load_open_project(&proj_dir).unwrap();
        let (copy_dir, copy_json, _) = save_bundle_to_target(
            Some(&proj_dir.to_string_lossy()),
            &projects_dir,
            "Track Remix Copy",
            r#"{"format":"monolith.project.bundle","schemaVersion":1,"session":{"title":"Track"}}"#,
            false,
            Some(&accepted),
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
            Some(&accepted),
        )
        .unwrap_err();
        assert!(err.contains("already exists"));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn starter_loops_are_real_wav_files_and_are_not_replaced() {
        let dir = std::env::temp_dir().join(format!(
            "monolith-loops-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap()
        ));
        ensure_starter_loops(&dir).unwrap();
        let drum = dir.join("Drum loop 120.wav");
        let first = std::fs::read(&drum).unwrap();
        assert!(first.len() > 44);
        assert_eq!(&first[0..4], b"RIFF");
        std::fs::write(&drum, b"keep").unwrap();
        ensure_starter_loops(&dir).unwrap();
        assert_eq!(std::fs::read(&drum).unwrap(), b"keep");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
