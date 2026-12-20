#[cfg(target_os = "android")]
mod android;
pub mod audio;
pub mod dsp;
pub mod midi;
mod discord_daw_presence;
mod flstudio;
pub mod plugins;
pub mod project;
pub mod updater;
pub mod workspace;
pub mod youtube;
#[cfg(windows)]
mod window_placement;

use audio::bpm::{analyze_pcm_bpm, BpmAnalysisResult};
use audio::decode::{
    decode_audio_file, extract_waveform_detail, import_audio_to_bundle_with_pcm,
    ImportedAudioAsset, WaveformDetail,
};
use audio::engine::{
    AudioDeviceConfig, AudioDeviceInventory, AudioEngineHandle, CompanionTransport, EngineCommand, MixSessionSyncPayload,
    COMPANION_APPLIED, COMPANION_CANCELLED, COMPANION_CLAIMED, COMPANION_RECEIPT,
    COMPANION_REJECTED, COMPANION_SEQUENCE,
};
use audio::export::job::{CancelReply, ExportJobs, ExportProgress};
use audio::export::{run_export, ExportRequest, ExportResult};
use audio::reference::{import_reference_audio, ReferenceAudioResult};
use audio::telemetry::{TelemetrySnapshot, FRAME_BYTE_SIZE};
use crossbeam_channel::{bounded, Receiver};
use dsp::plugins::ProcessingMode;
use midi::events::MidiMonitorPacket;
use midi::io::{MidiEngineManager, MidiPortInfo};
use midi::router::{MidiRouter, MidiRoutingConfig};
use plugins::host::{scan_system_plugins, DiscoveredPlugin};
use project::bundle::{load_open_project, save_existing_mono_bundle, Folder};
use updater::{
    check_github_latest_release, download_and_install_github_update, AppUpdateInfo,
    AppUpdatePreferences, UpdateProgressEvent,
};
use ringbuf::traits::Consumer;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::Mutex;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::State;
use tokio::time::{interval, Duration};
use workspace::{
    clear_recovery_session_json, create_and_open_empty_project, move_workspace_bundle,
    get_workspace_status, initialize_workspace, load_app_settings, load_recovery_session_json,
    open_path_in_explorer,
    record_last_opened_bundle, save_app_settings, save_project_as_bundle,
    save_project_as_template, save_recovery_session_json, WorkspaceBundleSummary, WorkspaceStatus,
};
#[cfg(not(target_os = "android"))]
use workspace::{
    open_external_url_in_browser, pick_audio_file_dialog, pick_audio_files_dialog,
    pick_folder_dialog, pick_mono_bundle_dialog,
};
use youtube::importer::{
    fetch_youtube_video_info, get_importer_tool_status,
    import_beat_from_youtube_with_progress_and_pcm, install_importer_tools_with_progress,
    ImporterToolStatus, SourceBeatMetadata, YouTubeTaskProgress, YouTubeVideoInfo,
};

// A build-time switch only. Process arguments and runtime environment
// cannot turn a stable Windows install into a different storage channel.
pub(crate) fn is_windows_preview_build() -> bool {
    cfg!(windows) && option_env!("MONOLITH_BUILD_WINDOWS_PREVIEW") == Some("1")
}

const PREVIEW_UPDATES_DISABLED: &str =
    "This separate Windows preview does not install stable DAW updates. Use GitHub Releases for preview builds.";

struct AppState {
    // Device changes also rebuild the graph. Serialize these two worker jobs.
    graph_update: tokio::sync::Mutex<()>,
    graph_epoch: std::sync::atomic::AtomicU32,
    exports: ExportJobs,
    project_imports: Mutex<std::collections::HashMap<String, workspace::StagedProjectImport>>,
    engine: std::sync::Arc<AudioEngineHandle>,
    midi: Mutex<MidiEngineManager>,
    midi_monitor_rx: std::sync::Arc<Mutex<Receiver<MidiMonitorPacket>>>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct CreatedProjectResult {
    bundle_dir: String,
    project_json: String,
    manifest_revision: String,
}

impl CreatedProjectResult {
    fn committed((bundle_dir, project_json, manifest_revision): (String, String, String)) -> Result<Self, String> {
        // Check the receipt issued by the writer. Never stamp an older
        // document with the identity of a new occupant at its public path.
        Folder::source(Some(std::path::Path::new(&bundle_dir)), Some(&manifest_revision))?;
        Ok(Self { bundle_dir, project_json, manifest_revision })
    }

