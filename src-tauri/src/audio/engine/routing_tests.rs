//! Drive the real callback and the offline renderer from the same session,
//! with no dependency on a particular audio device or its callback timing.

use super::*;
use crate::audio::export::{
    render_and_export, DitherMode, ExportFormat, ExportRequest, ExportScope,
};

const SR: u32 = 48_000;

fn test_engine() -> (AudioEngineHandle, RtProcessor) {
    let (cmd_tx, cmd_rx) = bounded(16);
    let (midi_tx, midi_rx) = bounded(4);
    let (telemetry_tx, telemetry_rx) = HeapRb::new(4).split();
    let (reaper_tx, _) = bounded(2);
    let (supervisor_tx, _) = bounded(1);
    let engine = AudioEngineHandle {
        cmd_tx, midi_tx, supervisor_tx,
        telemetry_rx: Mutex::new(telemetry_rx),
        running: Arc::new(AtomicBool::new(true)),
        config: Mutex::new(AudioDeviceConfig::default()),
        active_sr: Arc::new(AtomicU32::new(SR)),
        audio_cache: DecodedAudioCache::default(),
        active_recorder: Mutex::new(None),
        last_bundle_dir: Mutex::new(None),
        last_session: Mutex::new(None),
    };
    let rt = RtProcessor::new(
        SR, 512, cmd_rx, midi_rx, telemetry_tx, Arc::new(Mutex::new(None)), reaper_tx,
    );
    (engine, rt)
}

fn channel(index: usize, kind: &str, id: &str, output_bus_index: Option<usize>) -> EngineTrackSpec {
    EngineTrackSpec {
        id: id.into(), index, kind: kind.into(), output_bus_index,
        trim_db: 0.0, fader_db: 0.0, pan: 0.0,
        mute: false, solo: false, solo_safe: false,
        record_arm: false, input_monitor: false, phase_invert: false,
        group_id: None, vca_target_group: None, synth_patch: SynthPatch::AnalogPad,
        automation_enabled: false, automation_points: vec![], sends: vec![], inserts: vec![],
    }
}

fn send(target_bus_index: usize, enabled: bool) -> EngineSendSpec {
    EngineSendSpec { target_bus_index, level_db: -6.0, pre_fader: true, enabled }
}

fn session(dir: &Path, reversed: bool, via_send: bool) -> MixSessionSyncPayload {
    let (from, to) = if reversed { (2, 1) } else { (1, 2) };
    let mut a = channel(from, "aux", "from", (!via_send).then_some(to));
    let mut b = channel(to, "aux", "to", None);
    if via_send {
        a.sends.push(send(to, true));
        a.fader_db = -72.0; // pre-fader send only
    }
    b.fader_db = -18.0;
    b.sends.push(send(from, false)); // disabled return is not a feedback edge
    let mut tracks = vec![
        channel(0, "audio", "vocal", Some(from)),
        a, b, channel(3, "master", "master", None),
    ];
    tracks.sort_by_key(|track| track.index);
    MixSessionSyncPayload {
        tracks, logic_monitor: false, bundle_dir: Some(dir.to_string_lossy().into_owned()),
        bpm: 120.0, time_sig_num: 4, loop_enabled: false, loop_start_beat: 0.0,
        loop_end_beat: 4.0, metronome_enabled: None, reference: None,
        regions: vec![EngineRegionSpec {
            id: "voice".into(), kind: "audio".into(), track_index: 0, start_beat: 0.0,
            duration_beats: 0.5, offset_beats: 0.0, clip_gain_db: 0.0,
            fade_shape: FadeShape::default(), fade_in_beats: 0.0, fade_out_beats: 0.0,
            muted: false, wav_path: Some("voice.wav".into()),
            active_gates: vec![], take_segments: vec![], midi_notes: vec![],
        }],
    }
}

fn bounce(session: MixSessionSyncPayload) -> ExportRequest {
    ExportRequest {
        scope: ExportScope::MasterMix, format: ExportFormat::Wav32Float,
        dither: DitherMode::None, sample_rate: SR, normalize_loudness: false,
        target_lufs: -14.0, ceiling_dbtp: -1.0, output_dir: session.bundle_dir.clone().unwrap(),
        base_name: "aux-test".into(), session: Some(session),
    }
}

fn temp_path(label: &str) -> PathBuf {
    std::env::temp_dir().join(format!(
        "monolith-{label}-{}-{}", std::process::id(), chrono::Utc::now().timestamp_nanos_opt().unwrap()
    ))
}

