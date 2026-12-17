//! Output paths, auxiliary sends and VCA membership are deliberately different
//! here. Left carries the main source only, right carries the distractor only.
use super::*;

const P: f32 = std::f32::consts::FRAC_1_SQRT_2;

fn pair(dir: &Path) -> MixSessionSyncPayload {
    let mut mix = session(dir, false, false);
    mix.tracks = vec![
        channel(0, "audio", "voice", None),
        channel(1, "audio", "other", None),
        channel(2, "aux", "parent", None),
        channel(3, "aux", "child", None),
        channel(4, "aux", "other-fx", None),
        channel(5, "vca", "voices", None),
        channel(6, "master", "master", None),
    ];
    mix.tracks[0].group_id = Some("A".into());
    mix.tracks[1].group_id = Some("B".into());
    mix.tracks[5].vca_target_group = Some("A".into());
    mix.tracks[4].solo_safe = true;
    let mut other = mix.regions[0].clone();
    other.id = "other".into();
    other.track_index = 1;
    other.wav_path = Some("other.wav".into());
    mix.regions.push(other);
    mix
}

fn harness(dir: &Path) -> (AudioEngineHandle, RtProcessor) {
    let (engine, rt) = test_engine();
    for (file, l, r) in [("voice.wav", 0.25, 0.0), ("other.wav", 0.0, 0.5)] {
        engine.cache_decoded_audio(
            dir,
            file,
            DecodedAudio {
                sample_rate: SR,
                left: vec![l; 2048],
                right: vec![r; 2048],
                duration_seconds: 2048.0 / SR as f64,
            },
        );
    }
    (engine, rt)
}

fn check(
    engine: &AudioEngineHandle,
    rt: &mut RtProcessor,
    mix: &MixSessionSyncPayload,
    l: f32,
    r: f32,
) {
    engine.send(EngineCommand::Rewind);
    engine.send(EngineCommand::Play);
    let mut monitor = [0.0; 1024];
    rt.process_interleaved(&mut monitor, 2, true);
    let render = render_and_export(engine, bounce(mix.clone())).unwrap();
    let wav = decode_audio_file(Path::new(&render.files[0]), SR).unwrap();
    for (i, frame) in monitor.chunks_exact(2).enumerate() {
        assert_eq!(
            frame,
            &[wav.left[i], wav.right[i]],
            "monitor and WAV differ at {i}"
        );
        assert!(
            (frame[0] - l).abs() < 1e-6 && (frame[1] - r).abs() < 1e-6,
            "got {frame:?}, expected [{l}, {r}]"
        );
    }
}

fn push_channel(engine: &AudioEngineHandle, t: &EngineTrackSpec) {
    engine.send(EngineCommand::SetTrackGain {
        index: t.index,
        trim_db: t.trim_db,
        fader_db: t.fader_db,
        pan: t.pan,
        mute: t.mute,
        solo: t.solo,
        phase_invert: t.phase_invert,
    });
}

