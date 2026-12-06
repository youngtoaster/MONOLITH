//! YouTube Beat Importer pipeline (internet-optional):
//! 1. Resolves `yt-dlp.exe` and `ffmpeg.exe` on PATH or inside `%LOCALAPPDATA%\Monolith\bin`.
//! 2. Optionally downloads official `yt-dlp` / `ffmpeg` tools into `%LOCALAPPDATA%\Monolith\bin`
//!    only when explicitly triggered by the user while online.
//! 3. Fetches metadata (`--dump-json`), downloads best audio stream, converts via `ffmpeg`
//!    to 24-bit / 48kHz stereo WAV inside `/audio/`, detects BPM via `rustfft`, embeds
//!    RIFF INFO / ID3v2 tags via `lofty`, and extracts real waveform peaks & transients.

use chrono::Utc;
use lofty::config::WriteOptions;
use lofty::prelude::*;
use lofty::probe::Probe;
use lofty::tag::{ItemKey, Tag, TagType};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tokio::process::Command;

use crate::audio::bpm::analyze_wav_bpm;
use crate::audio::decode::{compute_peaks_and_transients, decode_audio_file};
use crate::project::bundle::write_peak_cache;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ImporterToolStatus {
    pub yt_dlp_found: bool,
    pub yt_dlp_path: Option<String>,
    pub ffmpeg_found: bool,
    pub ffmpeg_path: Option<String>,
    pub bin_dir: String,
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
    title: Option<String>,
    uploader: Option<String>,
    channel: Option<String>,
    webpage_url: Option<String>,
    duration: Option<f64>,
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

pub async fn install_importer_tools() -> Result<ImporterToolStatus, String> {
    let bin_dir = monolith_bin_dir();
    tokio::fs::create_dir_all(&bin_dir)
        .await
        .map_err(|e| format!("Failed to create tool directory: {e}"))?;

    let yt_dest = bin_dir.join("yt-dlp.exe");
    if !yt_dest.exists() {
        let out = Command::new("curl.exe")
            .args([
                "-L",
                "--fail",
                "--silent",
                "--show-error",
                "-o",
                &yt_dest.to_string_lossy(),
                "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe",
            ])
            .output()
            .await
            .map_err(|e| format!("Failed to launch curl.exe: {e}"))?;
        if !out.status.success() {
            return Err(format!(
                "Could not download yt-dlp.exe (check internet connection): {}",
                String::from_utf8_lossy(&out.stderr)
            ));
        }
    }

    let ff_dest = bin_dir.join("ffmpeg.exe");
    if !ff_dest.exists() {
        let zip_path = bin_dir.join("ffmpeg-essentials.zip");
        let extract_dir = bin_dir.join("ffmpeg-tmp");
        let out = Command::new("curl.exe")
            .args([
                "-L",
                "--fail",
                "--silent",
                "--show-error",
                "-o",
                &zip_path.to_string_lossy(),
                "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip",
            ])
            .output()
            .await
            .map_err(|e| format!("Failed to download ffmpeg archive: {e}"))?;
        if !out.status.success() {
            return Err(format!(
                "Could not download ffmpeg archive (check internet connection): {}",
                String::from_utf8_lossy(&out.stderr)
            ));
        }

        let ps_cmd = format!(
            "Expand-Archive -Path '{}' -DestinationPath '{}' -Force; $exe = Get-ChildItem -Path '{}' -Recurse -Filter 'ffmpeg.exe' | Select-Object -First 1; if ($exe) {{ Copy-Item $exe.FullName -Destination '{}' -Force }}; Remove-Item '{}' -Recurse -Force -ErrorAction SilentlyContinue; Remove-Item '{}' -Force -ErrorAction SilentlyContinue",
            zip_path.to_string_lossy().replace('\'', "''"),
            extract_dir.to_string_lossy().replace('\'', "''"),
            extract_dir.to_string_lossy().replace('\'', "''"),
            ff_dest.to_string_lossy().replace('\'', "''"),
            extract_dir.to_string_lossy().replace('\'', "''"),
            zip_path.to_string_lossy().replace('\'', "''"),
        );
        let extract = Command::new("powershell.exe")
            .args(["-NoProfile", "-Command", &ps_cmd])
            .output()
            .await
            .map_err(|e| format!("Failed to extract ffmpeg.exe: {e}"))?;
        if !extract.status.success() || !ff_dest.exists() {
            return Err(format!(
                "Failed to extract ffmpeg.exe: {}",
                String::from_utf8_lossy(&extract.stderr)
            ));
        }
    }

    Ok(get_importer_tool_status())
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

pub async fn import_beat_from_youtube(
    raw_url: &str,
    bundle_dir: &Path,
) -> Result<SourceBeatMetadata, String> {
    let url = validate_youtube_url(raw_url)?;
    let status = get_importer_tool_status();
    if !status.yt_dlp_found || !status.ffmpeg_found {
        return Err(
            "yt-dlp.exe and ffmpeg.exe are required for YouTube downloads. Click 'Install Tools' in this window or import a local WAV/MP3/FLAC file offline."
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

    let dump_out = Command::new(&yt_bin)
        .args(["--no-playlist", "--dump-json", "--", &url])
        .output()
        .await
        .map_err(|e| format!("Failed to execute yt-dlp: {e}"))?;

    if !dump_out.status.success() {
        return Err(format!(
            "yt-dlp metadata lookup failed (check internet connection & URL): {}",
            String::from_utf8_lossy(&dump_out.stderr)
        ));
    }

    let meta: YtDlpDump = serde_json::from_slice(&dump_out.stdout)
        .map_err(|e| format!("Invalid yt-dlp JSON metadata: {e}"))?;

    let video_title = meta.title.unwrap_or_else(|| "Untitled YouTube Beat".to_string());
    let channel_name = meta
        .channel
        .or(meta.uploader)
        .unwrap_or_else(|| "Unknown Producer".to_string());
    let canonical_url = meta.webpage_url.unwrap_or_else(|| url.clone());
    let stamp = Utc::now().format("%Y%m%d_%H%M%S").to_string();
    let stem = format!("{}_{}", sanitize_filename(&video_title), stamp);
    let temp_raw: PathBuf = audio_dir.join(format!("{stem}.source.webm"));
    let final_wav: PathBuf = audio_dir.join(format!("{stem}.wav"));
    let peak_rel = format!("peaks/{stem}.peak");
    let peak_abs = bundle_dir.join(&peak_rel);

    let dl_status = Command::new(&yt_bin)
        .args([
            "--no-playlist",
            "-f",
            "bestaudio/best",
            "-o",
            &temp_raw.to_string_lossy(),
            "--",
            &canonical_url,
        ])
        .status()
        .await
        .map_err(|e| format!("yt-dlp download error: {e}"))?;
    if !dl_status.success() {
        return Err("yt-dlp failed to download audio stream.".to_string());
    }

    let ff_status = Command::new(&ff_bin)
        .args([
            "-y",
            "-i",
            &temp_raw.to_string_lossy(),
            "-ar",
            "48000",
            "-ac",
            "2",
            "-c:a",
            "pcm_s24le",
            &final_wav.to_string_lossy(),
        ])
        .status()
        .await
        .map_err(|e| format!("ffmpeg conversion error: {e}"))?;
    let _ = tokio::fs::remove_file(&temp_raw).await;
    if !ff_status.success() {
        return Err("ffmpeg failed to convert stream to 24-bit/48kHz WAV.".to_string());
    }

    let wav_clone = final_wav.clone();
    let (bpm_res, peaks, transients) = tokio::task::spawn_blocking(move || {
        let bpm = analyze_wav_bpm(&wav_clone)?;
        let decoded = decode_audio_file(&wav_clone, 48_000)?;
        let (p, t) = compute_peaks_and_transients(&decoded.left, &decoded.right, 320);
        let pairs: Vec<(f32, f32)> = p.iter().map(|&v| (-v, v)).collect();
        let _ = write_peak_cache(&peak_abs, &pairs);
        Ok::<_, String>((bpm, p, t))
    })
    .await
    .map_err(|e| e.to_string())??;

    let tags_embedded = embed_wav_tags(
        &final_wav,
        &video_title,
        &channel_name,
        &canonical_url,
        bpm_res.detected_bpm,
    )
    .is_ok();

    Ok(SourceBeatMetadata {
        id: format!("beat_{stamp}"),
        youtube_url: canonical_url,
        video_title,
        channel_name,
        detected_bpm: bpm_res.detected_bpm,
        half_time_bpm: bpm_res.half_time_bpm,
        double_time_bpm: bpm_res.double_time_bpm,
        confidence: bpm_res.confidence,
        duration_seconds: meta.duration.unwrap_or(bpm_res.duration_seconds),
        wav_relative_path: format!("audio/{stem}.wav"),
        peak_relative_path: peak_rel,
        sample_rate: 48_000,
        bit_depth: 24,
        imported_at: Utc::now().to_rfc3339(),
        tags_embedded,
        peaks,
        transients,
    })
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
