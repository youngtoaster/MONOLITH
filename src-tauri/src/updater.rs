//! Offline-safe GitHub Releases auto-updater for MONOLITH DAW.
//! Queries `https://api.github.com/repos/youngtoaster/MONOLITH/releases/latest`
//! only when triggered on startup (if enabled) or manually from Settings,
//! streams `Monolith-Setup-*.exe` with live progress, silently installs while
//! upgrading, and cleanly restarts the desktop application.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tauri::ipc::Channel;
use tokio::process::Command;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(target_os = "windows")]
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

pub const CURRENT_APP_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const GITHUB_LATEST_RELEASE_API: &str =
    "https://api.github.com/repos/youngtoaster/MONOLITH/releases/latest";

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AppUpdateInfo {
    pub current_version: String,
    pub latest_version: String,
    pub update_available: bool,
    pub release_name: String,
    pub release_notes: String,
    pub release_url: String,
    pub published_at: String,
    pub installer_url: Option<String>,
    pub installer_name: Option<String>,
    pub installer_size_bytes: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AppUpdatePreferences {
    pub auto_check_updates: bool,
    pub never_ask_updates: bool,
    pub ignored_update_versions: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UpdateProgressEvent {
    pub stage: String,
    pub percent: f32,
    pub message: String,
}

#[derive(Deserialize)]
struct GitHubAsset {
    name: String,
    browser_download_url: String,
    size: Option<u64>,
}

#[derive(Deserialize)]
struct GitHubRelease {
    tag_name: String,
    name: Option<String>,
    body: Option<String>,
    html_url: Option<String>,
    published_at: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    assets: Vec<GitHubAsset>,
}

pub fn normalize_semver(raw: &str) -> (u64, u64, u64) {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    let core = trimmed.split(['-', '+']).next().unwrap_or(trimmed);
    let mut parts = core.split('.');
    let major = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let minor = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let patch = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    (major, minor, patch)
}

pub fn clean_version_label(raw: &str) -> String {
    raw.trim()
        .trim_start_matches(['v', 'V'])
        .split('+')
        .next()
        .unwrap_or(raw.trim())
        .to_string()
}

pub fn is_version_newer(candidate: &str, current: &str) -> bool {
    normalize_semver(candidate) > normalize_semver(current)
}

pub fn is_allowed_github_download_url(url: &str) -> bool {
    url.starts_with("https://github.com/")
        || url.starts_with("https://objects.githubusercontent.com/")
        || url.starts_with("https://release-assets.githubusercontent.com/")
        || url.starts_with("https://github-releases.githubusercontent.com/")
}

pub async fn check_github_latest_release() -> Result<AppUpdateInfo, String> {
    let ua = format!("Monolith-DAW/{CURRENT_APP_VERSION}");
    let mut cmd = Command::new("curl.exe");
    cmd.args([
        "-sSL",
        "--fail",
        "--max-time",
        "12",
        "-H",
        "Accept: application/vnd.github+json",
        "-H",
        &format!("User-Agent: {ua}"),
        GITHUB_LATEST_RELEASE_API,
    ]);
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let out = cmd
        .output()
        .await
        .map_err(|e| format!("Failed launching GitHub updater HTTP client: {e}"))?;

    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() {
            "Could not reach GitHub Releases (offline or rate-limited).".to_string()
        } else {
            err
        });
    }

    let rel: GitHubRelease = serde_json::from_slice(&out.stdout)
        .map_err(|e| format!("Invalid GitHub release JSON: {e}"))?;

    if rel.draft || rel.prerelease {
        return Ok(AppUpdateInfo {
            current_version: CURRENT_APP_VERSION.to_string(),
            latest_version: CURRENT_APP_VERSION.to_string(),
            update_available: false,
            release_name: format!("MONOLITH v{CURRENT_APP_VERSION}"),
            release_notes: String::new(),
            release_url: "https://github.com/youngtoaster/MONOLITH/releases".to_string(),
            published_at: String::new(),
            installer_url: None,
            installer_name: None,
            installer_size_bytes: 0,
        });
    }

    let latest_version = clean_version_label(&rel.tag_name);
    let setup_asset = rel
        .assets
        .iter()
        .find(|a| {
            let low = a.name.to_ascii_lowercase();
            low.ends_with(".exe") && low.contains("setup")
        })
        .or_else(|| {
            rel.assets
                .iter()
                .find(|a| a.name.to_ascii_lowercase().ends_with(".exe"))
        });

    let installer_url = setup_asset.map(|a| a.browser_download_url.clone());
    let installer_name = setup_asset.map(|a| a.name.clone());
    let installer_size_bytes = setup_asset.and_then(|a| a.size).unwrap_or(0);
    let newer = is_version_newer(&latest_version, CURRENT_APP_VERSION) && installer_url.is_some();

    Ok(AppUpdateInfo {
        current_version: CURRENT_APP_VERSION.to_string(),
        latest_version: latest_version.clone(),
        update_available: newer,
        release_name: rel
            .name
            .filter(|n| !n.trim().is_empty())
            .unwrap_or_else(|| format!("MONOLITH v{latest_version}")),
        release_notes: rel.body.unwrap_or_default(),
        release_url: rel
            .html_url
            .unwrap_or_else(|| "https://github.com/youngtoaster/MONOLITH/releases".to_string()),
        published_at: rel.published_at.unwrap_or_default(),
        installer_url,
        installer_name,
        installer_size_bytes,
    })
}