    fn load(path: &str) -> Result<Self, String> {
        let (bundle_dir, project_json, manifest_revision) = load_open_project(std::path::Path::new(path))?;
        Ok(Self { bundle_dir, project_json, manifest_revision })
    }
}

#[derive(Serialize)]
struct SavedProjectResult {
    project_file: String,
    manifest_revision: String,
}


#[tauri::command]
async fn start_telemetry_stream(
    state: State<'_, AppState>,
    on_frame: Channel<InvokeResponseBody>,
) -> Result<(), String> {
    let engine = state.engine.clone();
    tokio::spawn(async move {
        let running = engine.running.clone();
        let mut ticker = interval(Duration::from_micros(16_667));
        let mut scratch = vec![0_u8; FRAME_BYTE_SIZE];
        let mut last = TelemetrySnapshot::default();

        while running.load(Ordering::Relaxed) {
            ticker.tick().await;
            if let Ok(mut rx) = engine.telemetry_rx.lock() {
                if let Some(first) = rx.try_pop() {
                    last = first;
                    while let Some(mut next) = rx.try_pop() {
                        next.include_earlier_peak(&last);
                        last = next;
                    }
                }
            }
            last.write_into(&mut scratch);
            if on_frame.send(InvokeResponseBody::Raw(scratch.clone())).is_err() {
                break;
            }
        }
    });
    Ok(())
}

#[tauri::command]
fn transport_command(state: State<'_, AppState>, action: String, value: Option<f64>) {
    match action.as_str() {
        "play" => state.engine.send(EngineCommand::Play),
        "stop" => state.engine.send(EngineCommand::Stop),
        "rewind" => state.engine.send(EngineCommand::Rewind),
        "seek" => state.engine.send(EngineCommand::SeekBeats(value.unwrap_or(0.0))),
        "bpm" => state.engine.send(EngineCommand::SetBpm(value.unwrap_or(120.0))),
        "metronome" => state.engine.send(EngineCommand::SetMetronome(value.unwrap_or(0.0) > 0.5)),
        "low_latency" => state.engine.send(EngineCommand::SetLowLatency(value.unwrap_or(0.0) > 0.5)),
        "mono_check" => state.engine.send(EngineCommand::SetMonoCheck(value.unwrap_or(0.0) > 0.5)),
        _ => {}
    }
}

#[tauri::command]
fn set_loop_region(state: State<'_, AppState>, enabled: bool, start_beat: f64, end_beat: f64) {
    state.engine.send(EngineCommand::SetLoop {
        enabled,
        start_beat,
        end_beat,
    });
}

#[tauri::command]
async fn set_reference_ab(
    state: State<'_, AppState>,
    bundle_dir: Option<String>,
    wav_path: String,
    active_b: bool,
    match_gain_db: f32,
    auto_match: Option<bool>,
) -> Result<(), String> {
    // An output-device change also rebuilds the session from its last snapshot.
    let _guard = state.graph_update.lock().await;
    state.engine.set_reference_mode(
        bundle_dir.as_deref(), &wav_path, active_b, match_gain_db, auto_match.unwrap_or(match_gain_db != 0.0),
    )
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn set_track_channel(
    state: State<'_, AppState>,
    index: usize,
    trim_db: f32,
    fader_db: f32,
    pan: f32,
    mute: bool,
    solo: bool,
    phase_invert: bool,
) {
    state.engine.send(EngineCommand::SetTrackGain {
        index,
        trim_db,
        fader_db,
        pan,
        mute,
        solo,
        phase_invert,
    });
}

#[tauri::command]
fn set_plugin_mode(state: State<'_, AppState>, track_index: usize, slot: usize, mode: ProcessingMode) {
    state.engine.send(EngineCommand::SetTrackPluginMode {
        track_index,
        slot,
        mode,
    });
}

#[tauri::command]
fn set_plugin_param(
    state: State<'_, AppState>,
    track_index: usize,
    slot: usize,
    param_index: usize,
    value: f32,
) {
    state.engine.send(EngineCommand::SetTrackPluginParam {
        track_index,
        slot,
        param_index,
        value,
    });
}

#[tauri::command]
async fn sync_daw_session(state: State<'_, AppState>, payload: MixSessionSyncPayload) -> Result<u32, String> {
    let _guard = state.graph_update.lock().await;
    let epoch = state.graph_epoch.fetch_add(1, Ordering::AcqRel).wrapping_add(1);
    let engine = state.engine.clone();
    tokio::task::spawn_blocking(move || engine.sync_session(payload))
        .await.map_err(|e| e.to_string())??;
    Ok(epoch)
}

#[tauri::command]
async fn companion_transport_command(
    state: State<'_, AppState>, operation: String, beat: Option<f64>, expected_playing: bool, graph_epoch: u32,
) -> Result<bool, String> {
    use std::time::{Duration, Instant};
    if !cfg!(windows) || graph_epoch == 0 { return Ok(false); }
    let operation = match (operation.as_str(), beat) {
        ("play", None) => CompanionTransport::Play,
        ("pause", None) => CompanionTransport::Pause,
        ("stop", None) => CompanionTransport::Stop,
        ("seek", Some(beat)) if !expected_playing && beat.is_finite() && (0.0..=1_000_000.0).contains(&beat) =>
            CompanionTransport::Seek(beat),
        _ => return Ok(false),
    };
    let Ok(_guard) = state.graph_update.try_lock() else { return Ok(false); };
    if state.graph_epoch.load(Ordering::Acquire) != graph_epoch { return Ok(false); }
    let ticket = COMPANION_SEQUENCE.fetch_add(8, Ordering::Relaxed);
    if ticket == 0 { return Ok(false); }
    let expires_at = Instant::now() + Duration::from_millis(220);
    COMPANION_RECEIPT.store(ticket, Ordering::Release);
    if state.engine.cmd_tx.try_send(EngineCommand::CompanionTransport {
        operation, expected_playing, ticket, expires_at,
    }).is_err() {
        COMPANION_RECEIPT.store(ticket | COMPANION_CANCELLED, Ordering::Release);
        return Ok(false);
    }
    loop {
        let receipt = COMPANION_RECEIPT.load(Ordering::Acquire);
        if receipt == (ticket | COMPANION_APPLIED) { return Ok(true); }
        if receipt != ticket && receipt != (ticket | COMPANION_CLAIMED) {
            debug_assert_eq!(receipt, ticket | COMPANION_REJECTED);
            return Ok(false);
        }
        if Instant::now() >= expires_at {
            if COMPANION_RECEIPT.compare_exchange(
                ticket, ticket | COMPANION_CANCELLED, Ordering::AcqRel, Ordering::Acquire,
            ).is_ok() { return Ok(false); }
            // The short, nonblocking callback already claimed this ticket.
            // Wait for its result; don't report rejection of an applied action.
        }
        // A suspended host must not hold the graph lock indefinitely. A
        // pending (not claimed) ticket was already canceled above.
        if Instant::now() > expires_at + Duration::from_millis(200) { return Ok(false); }
        tokio::time::sleep(Duration::from_millis(4)).await;
    }
}

#[tauri::command]
async fn confirm_session_audio(state: State<'_, AppState>) -> Result<(), String> {
    use std::sync::{Arc, atomic::{AtomicU32, Ordering}};
    let status = Arc::new(AtomicU32::new(0));
    state.engine.cmd_tx.try_send(EngineCommand::ConfirmSession(status.clone()))
        .map_err(|_| "Audio engine is busy. Try again.".to_string())?;
    for _ in 0..500 {
        match status.load(Ordering::Acquire) {
            1 => return Ok(()),
            2 => return Err("Select an active output device in Audio Settings.".into()),
            _ => tokio::time::sleep(Duration::from_millis(20)).await,
        }
    }
    Err("Audio output did not respond. Check your device and try again.".into())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
fn start_recording_take(
    state: State<'_, AppState>,
    bundle_dir: String,
    count_in: bool,
    time_sig_num: u32,
) -> Result<String, String> {
    state
        .engine
        .start_recording_take(&PathBuf::from(bundle_dir), count_in, time_sig_num)
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
async fn stop_recording_take(
    state: State<'_, AppState>,
    bundle_dir: String,
    expected_wav: String,
) -> Result<Option<audio::engine::StopRecordingResult>, String> {
    let engine = state.engine.clone();
    tokio::task::spawn_blocking(move || engine.stop_recording_take(&PathBuf::from(bundle_dir), &expected_wav))
        .await.map_err(|error| error.to_string())?
}

#[cfg(target_os = "android")]
#[tauri::command]
async fn start_recording_take(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    bundle_dir: String,
    count_in: bool,
    time_sig_num: u32,
) -> Result<String, String> {
    state.engine.check_audio_config_idle()?;
    android::request_microphone(&app).await?;
    let _guard = state.graph_update.try_lock()
        .map_err(|_| "The audio engine is still updating. Press Record again.")?;
    let engine = state.engine.clone();
    tokio::task::spawn_blocking(move || {
        android::set_capture_requested(true);
        let cfg = engine.config.lock().map_err(|e| e.to_string())?.clone();
        let result = engine.apply_audio_config(cfg.clone(), |_| ())
            .and_then(|_| engine.start_recording_take(&PathBuf::from(bundle_dir), count_in, time_sig_num));
        if result.is_err() {
            android::set_capture_requested(false);
            let _ = engine.apply_audio_config(cfg, |_| ());
        }
        result
    }).await.map_err(|e| e.to_string())?
}

#[cfg(target_os = "android")]
#[tauri::command]
async fn stop_recording_take(
    state: State<'_, AppState>, bundle_dir: String, expected_wav: String,
) -> Result<Option<audio::engine::StopRecordingResult>, String> {
    let engine = state.engine.clone();
    let _guard = state.graph_update.lock().await;
    tokio::task::spawn_blocking(move || {
        let result = engine.stop_recording_take(&PathBuf::from(bundle_dir), &expected_wav);
        if result.is_ok() {
            android::set_capture_requested(false);
            let config = engine.config.lock().ok().map(|cfg| cfg.clone());
            if let Some(cfg) = config { let _ = engine.apply_audio_config(cfg, |_| ()); }
        }
        result
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn get_audio_devices() -> Vec<String> {
    AudioEngineHandle::list_devices()
}

#[tauri::command]
fn get_audio_inventory(state: State<'_, AppState>) -> AudioDeviceInventory {
    state.engine.get_device_inventory()
}

#[tauri::command]
async fn update_audio_config(
    state: State<'_, AppState>,
    config: AudioDeviceConfig,
) -> Result<AudioDeviceInventory, String> {
    // Rejected changes are not queued behind graph work and must not be
    // written as the choice to use on the next launch.
    state.engine.check_audio_config_idle()?;
    let _guard = state.graph_update.try_lock()
        .map_err(|_| "The audio engine is still updating. Try changing Audio Settings again.".to_string())?;
    state.graph_epoch.fetch_add(1, Ordering::AcqRel);
    let engine = state.engine.clone();
    tokio::task::spawn_blocking(move || {
        engine.apply_audio_config(config, |applied| {
            let mut settings = load_app_settings();
            settings.audio_config = applied.clone();
            let _ = save_app_settings(&settings);
        })
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn get_midi_inputs(state: State<'_, AppState>) -> Result<Vec<MidiPortInfo>, String> {
    let mgr = state.midi.lock().map_err(|e| e.to_string())?;
    Ok(mgr.list_inputs())
}

#[tauri::command]
fn connect_midi_input(state: State<'_, AppState>, port_index: usize) -> Result<MidiPortInfo, String> {
    let mut mgr = state.midi.lock().map_err(|e| e.to_string())?;
    mgr.connect_port(port_index)
}

#[tauri::command]
fn disconnect_midi_input(state: State<'_, AppState>, port_index: usize) -> Result<(), String> {
    let mut mgr = state.midi.lock().map_err(|e| e.to_string())?;
    mgr.disconnect_port(port_index)
}

#[tauri::command]
fn set_midi_routing(state: State<'_, AppState>, config: MidiRoutingConfig) -> Result<MidiRoutingConfig, String> {
    let mgr = state.midi.lock().map_err(|e| e.to_string())?;
    mgr.update_routing(config);
    Ok(mgr.router().snapshot_config())
}

#[tauri::command]
fn send_virtual_midi(state: State<'_, AppState>, bytes: Vec<u8>) -> Result<(), String> {
    let mgr = state.midi.lock().map_err(|e| e.to_string())?;
    mgr.inject_virtual_bytes(&bytes)
}

#[tauri::command]
fn midi_panic(state: State<'_, AppState>) -> Result<(), String> {
    let mgr = state.midi.lock().map_err(|e| e.to_string())?;
    mgr.panic();
    Ok(())
}

#[tauri::command]
async fn start_midi_monitor_stream(
    state: State<'_, AppState>,
    on_event: Channel<MidiMonitorPacket>,
) -> Result<(), String> {
    let running = state.engine.running.clone();
    let rx_arc = state.midi_monitor_rx.clone();
    tokio::spawn(async move {
        let mut ticker = interval(Duration::from_millis(8));
        while running.load(Ordering::Relaxed) {
            ticker.tick().await;
            let mut batch = Vec::new();
            if let Ok(rx) = rx_arc.lock() {
                while let Ok(pkt) = rx.try_recv() {
                    batch.push(pkt);
                    if batch.len() >= 64 {
                        break;
                    }
                }
            }
            for pkt in batch {
                if on_event.send(pkt).is_err() {
                    return;
                }
            }
        }
    });
    Ok(())
}

fn resolve_region_audio_and_range(
    engine: &AudioEngineHandle,
    wav_path: &str,
    bundle_dir: Option<&str>,
    offset_beats: Option<f64>,
    duration_beats: Option<f64>,
    session_bpm: Option<f64>,
    min_slice_samples: Option<usize>,
) -> Result<(std::sync::Arc<audio::decode::DecodedAudio>, usize, usize), String> {
    let sr = engine.current_sample_rate();
    let fallback_bdir = engine.get_last_bundle_dir();
    let explicit_bdir = bundle_dir
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or(fallback_bdir);

    let decoded = if let Some(cached) =
        engine.get_or_decode_audio(wav_path, explicit_bdir.as_deref(), sr)
    {
        cached
    } else {
        let trimmed = wav_path.trim();
        let candidate = PathBuf::from(trimmed);
        let abs = if candidate.is_absolute() {
            candidate
        } else if let Some(bdir) = explicit_bdir {
            bdir.join(trimmed.trim_start_matches(['/', '\\']))
        } else {
            candidate
        };
        std::sync::Arc::new(decode_audio_file(&abs, 48_000)?)
    };

    let total_frames = decoded.left.len().min(decoded.right.len());
    let (start_idx, end_idx) = match (offset_beats, duration_beats, session_bpm) {
        (Some(off_b), Some(dur_b), Some(bpm)) if bpm > 20.0 && dur_b > 0.01 => {
            let s = ((off_b.max(0.0) * 60.0 / bpm) * decoded.sample_rate as f64).round() as usize;
            let len = ((dur_b * 60.0 / bpm) * decoded.sample_rate as f64).round() as usize;
            let s_clamped = s.min(total_frames);
            let e_clamped = (s_clamped + len).min(total_frames);
            let min_required = min_slice_samples.unwrap_or(16);
            if e_clamped.saturating_sub(s_clamped) >= min_required {
                (s_clamped, e_clamped)
            } else {
                (0, total_frames)
            }
        }
        _ => (0, total_frames),
    };

    Ok((decoded, start_idx, end_idx))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn find_region_bpm(
    state: State<'_, AppState>,
    wav_path: String,
    bundle_dir: Option<String>,
    offset_beats: Option<f64>,
    duration_beats: Option<f64>,
    session_bpm: Option<f64>,
) -> Result<BpmAnalysisResult, String> {
    let engine = state.engine.clone();
    tokio::task::spawn_blocking(move || {
        let sr = engine.current_sample_rate() as usize;
        let (decoded, start_idx, end_idx) = resolve_region_audio_and_range(
            &engine,
            &wav_path,
            bundle_dir.as_deref(),
            offset_beats,
            duration_beats,
            session_bpm,
            Some(sr.saturating_mul(2)),
        )?;

        let mono: Vec<f32> = decoded.left[start_idx..end_idx]
            .iter()
            .zip(decoded.right[start_idx..end_idx].iter())
            .map(|(&l, &r)| (l + r) * 0.5)
            .collect();
        Ok(analyze_pcm_bpm(&mono, decoded.sample_rate as f64))
    })
    .await
    .map_err(|e| format!("BPM analysis join failed: {e}"))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn get_region_waveform(
    state: State<'_, AppState>,
    wav_path: String,
    bundle_dir: Option<String>,
    offset_beats: Option<f64>,
    duration_beats: Option<f64>,
    session_bpm: Option<f64>,
    buckets: Option<usize>,
) -> Result<WaveformDetail, String> {
    let engine = state.engine.clone();
    tokio::task::spawn_blocking(move || {
        let (decoded, start_idx, end_idx) = resolve_region_audio_and_range(
            &engine,
            &wav_path,
            bundle_dir.as_deref(),
            offset_beats,
            duration_beats,
            session_bpm,
            Some(16),
        )?;
        Ok(extract_waveform_detail(
            &decoded.left,
            &decoded.right,
            start_idx,
            end_idx,
            decoded.sample_rate,
            buckets.unwrap_or(1400),
        ))
    })
    .await
    .map_err(|e| format!("Waveform extraction join failed: {e}"))?
}

#[tauri::command]
async fn import_local_audio(
    state: State<'_, AppState>,
    source_path: String,
    bundle_dir: String,
) -> Result<ImportedAudioAsset, String> {
    let sr = state.engine.current_sample_rate();
    let engine = state.engine.clone();
    tokio::task::spawn_blocking(move || {
        let bundle_path = PathBuf::from(&bundle_dir);
        let (asset, decoded) = import_audio_to_bundle_with_pcm(
            &PathBuf::from(&source_path),
            &bundle_path,
            sr,
        )?;
        engine.cache_decoded_audio(&bundle_path, &asset.wav_relative_path, decoded);
        Ok(asset)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn analyze_reference_audio(
    state: State<'_, AppState>,
    source_path: String,
    bundle_dir: String,
) -> Result<ReferenceAudioResult, String> {
    let sr = state.engine.current_sample_rate();
    tokio::task::spawn_blocking(move || {
        import_reference_audio(std::path::Path::new(&source_path), std::path::Path::new(&bundle_dir), sr)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn get_yt_tool_status() -> ImporterToolStatus {
    get_importer_tool_status()
}

#[tauri::command]
async fn install_yt_tools(
    on_progress: Channel<YouTubeTaskProgress>,
) -> Result<ImporterToolStatus, String> {
    install_importer_tools_with_progress(Some(&on_progress)).await
}

#[tauri::command]
async fn fetch_youtube_info(url: String) -> Result<YouTubeVideoInfo, String> {
    fetch_youtube_video_info(&url).await
}

#[tauri::command]
async fn import_youtube_beat(
    state: State<'_, AppState>,
    url: String,
    bundle_dir: String,
    on_progress: Channel<YouTubeTaskProgress>,
) -> Result<SourceBeatMetadata, String> {
    let bdir = PathBuf::from(&bundle_dir);
    let (asset, decoded) =
        import_beat_from_youtube_with_progress_and_pcm(&url, &bdir, Some(&on_progress)).await?;
    state
        .engine
        .cache_decoded_audio(&bdir, &asset.wav_relative_path, decoded);
    Ok(asset)
}

fn is_logic_path(path: &std::path::Path) -> bool {
    path.extension().and_then(|s| s.to_str()).is_some_and(|s| s.eq_ignore_ascii_case("logicx"))
}

fn logic_candidates(path: &std::path::Path) -> Result<Vec<PathBuf>, String> {
    if !path.exists() { return Err(format!("Project path does not exist: {}", path.display())); }
    // Finder stores resource-fork metadata as ._Song.logicx, sometimes in a
    // parallel __MACOSX tree when the session has travelled in a ZIP.
    if let Some(name) = path.file_name().and_then(|s| s.to_str()).and_then(|s| s.strip_prefix("._")) {
        let mut companion = path.with_file_name(name);
        if let Some(meta) = path.ancestors().find(|p| p.file_name().is_some_and(|n| n == "__MACOSX")) {
            if let (Some(parent), Ok(relative)) = (meta.parent(), companion.strip_prefix(meta)) {
                companion = parent.join(relative);
            }
        }
        if companion.exists() && is_logic_path(&companion) { return logic_candidates(&companion); }
        return Err(format!("{} contains Mac metadata. Copy or extract the matching {} project and its media, then try again.", path.display(), name));
    }
    if let Some(root) = path.ancestors().find(|p| p.is_dir() && (is_logic_path(p) || p.join("Alternatives").is_dir())) {
        return Ok(vec![root.to_owned()]);
    }
    if path.is_file() && is_logic_path(path) { return Ok(vec![path.to_owned()]); }
    if path.is_dir() {
        let mut projects: Vec<_> = std::fs::read_dir(path).map_err(|e| e.to_string())?
            .filter_map(Result::ok).map(|entry| entry.path())
            .filter(|p| is_logic_path(p) && !p.file_name().unwrap_or_default().to_string_lossy().starts_with("._"))
            .collect();
        projects.sort();
        if !projects.is_empty() { return Ok(projects); }
    }
    Err("Choose a Logic package or a folder containing .logicx projects. If the folder is named __MACOSX, open the project beside it.".into())
}

#[tauri::command]
fn list_logic_projects(path: String) -> Result<Vec<PathBuf>, String> {
    logic_candidates(std::path::Path::new(&path))
}

#[cfg(test)]
#[test]
fn logic_picker_handles_multiple_projects_and_finder_sidecars() {
    let dir = std::env::temp_dir().join(format!("mono-logic-picker-{}", std::process::id()));
    let pkg = dir.join("My Song.LOGICX");
    let alt = pkg.join("Alternatives").join("000");
    std::fs::create_dir_all(&alt).unwrap();
    let data = alt.join("ProjectData");
    std::fs::write(&data, []).unwrap();
    let sidecar = dir.join("._My Song.LOGICX");
    std::fs::write(&sidecar, []).unwrap();
    for path in [&dir, &pkg, &data, &sidecar] {
        assert_eq!(logic_candidates(path).unwrap(), vec![pkg.clone()]);
    }
    let mac = dir.join("__MACOSX");
    std::fs::create_dir(&mac).unwrap();
    let archived = mac.join("._My Song.LOGICX");
    std::fs::write(&archived, []).unwrap();
    assert_eq!(logic_candidates(&archived).unwrap(), vec![pkg.clone()]);
    let file = dir.join("Other.logicx");
    std::fs::write(&file, []).unwrap();
    assert_eq!(logic_candidates(&dir).unwrap(), vec![pkg, file]);
    std::fs::remove_dir_all(dir).unwrap();
}

#[tauri::command]
fn launch_project_path() -> Option<String> {
    std::env::args_os().nth(1).map(PathBuf::from).filter(|p| p.exists()).map(|p| p.to_string_lossy().into_owned())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
async fn dialog_project_file(logic_only: bool, fl_only: Option<bool>) -> Option<String> {
    let dialog = rfd::AsyncFileDialog::new();
    let dialog = if logic_only { dialog.set_title("Open Logic project file").add_filter("Logic Pro project", &["logicx"]) }
        else if fl_only == Some(true) { dialog.set_title("Import FL Studio project").add_filter("FL Studio project", &["flp"]) }
        else { dialog.set_title("Open project file").add_filter("Studio projects", &["monolith", "logicx", "flp"]) };
    dialog.add_filter("All files", &["*"]).pick_file().await.map(|p| p.path().to_string_lossy().into_owned())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
async fn show_project_import_message(message: String) {
    rfd::AsyncMessageDialog::new().set_title("Project import").set_description(message).show().await;
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
async fn show_logic_import_error(message: String) {
    rfd::AsyncMessageDialog::new().set_title("Unable to import Logic project")
        .set_description(message).show().await;
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
async fn confirm_project_action(title: String, message: String) -> bool {
    rfd::AsyncMessageDialog::new().set_title(title).set_description(&message)
        .set_buttons(rfd::MessageButtons::OkCancel).show().await == rfd::MessageDialogResult::Ok
}

#[cfg(target_os = "android")]
#[tauri::command]
async fn dialog_project_file(app: tauri::AppHandle, logic_only: bool, fl_only: Option<bool>) -> Result<Option<String>, String> {
    if logic_only {
        return Err("Logic projects are not yet supported on Android. Open on Windows and export audio stems.".into());
    }
    let kind = if fl_only.unwrap_or(false) { "fl" } else { "project" };
    Ok(android::pick_documents(&app, "Choose project", kind, false).await?.into_iter().next())
}

#[cfg(target_os = "android")]
#[tauri::command]
async fn show_project_import_message(app: tauri::AppHandle, message: String) -> Result<(), String> {
    android::message(&app, "Project import", &message, false).await.map(|_| ())
}

#[cfg(target_os = "android")]
#[tauri::command]
async fn show_logic_import_error(app: tauri::AppHandle, message: String) -> Result<(), String> {
    android::message(&app, "Unable to import Logic project", &message, false).await.map(|_| ())
}

#[cfg(target_os = "android")]
#[tauri::command]
async fn confirm_project_action(app: tauri::AppHandle, title: String, message: String) -> Result<bool, String> {
    android::message(&app, &title, &message, true).await
}

#[cfg(target_os = "android")]
#[tauri::command]
async fn save_logic_waves_preset(xml: String) -> Result<bool, String> {
    let _ = xml;
    Err("Waves presets can only be exported on desktop.".into())
}

#[cfg(target_os = "android")]
#[tauri::command]
async fn read_logic_project(path: String) -> Result<serde_json::Value, String> {
    let _ = path;
    Err("Logic projects are not yet supported on Android. Open on Windows and export audio stems.".into())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
async fn read_logic_project(path: String) -> Result<serde_json::Value, String> {
    let roots = logic_candidates(std::path::Path::new(&path))?;
    let [root] = roots.as_slice() else { return Err("Choose one Logic project to import.".into()); };
    let helper = std::env::current_exe().map_err(|e| e.to_string())?.with_file_name("monolith-logic-reader.exe");
    let output = tokio::process::Command::new(helper).arg(root).output().await.map_err(|e| e.to_string())?;
    if !output.status.success() { return Err(String::from_utf8_lossy(&output.stderr).trim().to_string()); }
    serde_json::from_slice(&output.stdout).map_err(|e| e.to_string())
}

#[derive(Clone, Serialize)]
struct LogicImportProgress {
    completed: usize,
    total: usize,
    source: String,
}

#[derive(Serialize)]
struct ProjectImportStageResult {
    token: String,
    project_json: String,
    assets: std::collections::HashMap<String, ImportedAudioAsset>,
}

#[tauri::command]
async fn stage_logic_import(
    state: State<'_, AppState>,
    project_name: String,
    sources: Vec<String>,
    on_progress: Channel<LogicImportProgress>,
) -> Result<ProjectImportStageResult, String> {
    let rate = state.engine.current_sample_rate();
    let (stage, project_json, assets) = tokio::task::spawn_blocking(move || {
        workspace::stage_project_import(workspace::ProjectImportFormat::Logic, None, &project_name, &sources, rate, |completed, total, source| {
            on_progress.send(LogicImportProgress { completed, total, source: source.to_owned() })
                .map_err(|_| "The Logic import window is no longer open.".to_string())
        })
    }).await.map_err(|error| error.to_string())??;
    remember_project_import(&state, stage, project_json, assets)
}

#[tauri::command]
async fn stage_fl_import(
    state: State<'_, AppState>,
    project_name: String,
    projects_root: String,
    sources: Vec<String>,
) -> Result<ProjectImportStageResult, String> {
    let rate = state.engine.current_sample_rate();
    let (stage, project_json, assets) = tokio::task::spawn_blocking(move || {
        workspace::stage_project_import(workspace::ProjectImportFormat::FlStudio, Some(&projects_root),
            &project_name, &sources, rate, |_, _, _| Ok(()))
    }).await.map_err(|error| error.to_string())??;
    remember_project_import(&state, stage, project_json, assets)
}

fn remember_project_import(
    state: &AppState,
    stage: workspace::StagedProjectImport,
    project_json: String,
    assets: std::collections::HashMap<String, ImportedAudioAsset>,
) -> Result<ProjectImportStageResult, String> {
    let token = stage.token();
    state.project_imports.lock().map_err(|_| "Unable to track the project import.")?
        .insert(token.clone(), stage);
    Ok(ProjectImportStageResult { token, project_json, assets })
}

#[tauri::command]
async fn publish_logic_import(
    state: State<'_, AppState>, token: String, project_json: String,
) -> Result<workspace::PublishedProjectImport, String> {
    publish_project_import(state, token, project_json).await
}

#[tauri::command]
async fn publish_project_import(
    state: State<'_, AppState>, token: String, project_json: String,
) -> Result<workspace::PublishedProjectImport, String> {
    let stage = state.project_imports.lock().map_err(|_| "Unable to track the project import.")?
        .remove(&token).ok_or("This project import is no longer pending.")?;
    tokio::task::spawn_blocking(move || stage.publish(&project_json))
        .await.map_err(|error| error.to_string())?
}

#[tauri::command]
async fn verify_published_project_import(
    bundle_dir: String, manifest_revision: String, media_revision: String,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || workspace::verify_published_project_import(
        std::path::Path::new(&bundle_dir), &manifest_revision, &media_revision,
    )).await.map_err(|error| error.to_string())?
}

#[tauri::command]
async fn discard_logic_import(state: State<'_, AppState>, token: String) -> Result<(), String> {
    discard_project_import(state, token).await
}

#[tauri::command]
async fn discard_project_import(state: State<'_, AppState>, token: String) -> Result<(), String> {
    let stage = state.project_imports.lock().map_err(|_| "Unable to track the project import.")?.remove(&token);
    tokio::task::spawn_blocking(move || drop(stage)).await.map_err(|error| error.to_string())
}

#[tauri::command]
async fn scan_plugins(extra_paths: Vec<String>, rescan: Option<bool>) -> Result<(Vec<DiscoveredPlugin>, Vec<String>), String> {
    let mut settings = load_app_settings();
    let previous_count = settings.custom_plugin_paths.len();
    if !extra_paths.is_empty() {
        for p in &extra_paths {
            let clean = p.trim().to_string();
            if !clean.is_empty() && !settings.custom_plugin_paths.contains(&clean) {
                settings.custom_plugin_paths.push(clean);
            }
        }
        if settings.custom_plugin_paths.len() != previous_count {
            save_app_settings(&settings)?;
        }
    }
    tauri::async_runtime::spawn_blocking(move || scan_system_plugins(&settings.custom_plugin_paths, rescan.unwrap_or(false)))
        .await.map_err(|e| e.to_string())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
async fn save_logic_waves_preset(xml: String) -> Result<bool, String> {
    let file = rfd::AsyncFileDialog::new().set_title("Export Waves preset")
        .add_filter("Waves preset", &["xps"]).set_file_name("Logic preset.xps").save_file().await;
    let Some(file) = file else { return Ok(false); };
    tokio::fs::write(file.path(), xml.as_bytes()).await.map_err(|e| e.to_string())?;
    Ok(true)
}

#[tauri::command]
async fn convert_logic_preset(
    spec: plugins::instance::ExternalPluginSpec,
    preset: String,
    native_state: Option<bool>,
) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || {
        if native_state.unwrap_or(false) {
            plugins::instance::verify_imported_native_state(spec, preset)
        } else {
            plugins::instance::convert_waves_preset(spec, preset)
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn capture_logic_plugin(
    slot_id: String,
    spec: plugins::instance::ExternalPluginSpec,
) -> Result<Option<plugins::instance::ExternalPluginSpec>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        plugins::instance::capture_logic_plugin(&slot_id, spec)
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
async fn snapshot_external_plugin(
    slot_id: String,
    spec: plugins::instance::ExternalPluginSpec,
) -> Result<Option<plugins::instance::ExternalPluginSpec>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        plugins::instance::checked_live_snapshot(&slot_id, spec, false)
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
async fn open_external_plugin_editor(
    window: tauri::Window,
    state: State<'_, AppState>,
    slot_id: String,
    name: String,
    spec: Option<plugins::instance::ExternalPluginSpec>,
) -> Result<(), String> {
    #[cfg(windows)]
    let owner = window.hwnd().map_err(|err| err.to_string())?.0 as usize;
    #[cfg(not(windows))]
    let owner = 0;
    let rate = state.engine.current_sample_rate() as f64;
    tauri::async_runtime::spawn_blocking(move ||
        plugins::instance::open_external_plugin_editor(&slot_id, &name, spec, rate, owner)
    ).await.map_err(|err| err.to_string())?
}

#[tauri::command]
fn close_external_plugin_editor_cmd(slot_id: String) {
    plugins::instance::close_external_plugin_editor(&slot_id);
}

#[derive(Serialize)]
struct VerifiedPluginParameter {
    id: u32,
    value_normalized: f64,
    read_only: bool,
}

#[derive(Serialize)]
#[serde(untagged)]
enum PluginParameterRead {
    Missing { missing_plugin: bool },
    Display(Vec<plugins::instance::ExternalParamInfo>),
    Verified {
        parameters: Vec<VerifiedPluginParameter>,
        editor_closed: bool,
    },
}

#[tauri::command]
async fn get_external_plugin_params(
    state: State<'_, AppState>,
    slot_id: String,
    spec: Option<plugins::instance::ExternalPluginSpec>,
    finish_editing: Option<bool>,
    probe_path: Option<String>,
) -> Result<PluginParameterRead, String> {
    // A stalled third-party editor may take the entire worker timeout.
    // Leave the window responsive while a one-shot parameter check waits.
    let rate = state.engine.current_sample_rate() as f64;
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(finish) = finish_editing {
            let path = if finish { None } else { probe_path.as_deref() };
            let Some(live) = plugins::instance::checked_editor_slot(&slot_id, path)? else {
                return Ok(PluginParameterRead::Missing { missing_plugin: true });
            };
            return Ok(PluginParameterRead::Verified {
                parameters: live.checked_parameters(finish)?.into_iter()
                    .map(|(id, value_normalized)| VerifiedPluginParameter {
                        id, value_normalized, read_only: false,
                    }).collect(),
                editor_closed: finish,
            });
        }
        plugins::instance::list_slot_parameters(&slot_id, spec, rate)
            .map(PluginParameterRead::Display)
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
fn set_external_plugin_param(
    slot_id: String,
    param_id: u32,
    value_normalized: f64,
) -> Result<(), String> {
    plugins::instance::set_slot_parameter(&slot_id, param_id, value_normalized)
}

#[tauri::command]
fn get_external_plugin_state(slot_id: String) -> Result<String, String> {
    plugins::instance::get_slot_state_b64(&slot_id)
}

#[tauri::command]
fn set_external_plugin_state(
    slot_id: String,
    state_chunk_b64: String,
) -> Result<bool, String> {
    plugins::instance::set_slot_state_b64(&slot_id, &state_chunk_b64)
}

#[tauri::command]
fn save_project_bundle(
    bundle_dir: String,
    project_json: String,
    expected_revision: Option<String>,
) -> Result<SavedProjectResult, String> {
    let (project_file, manifest_revision) = save_existing_mono_bundle(
        std::path::Path::new(&bundle_dir), &project_json, expected_revision.as_deref(),
    )?;
    record_last_opened_bundle(&bundle_dir);
    Ok(SavedProjectResult { project_file, manifest_revision })
}

#[tauri::command]
async fn load_project_bundle(bundle_dir: String, defer_activation: Option<bool>) -> Result<CreatedProjectResult, String> {
    let deferred = defer_activation.unwrap_or(false);
    let loaded = tokio::task::spawn_blocking(move || {
        if deferred {
            let selected = workspace::load_selected_project(std::path::Path::new(&bundle_dir))?;
            CreatedProjectResult::committed(selected)
        } else {
            CreatedProjectResult::load(&bundle_dir)
        }
    }).await.map_err(|e| e.to_string())??;
    if !deferred {
        record_last_opened_bundle(&loaded.bundle_dir);
    }
    Ok(loaded)
}

#[tauri::command]
fn workspace_record_opened_bundle(bundle_dir: String, expected_revision: String) -> Result<(), String> {
    Folder::source(Some(std::path::Path::new(&bundle_dir)), Some(&expected_revision))?;
    record_last_opened_bundle(&bundle_dir);
    Ok(())
}

#[tauri::command]
async fn workspace_import_manifest_copy(
    source_bundle_dir: String,
    project_json: String,
    expected_revision: Option<String>,
) -> Result<CreatedProjectResult, String> {
    tokio::task::spawn_blocking(move || {
        let copied = workspace::import_manifest_copy(
            std::path::Path::new(&source_bundle_dir), &project_json, expected_revision.as_deref(),
        )?;
        CreatedProjectResult::committed(copied)
    }).await.map_err(|e| e.to_string())?
}

fn edit_recovery_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    // Do not put session audio in the roaming profile or the project's own folder.
    app.path().app_local_data_dir()
        .map(|path| path.join("edit-recovery-v1"))
        .map_err(|e| format!("Cannot locate the local recovery folder: {e}"))
}

#[tauri::command]
async fn save_edit_recovery(
    app: tauri::AppHandle,
    session_id: String,
    bundle_dir: Option<String>,
    project_json: String,
    expected_revision: Option<String>,
) -> Result<project::edit_recovery::Summary, String> {
    let root = edit_recovery_dir(&app)?;
    tokio::task::spawn_blocking(move || {
        let source = bundle_dir.map(PathBuf::from);
        project::edit_recovery::save(&root, &session_id, source.as_deref(), &project_json, expected_revision.as_deref())
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn list_edit_recoveries(app: tauri::AppHandle) -> Result<Vec<project::edit_recovery::Summary>, String> {
    let root = edit_recovery_dir(&app)?;
    tokio::task::spawn_blocking(move || project::edit_recovery::list(&root))
        .await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn restore_edit_recovery(app: tauri::AppHandle, id: String) -> Result<CreatedProjectResult, String> {
    let root = edit_recovery_dir(&app)?;
    tokio::task::spawn_blocking(move || {
        let workspace = load_app_settings().projects_root
            .filter(|dir| !dir.trim().is_empty() && std::path::Path::new(dir).is_dir())
            .ok_or("Choose your Projects folder first.")?;
        // Recovery does not activate a copy until the renderer accepts it.
        let restored = project::edit_recovery::restore(&root, &id, &PathBuf::from(workspace).join("Projects"))?;
        CreatedProjectResult::committed(restored)
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn record_opened_edit_recovery(bundle_dir: String) -> Result<(), String> {
    workspace::record_opened_edit_recovery(&bundle_dir)
}

#[tauri::command]
async fn remove_edit_recovery(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let root = edit_recovery_dir(&app)?;
    tokio::task::spawn_blocking(move || project::edit_recovery::remove(&root, &id))
        .await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn save_recovery_session(project_json: String) -> Result<String, String> {
    save_recovery_session_json(&project_json)
}

#[tauri::command]
fn load_recovery_session() -> Result<Option<workspace::RestartBackup>, String> {
    load_recovery_session_json()
}

#[tauri::command]
fn clear_recovery_session(expected_revision: String) -> Result<bool, String> {
    clear_recovery_session_json(&expected_revision)
}

#[tauri::command]
async fn workspace_status() -> Result<WorkspaceStatus, String> {
    tokio::task::spawn_blocking(get_workspace_status).await.map_err(|e| e.to_string())
}

#[tauri::command]
fn workspace_initialize(root_dir: String, install_templates: bool) -> Result<WorkspaceStatus, String> {
    initialize_workspace(&root_dir, install_templates)
}

#[tauri::command]
async fn workspace_create_project(
    template_bundle_dir: Option<String>,
    project_name: String,
    defer_activation: Option<bool>,
    expected_template_revision: Option<String>,
) -> Result<CreatedProjectResult, String> {
    tokio::task::spawn_blocking(move || {
        let created = if defer_activation.unwrap_or(false) {
            workspace::create_unopened_project(
                template_bundle_dir.as_deref(), &project_name, expected_template_revision.as_deref(),
            )?
        } else {
            if template_bundle_dir.is_some() || expected_template_revision.is_some() {
                return Err("Choose the template again in Projects. A template copy cannot open before validation.".into());
            }
            create_and_open_empty_project(&project_name)?
        };
        CreatedProjectResult::committed(created)
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn workspace_record_created_project(bundle_dir: String) -> Result<(), String> {
    workspace::record_created_project(&bundle_dir)
}

#[tauri::command]
async fn workspace_save_as_template(
    source_bundle_dir: Option<String>,
    template_name: String,
    project_json: String,
    expected_revision: Option<String>,
) -> Result<WorkspaceBundleSummary, String> {
    tokio::task::spawn_blocking(move || {
        save_project_as_template(source_bundle_dir.as_deref(), &template_name, &project_json, expected_revision.as_deref())
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn workspace_save_project_as(
    source_bundle_dir: Option<String>,
    target_parent_dir: Option<String>,
    project_name: String,
    project_json: String,
    switch_active: bool,
    overwrite: Option<bool>,
    expected_revision: Option<String>,
    naming_scratch: Option<bool>,
) -> Result<CreatedProjectResult, String> {
    let saved = save_project_as_bundle(
        source_bundle_dir.as_deref(),
        target_parent_dir.as_deref(),
        &project_name,
        &project_json,
        switch_active,
        overwrite.unwrap_or(false),
        expected_revision.as_deref(),
        naming_scratch.unwrap_or(false),
    )?;
    CreatedProjectResult::committed(saved)
}

#[tauri::command]
async fn workspace_list_trash() -> Result<Vec<workspace::TrashedBundle>, String> {
    tokio::task::spawn_blocking(workspace::list_workspace_trash).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn workspace_has_project_markers(path: PathBuf) -> Result<bool, String> {
    tokio::task::spawn_blocking(move || workspace::has_project_markers(&path))
        .await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn workspace_move_bundle(
    state: State<'_, AppState>,
    bundle_dir: String,
    expected_revision: String,
    active_bundle_dir: Option<String>,
    restore: bool,
) -> Result<String, String> {
    let _guard = state.graph_update.lock().await;
    let playback = state.engine.get_last_bundle_dir();
    tokio::task::spawn_blocking(move || {
        move_workspace_bundle(
            &bundle_dir,
            &expected_revision,
            active_bundle_dir.as_deref(),
            playback.as_deref(),
            restore,
        )
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn workspace_open_explorer(path: String) -> Result<(), String> {
    open_path_in_explorer(&path)
}

const EDITOR_WINDOW_LABEL: &str = "editor-workspace";
const EDITOR_POPUP_PREFIX: &str = "about:blank#monolith-editor-workspace-";
struct EditorPopupGeneration {
    token: String,
    adopted: bool,
}
static EDITOR_POPUP: std::sync::Mutex<Option<EditorPopupGeneration>> = std::sync::Mutex::new(None);

#[cfg(not(target_os = "android"))]
#[tauri::command]
async fn finish_editor_popup(window: tauri::WebviewWindow, token: String, adopted: bool) -> Result<(), String> {
    use tauri::Manager;
    if window.label() != "main" {
        return Err("Only the main window owns the editor workspace.".into());
    }
    let app = window.app_handle().clone();
    let lookup = app.clone();
    let (answer, result) = tokio::sync::oneshot::channel();
    // Serialize identity resolution with native new-window handling.
    app.run_on_main_thread(move || {
        let action = || {
            {
                let mut active = EDITOR_POPUP.lock().unwrap_or_else(|e| e.into_inner());
                if active.as_ref().map(|generation| generation.token.as_str()) != Some(token.as_str()) {
                    return if adopted { Err("Detached editor window is no longer current.".into()) } else { Ok(()) };
                }
                if !adopted {
                    *active = None;
                }
            }
            match lookup.get_webview_window(EDITOR_WINDOW_LABEL) {
                Some(editor) if adopted => {
                    editor.show().map_err(|e| e.to_string())?;
                    // Window visibility may change independently of renderer adoption.
                    if let Some(current) = EDITOR_POPUP.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
                        current.adopted = true;
                    }
                    Ok(())
                }
                Some(editor) => editor.destroy().map_err(|e| e.to_string()),
                None if adopted => Err("Detached editor window is unavailable.".into()),
                None => Ok(()),
            }
        };
        let _ = answer.send(action());
    }).map_err(|e| e.to_string())?;
    result.await.map_err(|_| "Detached editor did not answer.".to_owned())?
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    open_external_url_in_browser(&url)
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
fn dialog_pick_folder(title: String, initial_dir: Option<String>) -> Option<String> {
    pick_folder_dialog(&title, initial_dir.as_deref())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
fn dialog_pick_audio_file(title: String) -> Option<String> {
    pick_audio_file_dialog(&title)
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
fn dialog_pick_audio_files(title: String) -> Vec<String> {
    pick_audio_files_dialog(&title)
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
fn dialog_pick_mono_bundle(initial_dir: Option<String>) -> Option<String> {
    pick_mono_bundle_dialog(initial_dir.as_deref())
}

#[cfg(target_os = "android")]
#[tauri::command]
async fn finish_editor_popup(token: String, adopted: bool) -> Result<(), String> {
    let _ = (token, adopted);
    Err("Detached editor windows are desktop only.".into())
}
#[cfg(target_os = "android")]
#[tauri::command]
async fn open_external_url(app: tauri::AppHandle, url: String) -> Result<(), String> {
    android::open_external(&app, &url).await
}
#[cfg(target_os = "android")]
#[tauri::command]
fn dialog_pick_folder(title: String, initial_dir: Option<String>) -> Option<String> {
    let _ = (title, initial_dir);
    Some(workspace::default_projects_folder().to_string_lossy().into_owned())
}
#[cfg(target_os = "android")]
#[tauri::command]
async fn dialog_pick_audio_file(app: tauri::AppHandle, title: String) -> Result<Option<String>, String> {
    Ok(android::pick_documents(&app, &title, "audio", false).await?.into_iter().next())
}
#[cfg(target_os = "android")]
#[tauri::command]
async fn dialog_pick_audio_files(app: tauri::AppHandle, title: String) -> Result<Vec<String>, String> {
    android::pick_documents(&app, &title, "audio", true).await
}
#[cfg(target_os = "android")]
#[tauri::command]
fn dialog_pick_mono_bundle(initial_dir: Option<String>) -> Result<Option<String>, String> {
    let _ = initial_dir;
    Err("Open local projects from Projects. External folder imports aren’t supported on Android yet.".into())
}

#[tauri::command]
async fn export_bounce(
    webview: tauri::Webview,
    state: State<'_, AppState>,
    request: ExportRequest,
    on_progress: Option<tauri::ipc::JavaScriptChannelId>,
) -> Result<Option<ExportResult>, String> {
    let on_progress: Option<Channel<ExportProgress>> =
        on_progress.map(|id| id.channel_on(webview.clone()));
    let job = state.exports.start(webview.window().label(), move |event| {
        if let Some(channel) = &on_progress {
            let _ = channel.send(event);
        }
    })?;
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || run_export(&engine, request, job))
        .await
        .map_err(|err| format!("Export worker failed: {err}"))?
}

#[tauri::command]
fn cancel_export_bounce(
    webview: tauri::Webview,
    state: State<'_, AppState>,
    job_id: String,
) -> Result<CancelReply, String> {
    state.exports.cancel(webview.window().label(), &job_id)
}

#[tauri::command]
fn get_update_settings() -> AppUpdatePreferences {
    if is_windows_preview_build() {
        return AppUpdatePreferences {
            auto_check_updates: false,
            never_ask_updates: true,
            ignored_update_versions: Vec::new(),
        };
    }
    let settings = load_app_settings();
    AppUpdatePreferences {
        auto_check_updates: settings.auto_check_updates,
        never_ask_updates: settings.never_ask_updates,
        ignored_update_versions: settings.ignored_update_versions,
    }
}

#[tauri::command]
fn set_update_settings(
    auto_check_updates: Option<bool>,
    never_ask_updates: Option<bool>,
    clear_ignored: Option<bool>,
) -> Result<AppUpdatePreferences, String> {
    if is_windows_preview_build() { return Ok(get_update_settings()); }
    let mut settings = load_app_settings();
    if let Some(v) = auto_check_updates {
        settings.auto_check_updates = v;
    }
    if let Some(v) = never_ask_updates {
        settings.never_ask_updates = v;
    }
    if clear_ignored == Some(true) {
        settings.ignored_update_versions.clear();
    }
    save_app_settings(&settings)?;
    Ok(AppUpdatePreferences {
        auto_check_updates: settings.auto_check_updates,
        never_ask_updates: settings.never_ask_updates,
        ignored_update_versions: settings.ignored_update_versions,
    })
}

#[tauri::command]
fn dismiss_update_version(version: String) -> Result<AppUpdatePreferences, String> {
    if is_windows_preview_build() { return Ok(get_update_settings()); }
    let mut settings = load_app_settings();
    let clean = version.trim().trim_start_matches(['v', 'V']).to_string();
    if !clean.is_empty() && !settings.ignored_update_versions.contains(&clean) {
        settings.ignored_update_versions.push(clean);
    }
    save_app_settings(&settings)?;
    Ok(AppUpdatePreferences {
        auto_check_updates: settings.auto_check_updates,
        never_ask_updates: settings.never_ask_updates,
        ignored_update_versions: settings.ignored_update_versions,
    })
}

#[tauri::command]
async fn check_for_updates(force: bool) -> Result<AppUpdateInfo, String> {
    if is_windows_preview_build() { return Err(PREVIEW_UPDATES_DISABLED.into()); }
    let _ = force;
    check_github_latest_release().await
}

#[tauri::command]
async fn download_and_install_update(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    installer_url: String,
    installer_name: String,
    expected_size_bytes: Option<u64>,
    on_progress: Channel<UpdateProgressEvent>,
) -> Result<(), String> {
    if is_windows_preview_build() { return Err(PREVIEW_UPDATES_DISABLED.into()); }
    let res = download_and_install_github_update(
        app.clone(),
        installer_url,
        installer_name,
        expected_size_bytes.unwrap_or(0),
        on_progress,
    )
    .await;
    if res.is_ok() {
        state.engine.shutdown();
        let app_for_exit = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(180));
            let app_inner = app_for_exit.clone();
            if app_for_exit
                .run_on_main_thread(move || {
                    app_inner.exit(0);
                })
                .is_err()
            {
                std::process::exit(0);
            }
        });
    }
    res
}

fn create_app_state() -> AppState {
    let settings = load_app_settings();
    let engine = AudioEngineHandle::init(settings.audio_config);
    let (ui_midi_tx, ui_midi_rx) = bounded::<MidiMonitorPacket>(512);
    let router = MidiRouter::new(engine.midi_tx.clone(), ui_midi_tx);
    let mut midi_manager = MidiEngineManager::new(router);
    let _ = midi_manager.connect_all_available();
    AppState {
        graph_update: tokio::sync::Mutex::new(()),
        graph_epoch: std::sync::atomic::AtomicU32::new(0),
        exports: ExportJobs::default(),
        project_imports: Mutex::new(std::collections::HashMap::new()),
        engine: std::sync::Arc::new(engine),
        midi: Mutex::new(midi_manager),
        midi_monitor_rx: std::sync::Arc::new(Mutex::new(ui_midi_rx)),
    }
}

#[cfg(all(feature = "monolink-windows-physical-qa", not(all(windows, debug_assertions))))]
compile_error!("The MonoLink Windows physical-device feature is for debug Windows tester builds only.");
#[cfg(all(feature="monolink-windows-in-app-qa",not(all(windows,debug_assertions))))]
compile_error!("The in-app MONOLINK listing proof is for private debug Windows builds only.");
mod monolink_listing_qa;

// Public builds and disabled integration QA never expose hosting.
#[cfg(not(all(feature = "monolink-windows-physical-qa", windows, debug_assertions)))]
#[tauri::command]
fn get_lan_native_capability() -> bool {
    false
}

#[cfg(all(feature = "monolink-windows-physical-qa", windows, debug_assertions))]
#[tauri::command]
fn get_lan_native_capability(window: tauri::WebviewWindow) -> bool {
    lan_ipc::physical_host_capability(&window)
}

#[cfg(feature = "studio-link-native-qa")]
mod lan_ipc;

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_com_monolith_daw_MainActivity_nativeStudioLinkForeground(
    _env: *mut std::ffi::c_void,
    _activity: *mut std::ffi::c_void,
    foreground: u8,
) {
    #[cfg(feature = "studio-link-native-qa")]
    lan_ipc::android_foreground(foreground != 0);
    #[cfg(not(feature = "studio-link-native-qa"))]
    let _ = foreground;
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(feature = "studio-link-native-qa")]
    let builder = builder.plugin(lan_ipc::init());
    #[cfg(not(target_os = "android"))]
    let builder = builder.manage(create_app_state());
    #[cfg(target_os = "android")]
    let builder = builder.plugin(android::init());

    builder.setup(|app| {
        #[cfg(target_os = "android")]
        {
            use tauri::Manager;
            workspace::set_android_data_dir(app.path().app_data_dir()?)?;
            app.manage(create_app_state());
        }
        #[cfg(not(target_os = "android"))]
        {
            use tauri::webview::{NewWindowResponse, WebviewWindowBuilder};
            use tauri::{Manager, WebviewUrl};
            let main_config = app.config().app.windows.iter().find(|window| window.label == "main")
                .ok_or("Missing main window configuration")?;
            let handle = app.handle().clone();
            WebviewWindowBuilder::from_config(app, main_config)?
                .on_new_window(move |url, features| {
                    let Some(token) = url.as_str().strip_prefix(EDITOR_POPUP_PREFIX) else {
                        return NewWindowResponse::Deny;
                    };
                    if token.len() != 32 || !token.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                        || handle.get_webview_window(EDITOR_WINDOW_LABEL).is_some() {
                        return NewWindowResponse::Deny;
                    }
                    let token = token.to_owned();
                    let reserved_url = url.to_string();
                    let Ok(blank) = "about:blank".parse() else { return NewWindowResponse::Deny; };
                    // Keep WebView2's opener environment. The blank child has
                    // no app entrypoint or Tauri IPC capability of its own.
                    let child = WebviewWindowBuilder::new(&handle, EDITOR_WINDOW_LABEL, WebviewUrl::External(blank))
                        .window_features(features)
                        .visible(false)
                        .focused(false)
                        .title("MONOLITH · Editors")
                        .inner_size(1100.0, 690.0)
                        .min_inner_size(440.0, 320.0)
                        .resizable(true)
                        .on_navigation(move |url| url.as_str() == "about:blank" || url.as_str() == reserved_url)
                        .on_new_window(|_, _| NewWindowResponse::Deny)
                        .build();
                    match child {
                        Ok(window) => {
                            *EDITOR_POPUP.lock().unwrap_or_else(|e| e.into_inner()) = Some(EditorPopupGeneration {
                                token: token.clone(),
                                adopted: false,
                            });
                            let app = handle.clone();
                            std::thread::spawn(move || {
                                std::thread::sleep(std::time::Duration::from_secs(7));
                                let lookup = app.clone();
                                let _ = app.run_on_main_thread(move || {
                                    {
                                        let mut active = EDITOR_POPUP.lock().unwrap_or_else(|e| e.into_inner());
                                        if !active.as_ref().is_some_and(|generation| generation.token == token && !generation.adopted) {
                                            return;
                                        }
                                        *active = None;
                                    }
                                    if let Some(editor) = lookup.get_webview_window(EDITOR_WINDOW_LABEL) {
                                        let _ = editor.destroy();
                                    }
                                });
                            });
                            NewWindowResponse::Create { window }
                        },
                        Err(err) => {
                            eprintln!("Could not create editor window: {err}");
                            NewWindowResponse::Deny
                        }
                    }
                })
                .build()?;
            #[cfg(windows)]
            window_placement::install(app);
        }
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed | tauri::WindowEvent::Focused(false)) {
                monolink_listing_qa::stop_all();
            }
            #[cfg(feature = "studio-link-native-qa")]
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                use tauri::Manager;
                lan_ipc::app_close(window.app_handle());
            }
            #[cfg(target_os = "android")]
            let _ = (window, event);
            #[cfg(not(target_os = "android"))]
            {
            use tauri::Manager;
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                if let Some(editors) = window.get_webview_window(EDITOR_WINDOW_LABEL) {
                    let _ = editors.destroy();
                }
            }
            }
        })
        .manage(discord_daw_presence::DawDiscordPresence::default())
        .invoke_handler(tauri::generate_handler![
            get_lan_native_capability,
            monolink_listing_qa::monolink_listing_capability,
            monolink_listing_qa::monolink_listing_start,
            monolink_listing_qa::monolink_listing_status,
            monolink_listing_qa::monolink_listing_stop,
            discord_daw_presence::get_discord_daw_presence_capability,
            discord_daw_presence::set_discord_daw_presence,
            start_telemetry_stream,
            start_midi_monitor_stream,
            transport_command,
            companion_transport_command,
            set_loop_region,
            set_reference_ab,
            set_track_channel,
            set_plugin_mode,
            set_plugin_param,
            sync_daw_session,
            confirm_session_audio,
            start_recording_take,
            stop_recording_take,
            get_audio_devices,
            get_audio_inventory,
            update_audio_config,
            get_midi_inputs,
            connect_midi_input,
            disconnect_midi_input,
            set_midi_routing,
            send_virtual_midi,
            midi_panic,
            find_region_bpm,
            get_region_waveform,
            import_local_audio,
            analyze_reference_audio,
            get_yt_tool_status,
            install_yt_tools,
            fetch_youtube_info,
            import_youtube_beat,
            read_logic_project,
            list_logic_projects,
            stage_logic_import,
            publish_logic_import,
            discard_logic_import,
            stage_fl_import,
            publish_project_import,
            verify_published_project_import,
            discard_project_import,
            show_project_import_message,
            flstudio::fl_files,
            flstudio::read_fl_project,
            show_logic_import_error,
            launch_project_path,
            dialog_project_file,
            confirm_project_action,
            scan_plugins,
            snapshot_external_plugin,
            capture_logic_plugin,
            convert_logic_preset,
            save_logic_waves_preset,
            open_external_plugin_editor,
            close_external_plugin_editor_cmd,
            get_external_plugin_params,
            set_external_plugin_param,
            get_external_plugin_state,
            set_external_plugin_state,
            save_project_bundle,
            load_project_bundle,
            workspace_record_opened_bundle,
            workspace_import_manifest_copy,
            save_recovery_session,
            load_recovery_session,
            clear_recovery_session,
            save_edit_recovery,
            list_edit_recoveries,
            restore_edit_recovery,
            record_opened_edit_recovery,
            remove_edit_recovery,
            workspace_status,
            workspace_initialize,
            workspace_create_project,
            workspace_record_created_project,
            workspace_save_project_as,
            workspace_save_as_template,
            workspace_list_trash,
            workspace_has_project_markers,
            workspace_move_bundle,
            workspace_open_explorer,
            open_external_url,
            finish_editor_popup,
            dialog_pick_folder,
            dialog_pick_audio_file,
            dialog_pick_audio_files,
            dialog_pick_mono_bundle,
            export_bounce,
            cancel_export_bounce,
            get_update_settings,
            set_update_settings,
            dismiss_update_version,
            check_for_updates,
            download_and_install_update,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Monolith DAW")
        .run(|app, event| {
            use tauri::Manager;
            #[cfg(feature = "studio-link-native-qa")]
            if matches!(event, tauri::RunEvent::Exit) { lan_ipc::app_close(app); }
            if matches!(event, tauri::RunEvent::Exit) {
                monolink_listing_qa::stop_all();
                let presence = app.state::<discord_daw_presence::DawDiscordPresence>();
                tauri::async_runtime::block_on(presence.shutdown());
            }
        });
}
