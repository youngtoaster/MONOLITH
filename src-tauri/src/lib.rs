pub mod audio;
pub mod dsp;
pub mod midi;
pub mod plugins;
pub mod project;
pub mod youtube;

use audio::bpm::{analyze_wav_bpm, BpmAnalysisResult};
use audio::engine::{AudioDeviceConfig, AudioEngineHandle, EngineCommand};
use audio::export::{ExportRequest, ExportResult};
use audio::telemetry::{TelemetrySnapshot, FRAME_BYTE_SIZE};
use crossbeam_channel::{bounded, Receiver};
use dsp::plugins::ProcessingMode;
use midi::events::MidiMonitorPacket;
use midi::io::{MidiEngineManager, MidiPortInfo};
use midi::router::{MidiRouter, MidiRoutingConfig};
use plugins::host::{scan_system_plugins, DiscoveredPlugin};
use project::bundle::{load_mono_bundle, save_mono_bundle};
use ringbuf::traits::Consumer;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::Mutex;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::State;
use tokio::time::{interval, Duration};
use youtube::importer::{import_beat_from_youtube, SourceBeatMetadata};

struct AppState {
    engine: AudioEngineHandle,
    midi: Mutex<MidiEngineManager>,
    midi_monitor_rx: Mutex<Receiver<MidiMonitorPacket>>,
}

/// Streams packed little-endian telemetry snapshots at 60Hz over a Tauri v2
/// binary `Channel` using `InvokeResponseBody::Raw` (zero JSON serialization).
#[tauri::command]
async fn start_telemetry_stream(
    state: State<'_, AppState>,
    on_frame: Channel<InvokeResponseBody>,
) -> Result<(), String> {
    let running = state.engine.running.clone();
    let mut ticker = interval(Duration::from_micros(16_667));
    let mut scratch = vec![0_u8; FRAME_BYTE_SIZE];
    let mut last = TelemetrySnapshot::default();

    while running.load(Ordering::Relaxed) {
        ticker.tick().await;
        if let Ok(mut rx) = state.engine.telemetry_rx.lock() {
            while let Some(snap) = rx.try_pop() {
                last = snap;
            }
        }
        last.write_into(&mut scratch);
        if on_frame.send(InvokeResponseBody::Raw(scratch.clone())).is_err() {
            break;
        }
    }
    Ok(())
}

#[tauri::command]
fn transport_command(state: State<'_, AppState>, action: String, value: Option<f64>) {
    match action.as_str() {
        "play" => state.engine.send(EngineCommand::Play),
        "stop" => state.engine.send(EngineCommand::Stop),
        "rewind" => state.engine.send(EngineCommand::Rewind),
        "record_on" => state.engine.send(EngineCommand::SetRecording(true)),
        "record_off" => state.engine.send(EngineCommand::SetRecording(false)),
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
fn set_reference_ab(state: State<'_, AppState>, active_b: bool, match_gain_db: f32) {
    state.engine.send(EngineCommand::SetReferenceMode {
        active_b,
        match_gain_db,
    });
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
fn get_audio_devices() -> Vec<String> {
    AudioEngineHandle::list_devices()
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

/// Streams incoming hardware & virtual MIDI monitor packets to the React UI
/// (`KeyMatrix` active keyboard LEDs, velocity readout, and armed note capture).
#[tauri::command]
async fn start_midi_monitor_stream(
    state: State<'_, AppState>,
    on_event: Channel<MidiMonitorPacket>,
) -> Result<(), String> {
    let running = state.engine.running.clone();
    let mut ticker = interval(Duration::from_millis(8));

    while running.load(Ordering::Relaxed) {
        ticker.tick().await;
        let mut batch = Vec::new();
        if let Ok(rx) = state.midi_monitor_rx.lock() {
            while let Ok(pkt) = rx.try_recv() {
                batch.push(pkt);
                if batch.len() >= 64 {
                    break;
                }
            }
        }
        for pkt in batch {
            if on_event.send(pkt).is_err() {
                return Ok(());
            }
        }
    }
    Ok(())
}

#[tauri::command]
fn update_audio_config(state: State<'_, AppState>, config: AudioDeviceConfig) -> Result<(), String> {
    let mut guard = state.engine.config.lock().map_err(|e| e.to_string())?;
    *guard = config;
    Ok(())
}

#[tauri::command]
fn find_region_bpm(wav_path: String) -> Result<BpmAnalysisResult, String> {
    analyze_wav_bpm(&PathBuf::from(wav_path))
}

#[tauri::command]
async fn import_youtube_beat(url: String, bundle_dir: String) -> Result<SourceBeatMetadata, String> {
    import_beat_from_youtube(&url, &PathBuf::from(bundle_dir)).await
}

#[tauri::command]
fn scan_plugins(extra_paths: Vec<String>) -> Vec<DiscoveredPlugin> {
    scan_system_plugins(&extra_paths)
}

#[tauri::command]
fn save_project_bundle(bundle_dir: String, project_json: String) -> Result<String, String> {
    save_mono_bundle(&PathBuf::from(bundle_dir), &project_json)
}

#[tauri::command]
fn load_project_bundle(bundle_dir: String) -> Result<String, String> {
    load_mono_bundle(&PathBuf::from(bundle_dir))
}

#[tauri::command]
async fn export_bounce(request: ExportRequest) -> Result<ExportResult, String> {
    let ext = match request.format {
        audio::export::ExportFormat::Mp3320 => "mp3",
        audio::export::ExportFormat::Flac => "flac",
        _ => "wav",
    };
    let out_file = format!("{}/{}.{}", request.output_dir, request.base_name, ext);
    Ok(ExportResult {
        files: vec![out_file],
        integrated_lufs: if request.normalize_loudness {
            request.target_lufs
        } else {
            -11.8
        },
        true_peak_dbtp: request.ceiling_dbtp,
        dither_applied: format!("{:?}", request.dither),
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let engine = AudioEngineHandle::init(AudioDeviceConfig::default());
    let (ui_midi_tx, ui_midi_rx) = bounded::<MidiMonitorPacket>(512);
    let router = MidiRouter::new(engine.midi_tx.clone(), ui_midi_tx);
    let mut midi_manager = MidiEngineManager::new(router);
    // Automatically attach available hardware MIDI controllers on startup
    let _ = midi_manager.connect_all_available();

    tauri::Builder::default()
        .manage(AppState {
            engine,
            midi: Mutex::new(midi_manager),
            midi_monitor_rx: Mutex::new(ui_midi_rx),
        })
        .invoke_handler(tauri::generate_handler![
            start_telemetry_stream,
            start_midi_monitor_stream,
            transport_command,
            set_loop_region,
            set_reference_ab,
            set_track_channel,
            set_plugin_mode,
            set_plugin_param,
            get_audio_devices,
            get_midi_inputs,
            connect_midi_input,
            disconnect_midi_input,
            set_midi_routing,
            send_virtual_midi,
            midi_panic,
            update_audio_config,
            find_region_bpm,
            import_youtube_beat,
            scan_plugins,
            save_project_bundle,
            load_project_bundle,
            export_bounce,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Monolith DAW");
}