fn check_reordering(via_send: bool) {
    let dir = temp_path(if via_send { "aux-send" } else { "aux-out" });
    let (engine, mut rt) = test_engine();
    engine.cache_decoded_audio(&dir, "voice.wav", DecodedAudio {
        sample_rate: SR, left: vec![0.5; 2048], right: vec![-0.25; 2048],
        duration_seconds: 2048.0 / SR as f64,
    });
    let mut results = Vec::new();
    for reversed in [false, true] {
        let project = session(&dir, reversed, via_send);
        engine.sync_session(project.clone()).unwrap();
        engine.send(EngineCommand::Rewind);
        engine.send(EngineCommand::Play);
        let mut monitor = [0.0_f32; 512];
        rt.process_interleaved(&mut monitor, 2, true);
        let render = render_and_export(&engine, bounce(project)).unwrap();
        let printed = decode_audio_file(Path::new(&render.files[0]), SR).unwrap();
        let offline: Vec<f32> = printed.left.iter().zip(&printed.right)
            .take(256).flat_map(|(&l, &r)| [l, r]).collect();
        results.push((monitor, offline));
    }
    std::fs::remove_dir_all(dir).unwrap();
    let pan = std::f32::consts::FRAC_1_SQRT_2;
    let gain = pan * pan * db_to_lin(-18.0) * if via_send { db_to_lin(-6.0) } else { pan };
    for (monitor, offline) in &results {
        assert_eq!(monitor.as_slice(), offline.as_slice(), "monitor and WAV differ");
        assert!((monitor[0] - 0.5 * gain).abs() < 1e-6, "left: {} expected {}", monitor[0], 0.5 * gain);
        assert!((monitor[1] + 0.25 * gain).abs() < 1e-6);
    }
    assert_eq!(results[0], results[1]);
}

#[test]
fn linked_aux_outputs_survive_reordering_in_monitor_and_bounce() {
    check_reordering(false);
}

#[test]
fn linked_aux_sends_survive_reordering_in_monitor_and_bounce() {
    check_reordering(true);
}

#[test]
fn feedback_cannot_replace_the_working_graph_or_write_a_bounce() {
    let dir = temp_path("feedback");
    let (engine, mut rt) = test_engine();
    let valid = session(&dir, false, false);
    engine.cache_decoded_audio(&dir, "voice.wav", DecodedAudio {
        sample_rate: SR, left: vec![0.5; 2048], right: vec![-0.25; 2048],
        duration_seconds: 2048.0 / SR as f64,
    });
    engine.sync_session(valid.clone()).unwrap();
    engine.send(EngineCommand::Play);
    let mut before = [0.0; 128];
    rt.process_interleaved(&mut before, 2, true);
    assert!(before[0] > 0.01);
    for mode in ["output", "send", "self", "two sends"] {
        let mut invalid = valid.clone();
        match mode {
            "output" => invalid.tracks[2].output_bus_index = Some(1),
            "send" => invalid.tracks[2].sends[0].enabled = true,
            "self" => invalid.tracks[1].output_bus_index = Some(1),
            _ => {
                invalid.tracks[1].output_bus_index = None;
                invalid.tracks[1].sends.push(send(2, true));
                invalid.tracks[2].sends[0].enabled = true;
            }
        }
        let error = engine.sync_session(invalid.clone()).unwrap_err();
        assert!(error.contains("feedback") && error.contains("channel"), "{error}");
        assert_eq!(render_and_export(&engine, bounce(invalid)).unwrap_err(), error);
        assert!(!dir.exists());
        let mut after = [0.0; 128];
        rt.process_interleaved(&mut after, 2, true);
        assert_eq!(after, before);
        let last = engine.get_last_session().unwrap();
        assert_eq!(last.tracks[1].output_bus_index, Some(2));
        assert_eq!(last.tracks[2].output_bus_index, None);
        assert!(!last.tracks[2].sends[0].enabled);
    }
}

#[test]
fn parallel_paths_process_each_return_once_even_in_a_full_mixer() {
    let mut payload = session(&temp_path("long-chain"), false, false);
    payload.tracks = (0..MAX_MIX_TRACKS).map(|i| {
        let mut bus = channel(i, "aux", "bus", i.checked_sub(1));
        if i > 0 { bus.sends.push(send(0, true)); }
        bus
    }).collect();
    let expected = (0..MAX_MIX_TRACKS).rev().collect::<Vec<_>>();
    assert_eq!(payload.aux_render_order().unwrap(), expected);
    payload.tracks[0].sends.push(send(MAX_MIX_TRACKS - 1, true));
    assert!(payload.aux_render_order().is_err());
}

fn memory_clip(frames: usize) -> DecodedAudio {
    DecodedAudio {
        sample_rate: SR, left: vec![0.5; frames], right: vec![-0.25; frames],
        duration_seconds: frames as f64 / SR as f64,
    }
}

