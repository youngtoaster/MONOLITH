//! YouTube Beat Importer pipeline:
//! 1. Strict YouTube URL validation (no shell interpolation).
//! 2. `yt-dlp --dump-json` metadata lookup.
//! 3. Download best audio stream + `ffmpeg` conversion to 24-bit/48kHz stereo WAV inside `/audio/`.
//! 4. Automatic `rustfft` BPM detection via `audio::bpm::analyze_wav_bpm`.
//! 5. Dual metadata persistence via `lofty` WAV tag embedding (Title, Artist, Comment, TBPM)
//!    and `SourceBeatMetadata` returned for `project.json` (`sourceBeats[]`).

use chrono::Utc;
use lofty::config::WriteOptions;
use lofty::prelude::*;
use lofty::probe::Probe;
use lofty::tag::{ItemKey, Tag, TagType};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tokio::process::Command;

use crate::audio::bpm::analyze_wav_bpm;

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
    pub sample_rate: u32,
    pub bit_depth: u16,
    pub imported_at: String,
    pub tags_embedded: bool,
}

#[derive(Deserialize)]
struct YtDlpDump {
    title: Option<String>,
    uploader: Option<String>,
    channel: Option<String>,
    webpage_url: Option<String>,
    duration: Option<f64>,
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
    cleaned.trim_matches('_').chars().take(64).collect()
}

pub async fn import_beat_from_youtube(
    raw_url: &str,
    bundle_dir: &Path,
) -> Result<SourceBeatMetadata, String> {
    let url = validate_youtube_url(raw_url)?;
    let audio_dir = bundle_dir.join("audio");
    tokio::fs::create_dir_all(&audio_dir)
        .await
        .map_err(|e| format!("Failed to create /audio/ folder: {e}"))?;

    // 1. Metadata fetch via yt-dlp --dump-json (argument array, zero shell expansion)
    let dump_out = Command::new("yt-dlp")
        .args(["--no-playlist", "--dump-json", "--", &url])
        .output()
        .await
        .map_err(|e| format!("Failed to execute yt-dlp (ensure yt-dlp.exe is on PATH): {e}"))?;

    if !dump_out.status.success() {
        return Err(format!(
            "yt-dlp metadata lookup failed: {}",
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

    // 2. Download best audio stream
    let dl_status = Command::new("yt-dlp")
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

    // 3. Convert to lossless 24-bit / 48kHz stereo WAV via ffmpeg
    let ff_status = Command::new("ffmpeg")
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

    // 4. Native Rust rustfft BPM detection
    let wav_clone = final_wav.clone();
    let bpm_res = tokio::task::spawn_blocking(move || analyze_wav_bpm(&wav_clone))
        .await
        .map_err(|e| e.to_string())??;

    // 5. Embed RIFF INFO / ID3v2 tags directly inside WAV via `lofty`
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
        sample_rate: 48_000,
        bit_depth: 24,
        imported_at: Utc::now().to_rfc3339(),
        tags_embedded,
    })
}

/// Writes Title, Artist, Comment (YouTube URL), and TBPM tags directly into the WAV file.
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
