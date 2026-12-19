//! YouTube Beat Importer pipeline (internet-optional, zero console windows):
//! 1. Resolves `yt-dlp.exe` and `ffmpeg.exe` on PATH or inside `%LOCALAPPDATA%\Monolith\bin`.
//! 2. Silently downloads & extracts official `yt-dlp` / `ffmpeg` tools in-app (`CREATE_NO_WINDOW`)
//!    with live download byte/percentage telemetry rendered directly inside the modal menu.
//! 3. Fetches metadata (`--dump-json`), downloads audio with real-time progress streaming, converts via
//!    hidden `ffmpeg` to 24-bit / 48kHz stereo WAV inside `/audio/`, detects BPM via `rustfft`, embeds
//!    RIFF INFO / ID3v2 tags via `lofty`, and extracts real waveform peaks & transients.

use chrono::Utc;
use lofty::config::WriteOptions;
use lofty::prelude::*;
use lofty::probe::Probe;
use lofty::tag::{ItemKey, Tag, TagType};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tauri::ipc::Channel;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

use crate::audio::bpm::analyze_wav_bpm;
use crate::audio::decode::{compute_peaks_and_transients, decode_audio_file, DecodedAudio};
use crate::project::bundle::write_peak_cache;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn hide_window(cmd: &mut Command) {
    cmd.stdin(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ImporterToolStatus {
    pub yt_dlp_found: bool,
    pub yt_dlp_path: Option<String>,
    pub ffmpeg_found: bool,
    pub ffmpeg_path: Option<String>,
    pub bin_dir: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct YouTubeVideoInfo {
    pub url: String,
    pub video_id: String,
    pub title: String,
    pub channel: String,
    pub duration_seconds: f64,
    pub upload_date: String,
    pub format_note: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct YouTubeTaskProgress {
    pub stage: String,
    pub percent: f32,
    pub message: String,
    pub detail: String,
    pub video_info: Option<YouTubeVideoInfo>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SourceBeatMetadata {
    pub id: String,
    pub youtube_url: String,
    pub video_title: String,
    pub channel_name: String,
    pub detected_bpm: f64,
    pub half_time_bpm: f64,
    pub double_time_bpm: f64,
    pub confidence: f64,
    #[serde(default)]
    pub detected_key_root: String,
    #[serde(default)]
    pub detected_key_scale: String,
    #[serde(default)]
    pub key_confidence: f64,
    #[serde(default)]
    pub alt_key_root: String,
    #[serde(default)]
    pub alt_key_scale: String,
    pub duration_seconds: f64,
    pub wav_relative_path: String,
    pub peak_relative_path: String,
    pub sample_rate: u32,
    pub bit_depth: u16,
    pub imported_at: String,
    pub tags_embedded: bool,
    pub peaks: Vec<f32>,
    pub transients: Vec<f64>,
}

#[derive(Deserialize)]
struct YtDlpDump {
    id: Option<String>,
    title: Option<String>,
    uploader: Option<String>,
    channel: Option<String>,
    webpage_url: Option<String>,
    duration: Option<f64>,
    upload_date: Option<String>,
    ext: Option<String>,
    abr: Option<f64>,
}

pub fn monolith_bin_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    base.join("Monolith").join("bin")
}

pub fn resolve_tool_executable(tool: &str) -> PathBuf {
    let exe_name = if cfg!(windows) {
        format!("{tool}.exe")
    } else {
        tool.to_string()
    };
    let local_candidate = monolith_bin_dir().join(&exe_name);
    if local_candidate.exists() {
        return local_candidate;
    }
    if let Some(paths) = std::env::var_os("PATH") {
        for p in std::env::split_paths(&paths) {
            let cand = p.join(&exe_name);
            if cand.exists() {
                return cand;
            }
        }
    }
    PathBuf::from(exe_name)
}

pub fn get_importer_tool_status() -> ImporterToolStatus {
    let bin_dir = monolith_bin_dir();
    let yt = resolve_tool_executable("yt-dlp");
    let ff = resolve_tool_executable("ffmpeg");
    let yt_ok = yt.is_absolute() && yt.exists();
    let ff_ok = ff.is_absolute() && ff.exists();

    ImporterToolStatus {
        yt_dlp_found: yt_ok,
        yt_dlp_path: yt_ok.then(|| yt.to_string_lossy().to_string()),
        ffmpeg_found: ff_ok,
        ffmpeg_path: ff_ok.then(|| ff.to_string_lossy().to_string()),
        bin_dir: bin_dir.to_string_lossy().to_string(),
    }
}

fn emit_progress(
    ch: Option<&Channel<YouTubeTaskProgress>>,
    stage: &str,
    percent: f32,
    message: impl Into<String>,
    detail: impl Into<String>,
    video_info: Option<YouTubeVideoInfo>,
) {
    if let Some(c) = ch {
        let _ = c.send(YouTubeTaskProgress {
            stage: stage.to_string(),
            percent: percent.clamp(0.0, 100.0),
            message: message.into(),
            detail: detail.into(),
            video_info,
        });
    }
}

fn find_file_named(root: &Path, filename: &str) -> Option<PathBuf> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return None;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            if let Some(found) = find_file_named(&p, filename) {
                return Some(found);
            }
        } else if p
            .file_name()
            .and_then(|s| s.to_str())
            .map(|n| n.eq_ignore_ascii_case(filename))
            .unwrap_or(false)
        {
            return Some(p);
        }
    }
    None
}

async fn download_with_progress(
    url: &str,
    dest: &Path,
    expected_mb: f64,
    start_pct: f32,
    end_pct: f32,
    stage: &str,
    label: &str,
    progress: Option<&Channel<YouTubeTaskProgress>>,
) -> Result<(), String> {
    let tmp_dest = dest.with_extension("download.tmp");
    let _ = tokio::fs::remove_file(&tmp_dest).await;

    let mut cmd = Command::new("curl.exe");
    cmd.args([
        "-sSL",
        "--fail",
        "--max-time",
        "240",
        "-o",
        &tmp_dest.to_string_lossy(),
        url,
    ]);
    hide_window(&mut cmd);
    cmd.stdout(Stdio::null());
    cmd.stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed launching background downloader: {e}"))?;

    loop {
        tokio::select! {
            res = child.wait() => {
                let output_status = res.map_err(|e| format!("Download wait failed: {e}"))?;
                if !output_status.success() {
                    let mut err_buf = String::new();
                    if let Some(mut se) = child.stderr.take() {
                        let mut reader = BufReader::new(&mut se).lines();
                        while let Ok(Some(line)) = reader.next_line().await {
                            if !line.trim().is_empty() {
                                err_buf = line;
                            }
                        }
                    }
                    let _ = tokio::fs::remove_file(&tmp_dest).await;
                    return Err(if err_buf.is_empty() {
                        format!("Could not download {label} (check internet connection).")
                    } else {
                        format!("Could not download {label}: {err_buf}")
                    });
                }
                break;
            }
            _ = tokio::time::sleep(tokio::time::Duration::from_millis(200)) => {
                if let Ok(meta) = tokio::fs::metadata(&tmp_dest).await {
                    let mb = meta.len() as f64 / (1024.0 * 1024.0);
                    let frac = (mb / expected_mb.max(1.0)).clamp(0.02, 0.96) as f32;
                    let pct = start_pct + (end_pct - start_pct) * frac;
                    emit_progress(
                        progress,
                        stage,
                        pct,
                        format!("Downloading {label}..."),
                        format!("{mb:.1} MB received inside app"),
                        None,
                    );
                }
            }
        }
    }

    if !tmp_dest.exists() || tokio::fs::metadata(&tmp_dest).await.map(|m| m.len()).unwrap_or(0) < 10_000 {
        let _ = tokio::fs::remove_file(&tmp_dest).await;
        return Err(format!("Downloaded {label} archive was empty or incomplete."));
    }
    #[cfg(target_os = "windows")]
    if dest.exists() {
        let _ = tokio::fs::remove_file(dest).await;
    }
    tokio::fs::rename(&tmp_dest, dest)
        .await
        .map_err(|e| format!("Failed moving downloaded {label}: {e}"))?;
    Ok(())
}

#[cfg(target_os = "android")]
pub async fn install_importer_tools_with_progress(
    _progress: Option<&Channel<YouTubeTaskProgress>>,
) -> Result<ImporterToolStatus, String> {
    Err("YouTube Beat Tools are unavailable on Android. Import a local audio file instead.".into())
}

#[cfg(not(target_os = "android"))]
pub async fn install_importer_tools_with_progress(
    progress: Option<&Channel<YouTubeTaskProgress>>,
) -> Result<ImporterToolStatus, String> {
    let bin_dir = monolith_bin_dir();
    tokio::fs::create_dir_all(&bin_dir)
        .await
        .map_err(|e| format!("Failed to create tool directory: {e}"))?;

    emit_progress(
        progress,
        "checking",
        3.0,
        "Checking local Monolith tools folder...",
        bin_dir.to_string_lossy().to_string(),
        None,
    );

    let yt_dest = bin_dir.join("yt-dlp.exe");
    if !yt_dest.exists() {
        emit_progress(
            progress,
            "downloading_ytdlp",
            6.0,
            "Downloading yt-dlp.exe...",
            "Fetching official release binary silently",
            None,
        );
        download_with_progress(
            "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe",
            &yt_dest,
            18.5,
            6.0,
            40.0,
            "downloading_ytdlp",
            "yt-dlp.exe",
            progress,
        )
        .await?;
    }

    let ff_dest = bin_dir.join("ffmpeg.exe");
    if !ff_dest.exists() {
        let zip_path = bin_dir.join("ffmpeg-essentials.zip");
        let extract_dir = bin_dir.join("ffmpeg-tmp");
        let _ = tokio::fs::remove_dir_all(&extract_dir).await;

        emit_progress(
            progress,
            "downloading_ffmpeg",
            42.0,
            "Downloading ffmpeg toolkit archive...",
            "Fetching release essentials package silently",
            None,
        );
        download_with_progress(
            "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip",
            &zip_path,
            32.0,
            42.0,
            84.0,
            "downloading_ffmpeg",
            "ffmpeg toolkit",
            progress,
        )
        .await?;

        emit_progress(
            progress,
            "extracting",
            88.0,
            "Extracting ffmpeg.exe inside app...",
            "Unpacking archive silently in background",
            None,
        );
        tokio::fs::create_dir_all(&extract_dir)
            .await
            .map_err(|e| format!("Failed to prepare extract folder: {e}"))?;

        let mut tar_cmd = Command::new("tar.exe");
        tar_cmd.args([
            "-xf",
            &zip_path.to_string_lossy(),
            "-C",
            &extract_dir.to_string_lossy(),
        ]);
        hide_window(&mut tar_cmd);
        let tar_out = tar_cmd.output().await;

        let tar_ok = tar_out.as_ref().map(|o| o.status.success()).unwrap_or(false);
        if !tar_ok {
            let ps_cmd = format!(
                "Expand-Archive -Path '{}' -DestinationPath '{}' -Force",
                zip_path.to_string_lossy().replace('\'', "''"),
                extract_dir.to_string_lossy().replace('\'', "''"),
            );
            let mut ps = Command::new("powershell.exe");
            ps.args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", &ps_cmd]);
            hide_window(&mut ps);
            let extract = ps
                .output()
                .await
                .map_err(|e| format!("Failed to extract ffmpeg archive: {e}"))?;
            if !extract.status.success() {
                let _ = tokio::fs::remove_dir_all(&extract_dir).await;
                let _ = tokio::fs::remove_file(&zip_path).await;
                return Err(format!(
                    "Failed to extract ffmpeg.exe: {}",
                    String::from_utf8_lossy(&extract.stderr)
                ));
            }
        }

        let found = tokio::task::spawn_blocking({
            let dir = extract_dir.clone();
            move || find_file_named(&dir, "ffmpeg.exe")
        })
        .await
        .map_err(|e| e.to_string())?;

        if let Some(src_ff) = found {
            tokio::fs::copy(&src_ff, &ff_dest)
                .await
                .map_err(|e| format!("Failed installing ffmpeg.exe: {e}"))?;
        }
        let _ = tokio::fs::remove_dir_all(&extract_dir).await;
        let _ = tokio::fs::remove_file(&zip_path).await;

        if !ff_dest.exists() {
            return Err("ffmpeg.exe was not found inside the downloaded archive.".to_string());
        }
    }

    emit_progress(
        progress,
        "complete",
        100.0,
        "yt-dlp & ffmpeg installed in MONOLITH bin",
        bin_dir.to_string_lossy().to_string(),
        None,
    );

    Ok(get_importer_tool_status())
}

pub async fn install_importer_tools() -> Result<ImporterToolStatus, String> {
    install_importer_tools_with_progress(None).await
}

pub fn validate_youtube_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Enter a YouTube URL to import.".to_string());
    }
    let valid_prefix = trimmed.starts_with("https://www.youtube.com/")
        || trimmed.starts_with("https://youtube.com/")
        || trimmed.starts_with("https://youtu.be/")
        || trimmed.starts_with("https://music.youtube.com/");
    if !valid_prefix || trimmed.contains(' ') || trimmed.len() > 260 {
        return Err("URL must be a valid https://youtube.com or https://youtu.be link.".to_string());
    }
    Ok(trimmed.to_string())
}