#[test]
fn switching_projects_releases_retired_audio_but_not_the_current_graph() {
    let (engine, mut rt) = test_engine();
    let mut visited = Vec::new();
    let mut outside_reader = None;
    let mut buffer = [0.0; 128];
    for _ in 0..12 {
        let dir = temp_path("session");
        engine.cache_decoded_audio(&dir, "voice.wav", memory_clip(SR as usize));
        // Warming should survive the gap between an import and the next graph.
        let first = engine.get_or_decode_audio("voice.wav", Some(&dir), SR).unwrap();
        visited.push(Arc::downgrade(&first));
        drop(first);
        let mix = session(&dir, false, false);
        engine.sync_session(mix.clone()).unwrap();
        engine.send(EngineCommand::Rewind);
        engine.send(EngineCommand::Play);
        rt.process_interleaved(&mut buffer, 2, true);
        assert!(buffer[0] > 0.01);
        let active = visited.last().unwrap().upgrade().unwrap();
        if outside_reader.is_none() {
            outside_reader = engine.get_or_decode_audio("voice.wav", Some(&dir), SR);
        }
        assert!(Arc::ptr_eq(&active, rt.graph.regions[0].audio.as_ref().unwrap()));
        engine.sync_session(mix).unwrap();
        rt.process_interleaved(&mut buffer, 2, true);
        assert!(Arc::ptr_eq(&active, rt.graph.regions[0].audio.as_ref().unwrap()));
    }
    assert_eq!(outside_reader.as_ref().unwrap().left[0], 0.5);
    assert!(visited[0].upgrade().is_some(), "export or waveform readers lost PCM");
    drop(outside_reader);
    let alive = visited.iter().filter(|pcm| pcm.strong_count() > 0).count();
    assert_eq!(alive, 1, "retained {alive} sessions after twelve swaps");
}

#[test]
fn alternate_export_rates_are_not_pinned_by_the_cache() {
    let dir = temp_path("rates");
    std::fs::create_dir_all(&dir).unwrap();
    let (engine, mut rt) = test_engine();
    let path = dir.join("voice.wav");
    let voice = memory_clip(2048);
    crate::audio::decode::write_stereo_wav_24(&path, &voice.left, &voice.right, SR).unwrap();
    let mix = session(&dir, false, false);
    engine.sync_session(mix.clone()).unwrap();
    rt.process_interleaved(&mut [0.0; 128], 2, true);
    let alternate = engine.get_or_decode_audio("voice.wav", Some(&dir), 96_000).unwrap();
    let weak = Arc::downgrade(&alternate);
    let mut request = bounce(mix);
    request.sample_rate = 96_000;
    render_and_export(&engine, request).unwrap();
    drop(alternate);
    std::fs::remove_dir_all(dir).unwrap();
    assert!(weak.upgrade().is_none(), "retained offline PCM after export");
    assert_eq!(rt.graph.regions[0].audio.as_ref().unwrap().sample_rate, SR);
}

#[test]
fn a_busy_reaper_defers_swap_and_confirmation_instead_of_freeing_pcm_on_the_callback() {
    let (engine, mut rt) = test_engine();
    let (retire, retired) = bounded(1);
    rt.reaper_tx = retire;
    let first = temp_path("first");
    engine.cache_decoded_audio(&first, "voice.wav", memory_clip(2048));
    engine.sync_session(session(&first, false, false)).unwrap();
    engine.send(EngineCommand::Play);
    let mut block = [0.0; 128];
    rt.process_interleaved(&mut block, 2, true);
    assert!(retired.is_full() && block[0] > 0.01);
    let old = Arc::downgrade(rt.graph.regions[0].audio.as_ref().unwrap());

    let second = temp_path("second");
    engine.cache_decoded_audio(&second, "voice.wav", memory_clip(2048));
    engine.sync_session(session(&second, false, false)).unwrap();
    let status = Arc::new(std::sync::atomic::AtomicU32::new(0));
    engine.send(EngineCommand::ConfirmSession(Arc::clone(&status)));
    rt.process_interleaved(&mut block, 2, true);
    assert_eq!(status.load(Ordering::Acquire), 0);
    assert!(old.upgrade().is_some() && block[0] > 0.01);

    drop(retired.try_recv().unwrap());
    rt.process_interleaved(&mut block, 2, true);
    assert_eq!(status.load(Ordering::Acquire), 1);
    assert!(old.upgrade().is_some());
    drop(retired.try_recv().unwrap());
    assert!(old.upgrade().is_none());
}