pub fn build_apply_update_script(
    pid: u32,
    installer_path: &Path,
    install_dir: &Path,
    exe_path: &Path,
    log_path: &Path,
    runner_log: &Path,
) -> String {
    let esc = |p: &Path| p.to_string_lossy().replace('\'', "''");
    format!(
        r#"$ErrorActionPreference = 'SilentlyContinue'
$runnerLog = '{runner_log}'
function Log-Step([string]$msg) {{
  $ts = Get-Date -Format 'yyyy-MM-dd HH:mm:ss.fff'
  Add-Content -Path $runnerLog -Value "[$ts] $msg"
}}
Log-Step "Updater helper started; waiting for PID {pid} to exit"
try {{ Wait-Process -Id {pid} -Timeout 25 -ErrorAction SilentlyContinue }} catch {{}}
Start-Sleep -Milliseconds 700
$installer = '{installer}'
$installDir = '{install_dir}'
$installLog = '{log_path}'
$exePath = '{exe}'
for ($i = 0; $i -lt 12; $i++) {{
  if (-not (Test-Path $exePath)) {{ break }}
  try {{
    $fs = [System.IO.File]::Open($exePath, 'Open', 'ReadWrite', 'None')
    $fs.Close()
    break
  }} catch {{
    Start-Sleep -Milliseconds 350
  }}
}}
# NOTE: Inno Setup expects outer quotes around the whole switch ("/LOG=..."), never inner quotes after '='
$argLine = "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /NOCANCEL /CLOSEAPPLICATIONS /FORCECLOSEAPPLICATIONS `"/LOG=$installLog`" `"/DIR=$installDir`""
Log-Step "Launching silent installer: $installer $argLine"
$proc = Start-Process -FilePath $installer -ArgumentList $argLine -Wait -PassThru
$exitCode = if ($proc) {{ $proc.ExitCode }} else {{ -1 }}
Log-Step "Installer finished with exit code $exitCode"
if ($exitCode -ne 0) {{
  Log-Step "Silent upgrade returned non-zero ($exitCode); falling back to interactive installer"
  $fallback = Start-Process -FilePath $installer -ArgumentList "`"/DIR=$installDir`"" -Wait -PassThru
  $fbCode = if ($fallback) {{ $fallback.ExitCode }} else {{ -1 }}
  Log-Step "Interactive installer fallback exited with $fbCode"
}}
Start-Sleep -Milliseconds 450
if (Test-Path $exePath) {{
  Log-Step "Relaunching updated MONOLITH: $exePath"
  Start-Process -FilePath $exePath -WorkingDirectory $installDir
}} else {{
  Log-Step "WARNING: Updated executable not found at $exePath"
}}
"#,
        pid = pid,
        runner_log = esc(runner_log),
        installer = esc(installer_path),
        install_dir = esc(install_dir),
        log_path = esc(log_path),
        exe = esc(exe_path),
    )
}

pub async fn download_and_install_github_update(
    _app: tauri::AppHandle,
    installer_url: String,
    installer_name: String,
    expected_size_bytes: u64,
    on_progress: Channel<UpdateProgressEvent>,
) -> Result<(), String> {
    if !is_allowed_github_download_url(&installer_url) {
        return Err("Refusing update download from non-GitHub release host.".to_string());
    }

    let safe_name: String = installer_name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let final_name = if safe_name.to_ascii_lowercase().ends_with(".exe") {
        safe_name
    } else {
        "Monolith-Setup-Update.exe".to_string()
    };

    let update_dir = std::env::temp_dir().join("MonolithUpdate");
    tokio::fs::create_dir_all(&update_dir)
        .await
        .map_err(|e| format!("Failed to create updater temp directory: {e}"))?;
    let installer_path = update_dir.join(&final_name);
    let _ = tokio::fs::remove_file(&installer_path).await;

    let _ = on_progress.send(UpdateProgressEvent {
        stage: "downloading".to_string(),
        percent: 5.0,
        message: format!("Downloading {final_name} from GitHub Releases..."),
    });

    let ua = format!("Monolith-DAW/{CURRENT_APP_VERSION}");
    let mut dl_cmd = Command::new("curl.exe");
    dl_cmd.args([
        "-sSL",
        "--fail",
        "--max-time",
        "240",
        "-H",
        &format!("User-Agent: {ua}"),
        "-o",
        &installer_path.to_string_lossy(),
        &installer_url,
    ]);
    #[cfg(target_os = "windows")]
    dl_cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = dl_cmd
        .spawn()
        .map_err(|e| format!("Failed to start update download: {e}"))?;

    loop {
        tokio::select! {
            status_res = child.wait() => {
                let status = status_res.map_err(|e| format!("Download wait error: {e}"))?;
                if !status.success() {
                    return Err("Failed to download installer executable from GitHub Releases.".to_string());
                }
                break;
            }
            _ = tokio::time::sleep(tokio::time::Duration::from_millis(250)) => {
                if let Ok(meta) = tokio::fs::metadata(&installer_path).await {
                    let bytes = meta.len();
                    let pct = if expected_size_bytes > 0 {
                        ((bytes as f64 / expected_size_bytes as f64) * 88.0 + 6.0).clamp(6.0, 94.0) as f32
                    } else {
                        ((bytes as f64 / (6.5 * 1024.0 * 1024.0)) * 80.0 + 10.0).clamp(10.0, 92.0) as f32
                    };
                    let mb = bytes as f64 / (1024.0 * 1024.0);
                    let _ = on_progress.send(UpdateProgressEvent {
                        stage: "downloading".to_string(),
                        percent: pct,
                        message: format!("Downloading {final_name} ({mb:.1} MB)..."),
                    });
                }
            }
        }
    }

    let bytes = tokio::fs::read(&installer_path)
        .await
        .map_err(|e| format!("Downloaded installer unreadable: {e}"))?;
    if bytes.len() < 500_000 || !bytes.starts_with(b"MZ") {
        return Err("Downloaded file is not a valid Windows installer executable.".to_string());
    }

    let _ = on_progress.send(UpdateProgressEvent {
        stage: "installing".to_string(),
        percent: 96.0,
        message: "Preparing silent upgrade & restart...".to_string(),
    });

    let current_exe = std::env::current_exe()
        .map_err(|e| format!("Cannot resolve running executable path: {e}"))?;
    let install_dir = current_exe
        .parent()
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    let pid = std::process::id();
    let log_path = update_dir.join("install.log");
    let runner_log = update_dir.join("updater.log");
    let _ = tokio::fs::remove_file(&log_path).await;
    let _ = tokio::fs::remove_file(&runner_log).await;

    let script_path = update_dir.join("apply_update.ps1");
    let script_body = build_apply_update_script(
        pid,
        &installer_path,
        &install_dir,
        &current_exe,
        &log_path,
        &runner_log,
    );
    tokio::fs::write(&script_path, script_body)
        .await
        .map_err(|e| format!("Failed writing update runner script: {e}"))?;

    let mut runner = std::process::Command::new("powershell.exe");
    runner.args([
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-WindowStyle",
        "Hidden",
        "-File",
        &script_path.to_string_lossy(),
    ]);
    runner
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        runner.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
    }
    runner
        .spawn()
        .map_err(|e| format!("Failed launching installer updater: {e}"))?;

    let _ = on_progress.send(UpdateProgressEvent {
        stage: "restarting".to_string(),
        percent: 100.0,
        message: "Installing update and restarting MONOLITH...".to_string(),
    });

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_comparison_handles_v_prefix_and_ordering() {
        assert!(is_version_newer("v2.1.0", "2.0.2"));
        assert!(is_version_newer("2.1.1", "2.1.0"));
        assert!(is_version_newer("3.0.0", "2.9.9"));
        assert!(!is_version_newer("v2.1.0", "2.1.0"));
        assert!(!is_version_newer("2.0.2", "2.1.0"));
        assert!(is_allowed_github_download_url(
            "https://github.com/youngtoaster/MONOLITH/releases/download/v2.1.0/Monolith-Setup-2.1.0.exe"
        ));
        assert!(!is_allowed_github_download_url("https://evil.example.com/setup.exe"));
    }

    #[test]
    fn update_script_formats_inno_switches_without_inner_quotes() {
        let script = build_apply_update_script(
            4242,
            Path::new(r"C:\Temp\John Doe\Monolith-Setup-2.3.1.exe"),
            Path::new(r"C:\Users\John Doe\AppData\Local\Programs\MONOLITH"),
            Path::new(r"C:\Users\John Doe\AppData\Local\Programs\MONOLITH\Monolith.exe"),
            Path::new(r"C:\Temp\John Doe\install.log"),
            Path::new(r"C:\Temp\John Doe\updater.log"),
        );
        assert!(script.contains(r#"`"/LOG=$installLog`""#));
        assert!(script.contains(r#"`"/DIR=$installDir`""#));
        assert!(!script.contains(r#"/LOG=""#));
        assert!(!script.contains(r#"/DIR=""#));
    }
}