#[test]
fn nested_solo_preserves_the_selected_bus_output_not_its_siblings() {
    let dir = temp_path("nested-solo");
    let (engine, mut rt) = harness(&dir);
    let mut mix = pair(&dir);
    mix.tracks[0].output_bus_index = Some(3);
    mix.tracks[3].output_bus_index = Some(2);
    mix.tracks[1].output_bus_index = Some(2);
    let left = 0.25 * P * P * P;
    let right = 0.5 * P * P;
    engine.sync_session(mix.clone()).unwrap();
    check(&engine, &mut rt, &mix, left, right);

    // Live channel commands must not need a graph reload. Neither bus is
    // Solo-Safe: a soloed bus still needs its direct path out.
    for (child, parent, mute_child, l, r) in [
        (true, false, false, left, 0.0),
        (false, true, false, left, right),
        (false, true, true, 0.0, right),
        (true, true, false, left, right),
        (false, false, false, left, right),
    ] {
        mix.tracks[3].mute = mute_child;
        mix.tracks[3].solo = child;
        mix.tracks[2].solo = parent;
        push_channel(&engine, &mix.tracks[2]);
        push_channel(&engine, &mix.tracks[3]);
        check(&engine, &mut rt, &mix, l, r);
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn aux_solo_isolates_pre_and_post_fader_feeds_including_nested_sends_and_stems() {
    let dir = temp_path("solo-sends");
    let (engine, mut rt) = harness(&dir);
    let mut mix = pair(&dir);
    mix.tracks[0].fader_db = -12.0;
    mix.tracks[0].sends = vec![send(3, true), send(4, true)];
    mix.tracks[3].solo_safe = true;
    mix.tracks[3].sends = vec![send(2, true), send(4, true)];
    mix.tracks[2].solo = true;
    let wet = 0.25 * db_to_lin(-6.0).powi(2) * P;
    engine.sync_session(mix.clone()).unwrap();
    check(&engine, &mut rt, &mix, wet, 0.0);

    // Only the final return and its master print should carry signal here.
    // The dry outputs and unrelated parallel effect stay silent.
    for scope in [ExportScope::TrackStems, ExportScope::BusStems] {
        let mut req = bounce(mix.clone());
        let buses = matches!(scope, ExportScope::BusStems);
        req.scope = scope;
        let files = render_and_export(&engine, req).unwrap().files;
        assert_eq!(files.len(), if buses { 4 } else { 2 });
        for (i, path) in files.iter().enumerate() {
            let wav = decode_audio_file(Path::new(path), SR).unwrap();
            let expected = if buses && matches!(i, 0 | 3) {
                wet
            } else {
                0.0
            };
            assert!((wav.left[0] - expected).abs() < 1e-6);
            assert_eq!(wav.right[0], 0.0);
        }
    }
    mix.tracks[0].sends[0].pre_fader = false;
    engine.sync_session(mix.clone()).unwrap();
    check(&engine, &mut rt, &mix, wet * db_to_lin(-12.0), 0.0);
    mix.tracks[1].solo = true;
    push_channel(&engine, &mix.tracks[1]);
    check(&engine, &mut rt, &mix, wet * db_to_lin(-12.0), 0.5 * P);
    mix.tracks[0].mute = true;
    push_channel(&engine, &mix.tracks[0]);
    check(&engine, &mut rt, &mix, 0.0, 0.5 * P);
    mix.tracks[0].mute = false;
    mix.tracks[3].sends[0].enabled = false;
    engine.sync_session(mix.clone()).unwrap();
    check(&engine, &mut rt, &mix, 0.0, 0.5 * P);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn solo_vca_matches_its_members_with_normal_faders_and_solo_safe_effects() {
    let dir = temp_path("solo-vca");
    let (engine, mut rt) = harness(&dir);
    let mut mix = pair(&dir);
    mix.tracks[5].fader_db = -6.0;
    mix.tracks[5].solo = true;
    mix.tracks[0].sends = vec![send(3, true), send(4, true)];
    mix.tracks[1].sends = vec![send(4, true)];
    let direct = 0.25 * P * db_to_lin(-6.0);
    let wet = 0.25 * P * db_to_lin(-6.0);
    engine.sync_session(mix.clone()).unwrap();
    check(&engine, &mut rt, &mix, direct + wet, 0.0);
    mix.tracks[5].mute = true;
    push_channel(&engine, &mix.tracks[5]);
    check(&engine, &mut rt, &mix, 0.0, 0.0);
    mix.tracks[5].mute = false;
    mix.tracks[5].solo = false;
    mix.tracks[0].solo = true;
    push_channel(&engine, &mix.tracks[5]);
    push_channel(&engine, &mix.tracks[0]);
    check(&engine, &mut rt, &mix, direct + wet, 0.0);
    mix.tracks[4].solo_safe = false;
    engine.sync_session(mix.clone()).unwrap();
    check(&engine, &mut rt, &mix, direct, 0.0);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn sidechain_key_drives_a_soloed_return_without_becoming_audible() {
    use crate::dsp::plugins::StockPluginKind;
    let dir = temp_path("solo-key");
    let (engine, mut rt) = harness(&dir);
    let mut mix = pair(&dir);
    mix.tracks[0].output_bus_index = Some(3);
    mix.tracks[3].solo = true;
    mix.tracks[3].inserts.push(PluginSlotConfig {
        id: "keyed".into(),
        kind: StockPluginKind::NoiseGate,
        bypass: false,
        mode: ProcessingMode::Stereo,
        sidechain_track_index: Some(1),
        external: None,
        eq_bands: vec![],
        params: serde_json::from_value(serde_json::json!({"thresholdDb":-10,"attackMs":0.1}))
            .unwrap(),
    });
    engine.sync_session(mix.clone()).unwrap();
    engine.send(EngineCommand::Play);
    let mut monitor = [0.0; 1024];
    rt.process_interleaved(&mut monitor, 2, true);
    let render = render_and_export(&engine, bounce(mix)).unwrap();
    let wav = decode_audio_file(Path::new(&render.files[0]), SR).unwrap();
    assert!(
        (monitor[1022] - 0.25 * P * P).abs() < 1e-5,
        "right-only key did not open the gate"
    );
    for (i, frame) in monitor.chunks_exact(2).enumerate() {
        assert_eq!(frame, &[wav.left[i], 0.0]);
        assert_eq!(wav.right[i], 0.0);
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn midi_feeds_soloed_returns_and_vca_groups() {
    let dir = temp_path("solo-midi");
    let mut mix = midi_session(&dir, SynthPatch::StudioKit, &[(36, 0, 40)]);
    mix.tracks[0].group_id = Some("A".into());
    mix.tracks[0].output_bus_index = Some(2);
    mix.tracks.push(channel(2, "aux", "keys-room", None));
    mix.tracks[2].solo_safe = true;
    mix.tracks.push(channel(3, "vca", "keys-group", None));
    mix.tracks[3].vca_target_group = Some("A".into());
    let ordinary = monitor_midi(&mix, 1024, 512);
    assert!(ordinary.iter().any(|s| s.abs() > 0.001));
    for solo in [2, 3] {
        mix.tracks[solo].solo = true;
        let output = monitor_midi(&mix, 1024, 512);
        assert_eq!(ordinary, output);
        let (engine, _) = test_engine();
        let render = render_and_export(&engine, bounce(mix.clone())).unwrap();
        let wav = decode_audio_file(Path::new(&render.files[0]), SR).unwrap();
        for (i, frame) in output.chunks_exact(2).enumerate() {
            assert_eq!(frame, &[wav.left[i], wav.right[i]]);
        }
        mix.tracks[solo].solo = false;
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn source_and_vca_require_main_chain_but_not_optional_sends() {
    let dir = temp_path("solo-required-output");
    let (engine, mut rt) = harness(&dir);
    let mut mix = pair(&dir);
    mix.tracks[0].output_bus_index = Some(3);
    mix.tracks[3].output_bus_index = Some(2);
    mix.tracks[1].output_bus_index = Some(2);
    // The main submix and an optional parallel send share the same bus.
    // Only the output path is required when the bus is not Solo-Safe.
    mix.tracks[0].sends = vec![send(2, true), send(4, true)];
    mix.tracks[4].solo_safe = false;
    let dry = 0.25 * P * P * P;
    let wet = 0.25 * db_to_lin(-6.0) * P;
    mix.tracks[0].solo = true;
    engine.sync_session(mix.clone()).unwrap();
    check(&engine, &mut rt, &mix, dry, 0.0);
    mix.tracks[0].solo = false;
    mix.tracks[5].solo = true;
    push_channel(&engine, &mix.tracks[0]);
    push_channel(&engine, &mix.tracks[5]);
    check(&engine, &mut rt, &mix, dry, 0.0);
    // Adding the return should let its send through once, not duplicate dry.
    mix.tracks[4].solo = true;
    push_channel(&engine, &mix.tracks[4]);
    check(&engine, &mut rt, &mix, dry + wet, 0.0);
    mix.tracks[3].mute = true;
    push_channel(&engine, &mix.tracks[3]);
    check(&engine, &mut rt, &mix, wet, 0.0);
    mix.tracks[3].mute = false;
    mix.tracks[5].solo = false;
    push_channel(&engine, &mix.tracks[3]);
    push_channel(&engine, &mix.tracks[5]);
    check(&engine, &mut rt, &mix, wet, 0.0);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_shared_submix_does_not_admit_siblings_just_because_its_send_is_soloed() {
    let dir = temp_path("solo-shared");
    let (engine, mut rt) = harness(&dir);
    let mut mix = pair(&dir);
    mix.tracks[0].output_bus_index = Some(3);
    mix.tracks[1].output_bus_index = Some(3);
    mix.tracks[3].output_bus_index = Some(2);
    mix.tracks[3].sends = vec![send(4, true)];
    mix.tracks[4].solo = true;
    let wet = P * P * db_to_lin(-6.0);
    let dry = P * P * P;
    engine.sync_session(mix.clone()).unwrap();
    check(&engine, &mut rt, &mix, 0.25 * wet, 0.5 * wet);
    // Source Solo also opens the dry bus. Its other input must not leak.
    mix.tracks[0].solo = true;
    push_channel(&engine, &mix.tracks[0]);
    check(&engine, &mut rt, &mix, 0.25 * (dry + wet), 0.0);
    // Selecting the actual output bus asks for the entire submix again.
    mix.tracks[2].solo = true;
    push_channel(&engine, &mix.tracks[2]);
    check(
        &engine,
        &mut rt,
        &mix,
        0.25 * (dry + wet),
        0.5 * (dry + wet),
    );
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn vca_mute_blocks_member_feeds_but_moving_the_fader_preserves_pre_fader_sends() {
    let dir = temp_path("solo-vca-mute");
    let (engine, mut rt) = harness(&dir);
    let mut mix = pair(&dir);
    mix.tracks[0].sends = vec![send(3, true)];
    mix.tracks[1].sends = vec![send(3, true)];
    mix.tracks[3].solo = true;
    mix.tracks[5].fader_db = -60.0;
    let wet = db_to_lin(-6.0) * P;
    engine.sync_session(mix.clone()).unwrap();
    check(&engine, &mut rt, &mix, 0.25 * wet, 0.5 * wet);
    mix.tracks[5].mute = true;
    push_channel(&engine, &mix.tracks[5]);
    check(&engine, &mut rt, &mix, 0.0, 0.5 * wet);
    mix.tracks[5].solo = true;
    push_channel(&engine, &mix.tracks[5]);
    check(&engine, &mut rt, &mix, 0.0, 0.5 * wet);
    mix.tracks[1].group_id = Some("A".into());
    engine.sync_session(mix.clone()).unwrap();
    check(&engine, &mut rt, &mix, 0.0, 0.0);
    mix.tracks[5].mute = false;
    mix.tracks[5].fader_db = 0.0;
    mix.tracks[3].solo = false;
    push_channel(&engine, &mix.tracks[5]);
    push_channel(&engine, &mix.tracks[3]);
    check(&engine, &mut rt, &mix, 0.25 * P, 0.5 * P);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn vca_mute_holds_across_solo_changes_and_preserves_unmuted_prefader_audio() {
    let dir = temp_path("vca-mute-no-solo");
    let (engine, mut rt) = harness(&dir);
    let mut mix = pair(&dir);
    mix.tracks[0].sends = vec![send(3, true)];
    mix.tracks[1].sends = vec![send(3, true)];
    mix.tracks[5].fader_db = -72.0;
    let wet = db_to_lin(-6.0) * P;
    let quiet_l = 0.25 * (wet + db_to_lin(-72.0) * P);
    let unaffected_r = 0.5 * (wet + P);
    engine.sync_session(mix.clone()).unwrap();
    check(&engine, &mut rt, &mix, quiet_l, unaffected_r);

    // Only explicit mute, not the fader, should silence the member's pre-fader send.
    mix.tracks[5].mute = true;
    push_channel(&engine, &mix.tracks[5]);
    check(&engine, &mut rt, &mix, 0.0, unaffected_r);

    // Switching Solo on and back off must never reopen a muted group feed.
    mix.tracks[3].solo = true;
    push_channel(&engine, &mix.tracks[3]);
    check(&engine, &mut rt, &mix, 0.0, 0.5 * wet);
    mix.tracks[3].solo = false;
    push_channel(&engine, &mix.tracks[3]);
    check(&engine, &mut rt, &mix, 0.0, unaffected_r);

    mix.tracks[5].mute = false;
    push_channel(&engine, &mix.tracks[5]);
    check(&engine, &mut rt, &mix, quiet_l, unaffected_r);
    std::fs::remove_dir_all(dir).unwrap();
}
