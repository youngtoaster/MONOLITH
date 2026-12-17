//! Generated 48 kHz WAVs through the actual callback and offline master.
use super::*;
use crate::dsp::plugins::StockPluginKind;

const FRAMES: usize = 12_288;
const DUR: f64 = FRAMES as f64 / 24_000.0;

fn tone(path: &Path, frequency: f32, left: f32, right: f32) {
    let mut wav = hound::WavWriter::create(path, hound::WavSpec {
        channels: 2, sample_rate: SR, bits_per_sample: 32, sample_format: hound::SampleFormat::Float,
    }).unwrap();
    for i in 0..FRAMES {
        let x = (i as f32 * frequency * std::f32::consts::TAU / SR as f32).sin();
        wav.write_sample(x * left).unwrap();
        wav.write_sample(x * right).unwrap();
    }
    wav.finalize().unwrap();
}

fn effect(id: &str, kind: StockPluginKind, source: Option<usize>, params: serde_json::Value) -> PluginSlotConfig {
    PluginSlotConfig {
        id: id.into(), kind, mode: ProcessingMode::Stereo, sidechain_track_index: source,
        bypass: false, params: serde_json::from_value(params).unwrap(), eq_bands: vec![], external: None,
    }
}

fn fixture(dir: &Path, source: Option<usize>) -> MixSessionSyncPayload {
    let mut mix = session(dir, false, false);
    let mut lead = channel(0, "audio", "lead", None);
    lead.pan = -1.0;
    lead.inserts.push(effect("duck", StockPluginKind::GlueComp, source, serde_json::json!({
        "thresholdDb": -30, "ratio": 10, "attackMs": 1, "releaseMs": 30, "kneeDb": 0,
        "mixPct": 100, "scHpfHz": 20
    })));
    // This source is heard only through the Aux, but can be selected
    // directly as the ordinary pre-insert key for an exact comparison.
    let mut key = channel(1, "audio", "key", None);
    key.fader_db = -150.0;
    key.sends.push(EngineSendSpec { target_bus_index: 2, level_db: 0.0, pre_fader: true, enabled: true });
    let mut bus = channel(2, "aux", "bus", None);
    bus.pan = 1.0;
    mix.tracks = vec![lead, key, bus, channel(3, "master", "master", None)];
    mix.regions[0].track_index = 0;
    mix.regions[0].duration_beats = DUR;
    mix.regions[0].wav_path = Some("lead.wav".into());
    let mut key_region = mix.regions[0].clone();
    key_region.id = "key".into();
    key_region.track_index = 1;
    key_region.wav_path = Some("key.wav".into());
    mix.regions.push(key_region);
    mix
}

fn render(mix: MixSessionSyncPayload) -> Vec<(f32, f32)> {
    let (native, mut callback) = test_engine();
    native.sync_session(mix.clone()).unwrap();
    native.send(EngineCommand::Play);
    let rendered = render_and_export(&native, bounce(mix)).unwrap();
    let wav = decode_audio_file(Path::new(&rendered.files[0]), SR).unwrap();
    let mut output = Vec::new();
    for frames in [64, 257, 512, 37].into_iter().cycle() {
        let frames = frames.min(FRAMES - output.len());
        if frames == 0 { break; }
        let mut block = vec![0.0; frames * 2];
        callback.process_interleaved(&mut block, 2, true);
        output.extend(block.chunks_exact(2).map(|x| (x[0], x[1])));
    }
    assert!(wav.left.len() >= FRAMES);
    for (i, (&l, &r)) in wav.left.iter().zip(&wav.right).take(FRAMES).enumerate() {
        let (monitor_l, monitor_r) = output[i];
        assert!((monitor_l - l).abs() <= 1e-7 && (monitor_r - r).abs() <= 1e-7,
            "live/offline diverged at {i}: {monitor_l} {monitor_r} vs {l} {r}");
    }
    output
}

fn rms(pcm: &[(f32, f32)], left: bool) -> f32 {
    (pcm[4096..8192].iter().map(|s| if left { s.0 * s.0 } else { s.1 * s.1 }).sum::<f32>() / 4096.0).sqrt()
}

