//! Offline-safe GitHub Releases auto-updater for MONOLITH DAW.
//! Queries `https://api.github.com/repos/youngtoaster/MONOLITH/releases/latest`
//! only when triggered on startup (if enabled) or manually from Settings,
//! streams `Monolith-Setup-*.exe` with live progress, silently installs while
//! upgrading, and cleanly restarts the desktop application.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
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
    digest: Option<String>,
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
    let major = parts
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    let minor = parts
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    let patch = parts
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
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

struct Installer<'a> {
    name: &'a str,
    url: &'a str,
    size: u64,
    sha256: &'a str,
}

impl GitHubRelease {
    fn installer(&self) -> Result<Installer<'_>, String> {
        let (major, minor, patch) = normalize_semver(&self.tag_name);
        let version = format!("{major}.{minor}.{patch}");
        if self.draft || self.prerelease || self.tag_name != format!("v{version}") {
            return Err("This is not a stable MONOLITH release.".into());
        }

        let name = format!("Monolith-Setup-{version}.exe");
        let url =
            format!("https://github.com/youngtoaster/MONOLITH/releases/download/v{version}/{name}");
        let asset = self
            .assets
            .iter()
            .find(|a| a.name == name && a.browser_download_url == url)
            .ok_or("The official Windows installer is unavailable for this release.")?;
        let size = asset
            .size
            .filter(|&size| size >= 500_000)
            .ok_or("Missing or invalid Windows installer size.")?;
        let sha256 = asset
            .digest
            .as_deref()
            .and_then(|s| s.strip_prefix("sha256:"))
            .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or("GitHub has not provided a valid installer checksum. Check again later.")?;
        Ok(Installer {
            name: &asset.name,
            url: &asset.browser_download_url,
            size,
            sha256,
        })
    }
}

impl Installer<'_> {
    fn verify(&self, bytes: &[u8]) -> Result<(), String> {
        if bytes.len() as u64 != self.size || !bytes.starts_with(b"MZ") {
            return Err("The Windows installer is incomplete or invalid. Please retry.".into());
        }
        let actual: String = Sha256::digest(bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        if !actual.eq_ignore_ascii_case(self.sha256) {
            return Err("The installer checksum does not match GitHub. Update canceled.".into());
        }
        Ok(())
    }
}