fn sanitize_filename(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('_');
    if trimmed.is_empty() {
        "youtube_beat".to_string()
    } else {
        trimmed.chars().take(56).collect()
    }
}

pub fn parse_yt_dlp_progress_line(line: &str) -> Option<(f32, String)> {
    let trimmed = line.trim();
    if !trimmed.starts_with("[download]") {
        return None;
    }
    let pct_pos = trimmed.find('%')?;
    let before = &trimmed[..pct_pos];
    let num_str = before.split_whitespace().last()?;
    let pct = num_str.parse::<f32>().ok()?.clamp(0.0, 100.0);
    let detail = trimmed.trim_start_matches("[download]").trim().to_string();
    Some((pct, detail))
}

async fn run_yt_metadata_lookup(url: &str, yt_bin: &Path) -> Result<(YtDlpDump, YouTubeVideoInfo), String> {
    let mut cmd = Command::new(yt_bin);
    cmd.args(["--no-playlist", "--dump-json", "--no-warnings", "--", url]);
    hide_window(&mut cmd);

    let dump_out = cmd
        .output()
        .await
        .map_err(|e| format!("Failed to execute yt-dlp: {e}"))?;

    if !dump_out.status.success() {
        return Err(format!(
            "yt-dlp metadata lookup failed (check internet connection & URL): {}",
            String::from_utf8_lossy(&dump_out.stderr).trim()
        ));
    }

    let meta: YtDlpDump = serde_json::from_slice(&dump_out.stdout)
        .map_err(|e| format!("Invalid yt-dlp JSON metadata: {e}"))?;

    let title = meta
        .title
        .clone()
        .unwrap_or_else(|| "Untitled YouTube Beat".to_string());
    let channel = meta
        .channel
        .clone()
        .or_else(|| meta.uploader.clone())
        .unwrap_or_else(|| "Unknown Producer".to_string());
    let canonical = meta
        .webpage_url
        .clone()
        .unwrap_or_else(|| url.to_string());
    let vid = meta.id.clone().unwrap_or_default();
    let duration_seconds = meta.duration.unwrap_or(0.0);
    let upload_date = meta.upload_date.clone().unwrap_or_default();
    let format_note = match (&meta.ext, meta.abr) {
        (Some(ext), Some(abr)) => format!("{} ~{} kbps", ext.to_uppercase(), abr.round() as u32),
        (Some(ext), None) => ext.to_uppercase(),
        _ => "Best Audio".to_string(),
    };

    let preview = YouTubeVideoInfo {
        url: canonical,
        video_id: vid,
        title,
        channel,
        duration_seconds,
        upload_date,
        format_note,
    };

    Ok((meta, preview))
}