#[test]
fn a_send_fed_aux_is_a_current_pre_insert_key_in_monitor_and_export() {
    let dir = fixture_dir("aux-sidechain");
    let mut bypass = fixture(&dir, None);
    bypass.tracks[0].inserts[0].bypass = true;
    let dry = render(bypass);
    let direct = render(fixture(&dir, Some(1)));
    let aux = render(fixture(&dir, Some(2)));
    eprintln!("RMS dry L/R = {:.9}/{:.9}; direct L/R = {:.9}/{:.9}; Aux L/R = {:.9}/{:.9}",
        rms(&dry, true), rms(&dry, false), rms(&direct, true), rms(&direct, false), rms(&aux, true), rms(&aux, false));
    std::fs::remove_dir_all(dir).unwrap();
    assert!(rms(&direct, true) < rms(&dry, true) / 4.0);
    assert!(aux == direct, "gain reduction should use the actual Aux input");
}

fn fixture_dir(label: &str) -> PathBuf {
    let dir = temp_path(label);
    std::fs::create_dir(&dir).unwrap();
    tone(&dir.join("lead.wav"), 431.0, 0.2, 0.0);
    tone(&dir.join("key.wav"), 1490.0, 0.0, 0.3);
    dir
}

fn reordered(mut mix: MixSessionSyncPayload, order: &[usize]) -> MixSessionSyncPayload {
    let index = |old| order.iter().position(|&i| i == old).unwrap();
    mix.tracks = order.iter().map(|&i| {
        let mut track = mix.tracks[i].clone();
        track.index = index(i);
        track.output_bus_index = track.output_bus_index.map(index);
        for send in &mut track.sends { send.target_bus_index = index(send.target_bus_index); }
        for insert in &mut track.inserts {
            insert.sidechain_track_index = insert.sidechain_track_index.map(index);
        }
        track
    }).collect();
    for region in &mut mix.regions { region.track_index = index(region.track_index); }
    mix
}

fn assert_pcm(left: &[(f32, f32)], right: &[(f32, f32)]) {
    assert_eq!(left.len(), right.len());
    let error = left.iter().zip(right)
        .map(|(a, b)| (a.0 - b.0).abs().max((a.1 - b.1).abs()))
        .fold(0.0, f32::max);
    assert!(error <= 2.0e-7, "PCM mismatch {error}");
}