async fn fetch_latest_release() -> Result<GitHubRelease, String> {
    let ua = format!("Monolith-DAW/{CURRENT_APP_VERSION}");
    let mut cmd = Command::new("curl.exe");
    cmd.args([
        "--disable",
        "--proto",
        "=https",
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

    serde_json::from_slice(&out.stdout).map_err(|e| format!("Invalid GitHub release JSON: {e}"))
}

pub async fn check_github_latest_release() -> Result<AppUpdateInfo, String> {
    let rel = fetch_latest_release().await?;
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
    let setup_asset = rel.installer()?;
    let installer_url = Some(setup_asset.url.to_owned());
    let installer_name = Some(setup_asset.name.to_owned());
    let installer_size_bytes = setup_asset.size;
    let newer = is_version_newer(&latest_version, CURRENT_APP_VERSION);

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
    expected_sha256: &str,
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
# The file can change while we wait for the app to exit. Check again before each launch.
function Invoke-VerifiedSetup([string]$options) {{
  if ((Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash -ne '{expected_sha256}') {{
    Log-Step "Installer checksum changed. Canceling the upgrade."
    return -2
  }}
  $proc = Start-Process -FilePath $installer -ArgumentList $options -Wait -PassThru
  if ($proc) {{ return $proc.ExitCode }}
  return -1
}}
Log-Step "Launching silent installer: $installer $argLine"
$exitCode = Invoke-VerifiedSetup $argLine
Log-Step "Installer finished with exit code $exitCode"
if ($exitCode -ne 0 -and $exitCode -ne -2) {{
  Log-Step "Silent upgrade returned non-zero ($exitCode); falling back to interactive installer"
  $fbCode = Invoke-VerifiedSetup "`"/DIR=$installDir`""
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
    // Fetch fresh metadata at the point of installation; never trust a URL or
    // checksum supplied by the webview, and never switch versions under the user.
    let release = fetch_latest_release().await?;
    let installer = release.installer()?;
    if !is_version_newer(&release.tag_name, CURRENT_APP_VERSION)
        || installer.url != installer_url
        || installer.name != installer_name
        || installer.size != expected_size_bytes
    {
        return Err("The available update has changed. Check for updates again.".into());
    }
    let final_name = installer.name;
    let update_dir = std::env::temp_dir().join("MonolithUpdate");
    tokio::fs::create_dir_all(&update_dir)
        .await
        .map_err(|e| format!("Failed to create updater temp directory: {e}"))?;
    let installer_path = update_dir.join(final_name);
    let _ = tokio::fs::remove_file(&installer_path).await;

    let _ = on_progress.send(UpdateProgressEvent {
        stage: "downloading".to_string(),
        percent: 5.0,
        message: format!("Downloading {final_name} from GitHub Releases..."),
    });

    let ua = format!("Monolith-DAW/{CURRENT_APP_VERSION}");
    let mut dl_cmd = Command::new("curl.exe");
    dl_cmd.args([
        "--disable",
        "--proto",
        "=https",
        "-sSL",
        "--fail",
        "--max-time",
        "240",
        "--max-filesize",
        &installer.size.to_string(),
        "-H",
        &format!("User-Agent: {ua}"),
        "-o",
        &installer_path.to_string_lossy(),
        installer.url,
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
                    let pct = ((bytes as f64 / installer.size as f64) * 88.0 + 6.0).clamp(6.0, 94.0) as f32;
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
    if let Err(error) = installer.verify(&bytes) {
        let _ = tokio::fs::remove_file(&installer_path).await;
        return Err(error);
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
        installer.sha256,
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
    }

    fn fixture() -> (GitHubRelease, Vec<u8>) {
        let mut bytes = vec![0; 500_000];
        bytes[..2].copy_from_slice(b"MZ");
        let release = serde_json::from_value(serde_json::json!({
            "tag_name": "v3.3.5",
            "assets": [
                {"name": "Other-Setup.exe", "browser_download_url": "https://github.com/other/setup.exe"},
                {
                    "name": "Monolith-Setup-3.3.5.exe",
                    "browser_download_url": "https://github.com/youngtoaster/MONOLITH/releases/download/v3.3.5/Monolith-Setup-3.3.5.exe",
                    "size": bytes.len(),
                    "digest": "sha256:106e83a0fa17fb7364941bb6812f3d6383848c9120cc7b0de8938649f7d77607"
                }
            ]
        })).unwrap();
        (release, bytes)
    }

    #[test]
    fn updater_verifies_the_exact_release_asset_and_bytes() {
        let (release, mut bytes) = fixture();
        let installer = release.installer().unwrap();
        assert_eq!(installer.name, "Monolith-Setup-3.3.5.exe");
        installer.verify(&bytes).unwrap();
        assert!(installer.verify(&bytes[1..]).is_err());
        bytes[42] ^= 1;
        assert!(installer.verify(&bytes).is_err());
    }

    #[test]
    fn updater_rejects_mislabeled_or_unverifiable_installers() {
        let (mut release, _) = fixture();
        release.prerelease = true;
        assert!(release.installer().is_err());
        release.prerelease = false;
        release.tag_name = "v3.3.6".into();
        assert!(release.installer().is_err());
        release.tag_name = "v3.3.5".into();
        release.assets[1].browser_download_url = release.assets[1]
            .browser_download_url
            .replace("youngtoaster", "other");
        assert!(release.installer().is_err());

        let (mut release, _) = fixture();
        release.assets[1].digest = None;
        assert!(release.installer().is_err());
        release.assets[1].digest = Some("sha256:invalid".into());
        assert!(release.installer().is_err());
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
            &"a".repeat(64),
        );
        assert!(script.contains("Get-FileHash -LiteralPath $installer -Algorithm SHA256"));
        assert!(script.contains(&"a".repeat(64)));
        assert!(script.contains(r#"`"/LOG=$installLog`""#));
        assert!(script.contains(r#"`"/DIR=$installDir`""#));
        assert!(!script.contains(r#"/LOG=""#));
        assert!(!script.contains(r#"/DIR=""#));
    }
}