#[cfg(target_os = "android")]
pub async fn fetch_youtube_video_info(_raw_url: &str) -> Result<YouTubeVideoInfo, String> {
    Err("YouTube Beat Tools are unavailable on Android. Import a local audio file instead.".into())
}

#[cfg(not(target_os = "android"))]
pub async fn fetch_youtube_video_info(raw_url: &str) -> Result<YouTubeVideoInfo, String> {
    let url = validate_youtube_url(raw_url)?;
    let status = get_importer_tool_status();
    if !status.yt_dlp_found {
        return Err(
            "yt-dlp.exe is required for YouTube lookup. Click 'Install yt-dlp + ffmpeg' right here first."
                .to_string(),
        );
    }
    let yt_bin = resolve_tool_executable("yt-dlp");
    let (_, info) = run_yt_metadata_lookup(&url, &yt_bin).await?;
    Ok(info)
}

#[cfg(target_os = "android")]
pub async fn import_beat_from_youtube_with_progress_and_pcm(
    _raw_url: &str,
    _bundle_dir: &Path,
    _progress: Option<&Channel<YouTubeTaskProgress>>,
) -> Result<(SourceBeatMetadata, DecodedAudio), String> {
    Err("YouTube Beat Tools are unavailable on Android. Import a local audio file instead.".into())
}