#[test]
fn nested_returns_use_the_completed_input_but_not_its_own_trim_insert_or_fader() {
    let dir = fixture_dir("aux-key-nesting");
    let mut mix = fixture(&dir, Some(2));
    mix.tracks[1].sends[0].target_bus_index = 4;
    let gain_db = -6.0;
    let mut source = hound::WavReader::open(dir.join("key.wav")).unwrap();
    let mut attenuated = hound::WavWriter::create(dir.join("attenuated-key.wav"), source.spec()).unwrap();
    let gain = 10.0_f32.powf(gain_db / 20.0);
    for raw in source.samples::<f32>() {
        attenuated.write_sample(raw.unwrap() * gain).unwrap();
    }
    attenuated.finalize().unwrap();
    let mut upstream = channel(4, "aux", "upstream", Some(2));
    upstream.pan = 1.0;
    upstream.inserts.push(effect("upstream-gain", StockPluginKind::Gain, None,
        serde_json::json!({ "gainDb": gain_db })));
    mix.tracks.push(upstream);

    let linked = render(mix.clone());
    let mut dry = mix.clone();
    dry.tracks[0].inserts[0].bypass = true;
    let dry = render(dry);
    let mut adjusted = fixture(&dir, Some(1));
    adjusted.regions[1].wav_path = Some("attenuated-key.wav".into());
    let adjusted = render(adjusted);
    assert_pcm(&adjusted, &linked);
    assert!(rms(&linked, true) < rms(&dry, true) / 3.0);

    // The downstream Aux is both an audible return and an external key:
    // changing its effects, trim and mute silences output, not its input tap.
    mix.tracks[2].trim_db = -18.0;
    mix.tracks[2].fader_db = -24.0;
    mix.tracks[2].mute = true;
    mix.tracks[2].inserts.push(effect("downstream-gain", StockPluginKind::Gain, None,
        serde_json::json!({ "gainDb": -24 })));
    let muted = render(mix.clone());
    assert!(muted.iter().zip(&linked).all(|(a,b)| (a.0 - b.0).abs() < 1e-7 && a.1.abs() < 1e-7));
    assert_pcm(&render(reordered(mix.clone(), &[2, 0, 4, 3, 1])), &muted);

    // The same nested input can arrive on a send even with its upstream
    // return fader closed. The selector must follow that route, too.
    mix.tracks[4].output_bus_index = None;
    mix.tracks[4].fader_db = -150.0;
    mix.tracks[4].sends.push(EngineSendSpec { target_bus_index: 2, level_db: 0.0, pre_fader: true, enabled: true });
    let sent = render(reordered(mix.clone(), &[2, 3, 4, 1, 0]));
    assert_pcm(&sent, &muted);
    mix.tracks[4].sends[0].enabled = false;
    let disconnected = render(mix);
    eprintln!("nested L/R {:.9}/{:.9}, muted same tap {:.9}/{:.9}, disabled send {:.9}/{:.9}",
        rms(&linked, true), rms(&linked, false), rms(&muted, true), rms(&muted, false),
        rms(&disconnected, true), rms(&disconnected, false));
    assert!((rms(&disconnected, true) - rms(&dry, true)).abs() < 1e-7);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_real_key_cycle_keeps_that_detector_silent_without_changing_other_keys() {
    let dir = fixture_dir("aux-key-feedback");
    let mut mix = fixture(&dir, Some(2));
    // Lead's processed signal would return to its own compressor's key.
    mix.tracks[0].sends.push(EngineSendSpec { target_bus_index: 2, level_db: -12.0, pre_fader: true, enabled: true });
    let mut safe = channel(4, "audio", "safe", None);
    safe.pan = -1.0;
    let mut plugin = mix.tracks[0].inserts[0].clone();
    plugin.id = "safe-detector".into();
    safe.inserts.push(plugin);
    mix.tracks.extend([safe, channel(5, "audio", "silent", None)]);
    let mut extra = mix.regions[0].clone();
    extra.id = "safe-voice".into();
    extra.track_index = 4;
    mix.regions.push(extra);
    let actual = render(mix.clone());

    // A control sends the exact same signal into the Aux, but explicitly
    // chooses an ordinary silent key for the looping consumer.
    let mut control = mix.clone();
    control.tracks[0].inserts[0].sidechain_track_index = Some(5);
    assert_pcm(&actual, &render(control));
    assert_pcm(&actual, &render(reordered(mix.clone(), &[2, 4, 1, 3, 5, 0])));
    mix.tracks[4].inserts[0].bypass = true;
    let dry = render(mix);
    assert!(rms(&actual, true) < rms(&dry, true) * 0.65);
    assert!((rms(&actual, false) - rms(&dry, false)).abs() < 1e-7);
    eprintln!("known loop left {:.9}, both detectors dry {:.9}; valid-shared Aux key still works",
        rms(&actual, true), rms(&dry, true));
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn reciprocal_keys_are_valid_when_the_two_aux_inputs_are_independent() {
    let dir = fixture_dir("reciprocal-aux-key");
    let mut mix = fixture(&dir, Some(2));
    mix.tracks[0].output_bus_index = Some(4);
    let mut lead_aux = channel(4, "aux", "lead-aux", None);
    lead_aux.pan = -1.0;
    lead_aux.inserts = std::mem::take(&mut mix.tracks[0].inserts);
    let mut other = lead_aux.inserts[0].clone();
    other.id = "other-duck".into();
    other.sidechain_track_index = Some(4);
    mix.tracks[2].inserts.push(other);
    mix.tracks.push(lead_aux);
    let actual = render(mix.clone());
    assert_pcm(&actual, &render(reordered(mix.clone(), &[4, 2, 0, 3, 1])));
    mix.tracks[4].inserts[0].sidechain_track_index = Some(1);
    mix.tracks[2].inserts[0].sidechain_track_index = Some(0);
    let direct = render(mix);
    assert_pcm(&actual, &direct);
    assert!(rms(&actual, true) < 0.03 && rms(&actual, false) < 0.06);
    eprintln!("reciprocal independent-key L/R {:.9}/{:.9}", rms(&actual, true), rms(&actual, false));
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn aux_detection_does_not_open_a_hidden_solo_path_and_renders_track_stems() {
    let dir = fixture_dir("solo-aux-key");
    let mut mix = fixture(&dir, Some(2));
    let mixed = render(mix.clone());
    let (native, _) = test_engine();
    let mut request = bounce(mix.clone());
    request.scope = ExportScope::TrackStems;
    request.base_name = "track-stems".into();
    let printed = render_and_export(&native, request).unwrap();
    assert_eq!(printed.files.len(), 2);
    let lead = printed.files.iter().find(|p| Path::new(p).file_name()
        .is_some_and(|n| n.to_string_lossy().contains("lead"))).unwrap();
    let lead = decode_audio_file(Path::new(&lead), SR).unwrap();
    assert!(mixed.iter().zip(&lead.left).all(|(a, &b)| (a.0 - b).abs() < 1e-7));
    assert!(lead.right.iter().all(|&r| r.abs() < 1e-7));

    mix.tracks[0].solo = true;
    let solo_lead = render(mix.clone());
    assert!(rms(&solo_lead, true) > 0.13 && rms(&solo_lead, false) < 1e-7);
    mix.tracks[0].solo = false;
    mix.tracks[2].solo = true;
    let solo_return = render(mix);
    assert!(rms(&solo_return, true) < 1e-7 && rms(&solo_return, false) > 0.20);
    eprintln!("Track stem L {:.9}, solo lead L/R {:.9}/{:.9}, solo return L/R {:.9}/{:.9}",
        rms(&mixed, true), rms(&solo_lead, true), rms(&solo_lead, false), rms(&solo_return, true), rms(&solo_return, false));
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn two_audio_feeders_cannot_create_a_delayed_sidechain_loop_after_reorder() {
    let dir = fixture_dir("crossed-aux-feedback");
    let mut mix = fixture(&dir, Some(2));
    mix.tracks[0].sends.push(EngineSendSpec { target_bus_index: 4, level_db: 0.0, pre_fader: true, enabled: true });
    let mut second = mix.tracks[0].inserts[0].clone();
    second.id = "crossed-other".into();
    second.sidechain_track_index = Some(4);
    mix.tracks[1].inserts.push(second);
    mix.tracks.push(channel(4, "aux", "other-bus", None));
    mix.tracks.push(channel(5, "audio", "silent", None));
    let blocked = render(mix.clone());
    assert_pcm(&blocked, &render(reordered(mix.clone(), &[4, 1, 5, 0, 2, 3])));
    for track in &mut mix.tracks[..2] {
        track.inserts[0].sidechain_track_index = Some(5);
    }
    assert_pcm(&blocked, &render(mix));
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn master_key_and_bus_stems_use_the_same_aux_tap() {
    let dir = fixture_dir("master-aux-key");
    let mut mix = fixture(&dir, Some(2));
    let mut plugin = mix.tracks[0].inserts[0].clone();
    plugin.id = "master-detector".into();
    mix.tracks[3].inserts.push(plugin);
    let expected = render(mix.clone());
    let mut direct = mix.clone();
    direct.tracks[3].inserts[0].sidechain_track_index = Some(1);
    assert_pcm(&expected, &render(direct));
    let (native, _) = test_engine();
    let mut request = bounce(mix);
    request.scope = ExportScope::BusStems;
    request.base_name = "bus-stems".into();
    let result = render_and_export(&native, request).unwrap();
    assert_eq!(result.files.len(), 2);
    let master = result.files.iter().map(|p| Path::new(p)).find(|p|
        p.file_name().is_some_and(|n| n.to_string_lossy().to_lowercase().contains("master"))).unwrap();
    let audio = decode_audio_file(master, SR).unwrap();
    assert!(expected.iter().zip(audio.left.iter().zip(&audio.right)).all(|(a, (&l, &r))|
        (a.0 - l).abs() < 1e-7 && (a.1 - r).abs() < 1e-7));
    std::fs::remove_dir_all(dir).unwrap();
}