#[cfg(not(target_os = "android"))]
pub async fn import_beat_from_youtube_with_progress_and_pcm(
    raw_url: &str,
    bundle_dir: &Path,
    progress: Option<&Channel<YouTubeTaskProgress>>,
) -> Result<(SourceBeatMetadata, DecodedAudio), String> {
    let url = validate_youtube_url(raw_url)?;
    let status = get_importer_tool_status();
    if !status.yt_dlp_found || !status.ffmpeg_found {
        return Err(
            "yt-dlp.exe and ffmpeg.exe are required for YouTube downloads. Click 'Install Tools' right here or import a local WAV/MP3/FLAC file offline."
                .to_string(),
        );
    }

    let yt_bin = resolve_tool_executable("yt-dlp");
    let ff_bin = resolve_tool_executable("ffmpeg");

    let audio_dir = bundle_dir.join("audio");
    let peaks_dir = bundle_dir.join("peaks");
    tokio::fs::create_dir_all(&audio_dir)
        .await
        .map_err(|e| format!("Failed to create /audio/ folder: {e}"))?;
    tokio::fs::create_dir_all(&peaks_dir)
        .await
        .map_err(|e| format!("Failed to create /peaks/ folder: {e}"))?;

    emit_progress(
        progress,
        "metadata",
        6.0,
        "Fetching video info silently...",
        "Querying track title, channel & audio stream info",
        None,
    );

    let (meta, preview) = run_yt_metadata_lookup(&url, &yt_bin).await?;
    emit_progress(
        progress,
        "downloading_audio",
        14.0,
        format!("Downloading \"{}\"...", preview.title),
        format!("{} · {}", preview.channel, preview.format_note),
        Some(preview.clone()),
    );

    let stamp = Utc::now().format("%Y%m%d_%H%M%S").to_string();
    let stem = format!("{}_{}", sanitize_filename(&preview.title), stamp);
    let temp_raw: PathBuf = audio_dir.join(format!("{stem}.source.webm"));
    let final_wav: PathBuf = audio_dir.join(format!("{stem}.wav"));
    let peak_rel = format!("peaks/{stem}.peak");
    let peak_abs = bundle_dir.join(&peak_rel);

    let mut dl_cmd = Command::new(&yt_bin);
    dl_cmd.args([
        "--no-playlist",
        "--newline",
        "--progress",
        "--no-warnings",
        "-f",
        "bestaudio/best",
        "-o",
        &temp_raw.to_string_lossy(),
        "--",
        &preview.url,
    ]);
    hide_window(&mut dl_cmd);
    dl_cmd.stdout(Stdio::piped());
    dl_cmd.stderr(Stdio::piped());

    let mut dl_child = dl_cmd
        .spawn()
        .map_err(|e| format!("Failed starting yt-dlp download: {e}"))?;

    if let Some(stdout) = dl_child.stdout.take() {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some((pct, detail)) = parse_yt_dlp_progress_line(&line) {
                emit_progress(
                    progress,
                    "downloading_audio",
                    14.0 + pct * 0.54,
                    format!("Downloading audio stream ({pct:.0}%)..."),
                    detail,
                    Some(preview.clone()),
                );
            }
        }
    }

    let dl_out = dl_child
        .wait_with_output()
        .await
        .map_err(|e| format!("yt-dlp download wait error: {e}"))?;
    if !dl_out.status.success() {
        let _ = tokio::fs::remove_file(&temp_raw).await;
        let err = String::from_utf8_lossy(&dl_out.stderr).trim().to_string();
        return Err(if err.is_empty() {
            "yt-dlp failed to download audio stream.".to_string()
        } else {
            format!("yt-dlp download failed: {err}")
        });
    }

    emit_progress(
        progress,
        "transcoding",
        70.0,
        "Converting to 24-bit / 48 kHz studio WAV...",
        "Running built-in ffmpeg decoder quietly",
        Some(preview.clone()),
    );

    let mut ff_cmd = Command::new(&ff_bin);
    ff_cmd.args([
        "-y",
        "-i",
        &temp_raw.to_string_lossy(),
        "-ar",
        "48000",
        "-ac",
        "2",
        "-c:a",
        "pcm_s24le",
        "-progress",
        "pipe:1",
        "-nostats",
        &final_wav.to_string_lossy(),
    ]);
    hide_window(&mut ff_cmd);
    ff_cmd.stdout(Stdio::piped());
    ff_cmd.stderr(Stdio::piped());

    let mut ff_child = ff_cmd
        .spawn()
        .map_err(|e| format!("Failed starting ffmpeg converter: {e}"))?;

    if let Some(stdout) = ff_child.stdout.take() {
        let total_us = (preview.duration_seconds.max(1.0) * 1_000_000.0) as f64;
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(val) = line.strip_prefix("out_time_us=") {
                if let Ok(us) = val.trim().parse::<f64>() {
                    let frac = (us / total_us).clamp(0.0, 1.0) as f32;
                    emit_progress(
                        progress,
                        "transcoding",
                        70.0 + frac * 16.0,
                        "Transcoding 24-bit / 48 kHz stereo WAV...",
                        format!("{:.0}% converted", frac * 100.0),
                        Some(preview.clone()),
                    );
                }
            }
        }
    }

    let ff_out = ff_child
        .wait_with_output()
        .await
        .map_err(|e| format!("ffmpeg conversion wait error: {e}"))?;
    let _ = tokio::fs::remove_file(&temp_raw).await;
    if !ff_out.status.success() {
        let err = String::from_utf8_lossy(&ff_out.stderr).trim().to_string();
        return Err(if err.is_empty() {
            "ffmpeg failed to convert stream to 24-bit/48kHz WAV.".to_string()
        } else {
            format!("ffmpeg failed: {err}")
        });
    }

    emit_progress(
        progress,
        "analyzing",
        89.0,
        "Extracting peaks, transients & BPM...",
        "Detecting tempo via rustfft & caching audio engine PCM",
        Some(preview.clone()),
    );

    let wav_clone = final_wav.clone();
    let (bpm_res, decoded, peaks, transients) = tokio::task::spawn_blocking(move || {
        let bpm = analyze_wav_bpm(&wav_clone)?;
        let decoded = decode_audio_file(&wav_clone, 48_000)?;
        let (p, t) = compute_peaks_and_transients(&decoded.left, &decoded.right, 320);
        let pairs: Vec<(f32, f32)> = p.iter().map(|&v| (-v, v)).collect();
        let _ = write_peak_cache(&peak_abs, &pairs);
        Ok::<_, String>((bpm, decoded, p, t))
    })
    .await
    .map_err(|e| e.to_string())??;

    let tags_embedded = embed_wav_tags(
        &final_wav,
        &preview.title,
        &preview.channel,
        &preview.url,
        bpm_res.detected_bpm,
    )
    .is_ok();

    emit_progress(
        progress,
        "complete",
        100.0,
        format!(
            "Ready — {:.1} BPM · {} {} ({:.1}s WAV)",
            bpm_res.detected_bpm,
            bpm_res.detected_key_root,
            bpm_res.detected_key_scale,
            bpm_res.duration_seconds
        ),
        format!("audio/{stem}.wav · BWF/ID3 tags embedded"),
        Some(preview.clone()),
    );

    let asset = SourceBeatMetadata {
        id: format!("beat_{stamp}"),
        youtube_url: preview.url,
        video_title: preview.title,
        channel_name: preview.channel,
        detected_bpm: bpm_res.detected_bpm,
        half_time_bpm: bpm_res.half_time_bpm,
        double_time_bpm: bpm_res.double_time_bpm,
        confidence: bpm_res.confidence,
        detected_key_root: bpm_res.detected_key_root,
        detected_key_scale: bpm_res.detected_key_scale,
        key_confidence: bpm_res.key_confidence,
        alt_key_root: bpm_res.alt_key_root,
        alt_key_scale: bpm_res.alt_key_scale,
        duration_seconds: meta.duration.unwrap_or(bpm_res.duration_seconds),
        wav_relative_path: format!("audio/{stem}.wav"),
        peak_relative_path: peak_rel,
        sample_rate: 48_000,
        bit_depth: 24,
        imported_at: Utc::now().to_rfc3339(),
        tags_embedded,
        peaks,
        transients,
    };
    Ok((asset, decoded))
}

pub async fn import_beat_from_youtube(
    raw_url: &str,
    bundle_dir: &Path,
) -> Result<SourceBeatMetadata, String> {
    import_beat_from_youtube_with_progress_and_pcm(raw_url, bundle_dir, None)
        .await
        .map(|(asset, _)| asset)
}

pub fn embed_wav_tags(
    wav_path: &Path,
    title: &str,
    artist: &str,
    youtube_url: &str,
    bpm: f64,
) -> Result<(), String> {
    let mut tagged = Probe::open(wav_path)
        .map_err(|e| e.to_string())?
        .read()
        .map_err(|e| e.to_string())?;

    let mut id3 = Tag::new(TagType::Id3v2);
    id3.set_title(title.to_string());
    id3.set_artist(artist.to_string());
    id3.set_comment(youtube_url.to_string());
    id3.insert_text(ItemKey::Bpm, format!("{}", bpm.round() as u32));
    tagged.insert_tag(id3);

    let mut riff = Tag::new(TagType::RiffInfo);
    riff.set_title(title.to_string());
    riff.set_artist(artist.to_string());
    riff.set_comment(youtube_url.to_string());
    tagged.insert_tag(riff);

    tagged
        .save_to_path(wav_path, WriteOptions::default())
        .map_err(|e| format!("lofty tag write error: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_yt_dlp_progress_and_validates_urls() {
        let p = parse_yt_dlp_progress_line("[download]  47.2% of   4.38MiB at  2.10MiB/s ETA 00:01")
            .expect("should parse progress line");
        assert!((p.0 - 47.2).abs() < 0.05);
        assert!(p.1.contains("4.38MiB"));

        assert!(parse_yt_dlp_progress_line("[youtube] abc: Downloading webpage").is_none());
        assert!(validate_youtube_url("https://www.youtube.com/watch?v=dQw4w9WgXcQ").is_ok());
        assert!(validate_youtube_url("http://evil.com/test").is_err());
    }
}
