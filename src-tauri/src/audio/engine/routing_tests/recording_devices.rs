//! The same recording command, callback and WAV writer used by the app, with
//! a controllable supervisor instead of live WASAPI hardware.
use super::*;

fn settings() -> AudioDeviceConfig {
    AudioDeviceConfig {
        input_device: "Microphone".into(),
        output_device: "Monitors".into(),
        ..AudioDeviceConfig::default()
    }
}

fn inventory(cfg: &AudioDeviceConfig) -> AudioDeviceInventory {
    AudioDeviceInventory {
        output_devices: vec![cfg.output_device.clone()],
        input_devices: vec![cfg.input_device.clone()],
        selected_output: cfg.output_device.clone(),
        active_output: cfg.output_device.clone(),
        active_input: cfg.input_device.clone(),
        sample_rate: cfg.sample_rate,
        buffer_size: cfg.buffer_size,
        stream_active: true,
    }
}

fn remember(path: &Path, cfg: &AudioDeviceConfig) {
    std::fs::write(path, serde_json::to_vec(cfg).unwrap()).unwrap();
}

#[test]
fn take_keeps_devices_prefs_and_pcm_through_count_in_and_finalization() {
    let root = temp_path("recording-device-guard");
    std::fs::create_dir(&root).unwrap();
    let prefs = root.join("settings.json");
    let original = settings();
    remember(&prefs, &original);
    let before = std::fs::read(&prefs).unwrap();
    let (mut engine, mut rt) = test_engine();
    let (give, receive) = bounded(4);
    engine.supervisor_tx = give;
    let sample_rate = engine.active_sr.clone();
    let calls = Arc::new(AtomicU32::new(0));
    let accepted = Arc::clone(&calls);
    let supervisor = thread::spawn(move || {
        let mut cfg = original;
        while let Ok(message) = receive.recv() {
            match message {
                SupervisorCmd::Configure(next, reply) => {
                    cfg = next;
                    sample_rate.store(cfg.sample_rate, Ordering::Relaxed);
                    accepted.fetch_add(1, Ordering::Relaxed);
                    reply.send(inventory(&cfg)).unwrap();
                }
                SupervisorCmd::Query(reply) => reply.send(inventory(&cfg)).unwrap(),
                SupervisorCmd::Shutdown(reply) => {
                    reply.send(()).unwrap();
                    break;
                }
            }
        }
    });
    let mut next = settings();
    next.sample_rate = 96_000;
    next.input_device = "Other input".into();
    next.output_device = "Other output".into();
    let change = || engine.apply_audio_config(next.clone(), |cfg| remember(&prefs, cfg));
    let wav_rel = engine.start_recording_take(&root, true, 1).unwrap();
    let mut block = [0.0; 1024];
    rt.process_interleaved(&mut block, 2, true);
    assert!(rt.count_in_samples_left > 0);
    assert!(change().unwrap_err().contains("Stop recording"));
    assert_eq!(std::fs::read(&prefs).unwrap(), before);
    assert_eq!(engine.current_sample_rate(), SR);
    while rt.count_in_samples_left > 0 {
        rt.process_interleaved(&mut block, 2, true);
    }

    let (mut live, readable) = HeapRb::<f32>::new(8_192).split();
    *rt.input_rx.lock().unwrap() = Some(readable);
    rt.input_sr.store(SR, Ordering::Relaxed);
    for _ in 0..4 {
        for _ in 0..512 {
            live.try_push(0.25).unwrap();
            live.try_push(-0.125).unwrap();
        }
        rt.process_interleaved(&mut block, 2, true);
    }
    assert_eq!(rt.recorded_samples, 2048);
    assert!(change().unwrap_err().contains("Stop recording"));
    assert_eq!(std::fs::read(&prefs).unwrap(), before);

    let gate = engine.active_recorder.lock().unwrap().as_ref().unwrap().gate.clone();
    let last_block = gate.begin_write().unwrap();
    let result = thread::scope(|scope| {
        let stopping = scope.spawn(|| engine.finish_recording_take(&root, &wav_rel, Duration::from_secs(2)).unwrap());
        let deadline = Instant::now() + Duration::from_secs(1);
        while !gate.is_closed() {
            assert!(Instant::now() < deadline);
            thread::yield_now();
        }
        assert!(change().unwrap_err().contains("Let the current setup or take finish"));
        assert_eq!(std::fs::read(&prefs).unwrap(), before);
        assert!(matches!(engine.stop_recording_take(&root, &wav_rel).unwrap(), Some(StopRecordingResult::Pending { pending: true })));
        drop(last_block);
        let Some(StopRecordingResult::Complete(result)) = stopping.join().unwrap() else {
            panic!("the sealed take was not finalized");
        };
        result
    });
    rt.process_interleaved(&mut block, 2, true);
    assert!(!rt.recording && rt.record_tx.is_none());
    assert_eq!(result.wav_relative_path, wav_rel);
    assert!((result.duration_seconds - 2048.0 / f64::from(SR)).abs() < 1e-12);
    let mut wav = hound::WavReader::open(root.join(wav_rel)).unwrap();
    assert_eq!((wav.spec().sample_rate, wav.spec().channels, wav.spec().bits_per_sample, wav.duration()), (SR, 2, 24, 2048));
    let captured = wav.samples::<i32>().map(Result::unwrap).collect::<Vec<_>>();
    assert!(captured.chunks_exact(2).all(|lr| lr[0] > 2_000_000 && lr[1] < -1_000_000));
    drop(wav);
    assert_eq!(calls.load(Ordering::Relaxed), 0);
    assert_eq!((engine.current_sample_rate(), std::fs::read(&prefs).unwrap()), (SR, before));

    // A user can explicitly retry once the take is safe. Nothing replayed before this.
    let after = change().unwrap();
    assert_eq!((after.sample_rate, after.active_input, after.active_output),
        (96_000, "Other input".into(), "Other output".into()));
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    let saved: AudioDeviceConfig = serde_json::from_slice(&std::fs::read(&prefs).unwrap()).unwrap();
    assert_eq!((saved.sample_rate, saved.input_device, saved.output_device),
        (96_000, "Other input".into(), "Other output".into()));
    engine.shutdown();
    supervisor.join().unwrap();
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn recording_request_cannot_arm_against_a_pending_device_ack() {
    let root = temp_path("simultaneous-device-change");
    let (mut engine, _rt) = test_engine();
    let (give, receive) = bounded(4);
    engine.supervisor_tx = give;
    let (started, wait_started) = bounded(1);
    let (release, held) = bounded(1);
    let rate = engine.active_sr.clone();
    let supervisor = thread::spawn(move || {
        let SupervisorCmd::Configure(cfg, reply) = receive.recv().unwrap() else {
            panic!("record queried the devices during an unacknowledged change");
        };
        started.send(()).unwrap();
        held.recv_timeout(Duration::from_secs(2)).unwrap();
        rate.store(cfg.sample_rate, Ordering::Relaxed);
        reply.send(inventory(&cfg)).unwrap();
    });
    let mut next = settings();
    next.sample_rate = 96_000;
    thread::scope(|scope| {
        let pending = scope.spawn(|| engine.apply_audio_config(next, |_| {}).unwrap());
        wait_started.recv_timeout(Duration::from_secs(1)).unwrap();
        assert!(engine.start_recording_take(&root, false, 4).unwrap_err().contains("press Record again"));
        assert!(!root.exists());
        release.send(()).unwrap();
        assert_eq!(pending.join().unwrap().sample_rate, 96_000);
    });
    supervisor.join().unwrap();
}

fn armed_without_hardware(label: &str) -> (PathBuf, AudioEngineHandle, RtProcessor, String) {
    let root = temp_path(label);
    let (mut engine, mut rt) = test_engine();
    let (commands, queued) = bounded(1024);
    engine.cmd_tx = commands;
    rt.cmd_rx = queued;
    let wav = AudioEngineHandle::arm_recording(
        &mut engine.active_recorder.lock().unwrap(), &engine.cmd_tx, &root, SR, 0.0,
    ).unwrap();
    rt.process_interleaved(&mut [0.0; 512], 2, true);
    assert!(rt.recording);
    (root, engine, rt, wav)
}

#[test]
fn saturated_transport_and_stalled_callback_cannot_replay_or_truncate_stop() {
    let (root, engine, mut rt, wav) = armed_without_hardware("stop-fence-full-queue");
    let prior = root.join("audio/known-good.wav");
    std::fs::write(&prior, b"prior recording").unwrap();
    let gate = engine.active_recorder.lock().unwrap().as_ref().unwrap().gate.clone();
    {
        let _lease = gate.begin_write().unwrap();
        for _ in 0..513 { push_stereo(rt.record_tx.as_mut().unwrap(), 0.25, -0.125); }
    }
    // No callback progress from here until after native Stop returns.
    while !engine.cmd_tx.is_full() {
        engine.cmd_tx.try_send(EngineCommand::SetMetronome(false)).unwrap();
    }
    let started = Instant::now();
    let Some(StopRecordingResult::Complete(take)) = engine.stop_recording_take(&root, &wav).unwrap() else {
        panic!("Stop depended on queue space or a device callback");
    };
    assert!(started.elapsed() < Duration::from_secs(2));
    assert_eq!(engine.cmd_tx.len(), 1024);
    assert_eq!(take.wav_relative_path, wav);
    let file = hound::WavReader::open(root.join(&wav)).unwrap();
    assert_eq!((file.spec().sample_rate, file.spec().bits_per_sample, file.duration()), (SR, 24, 769));
    let pcm = file.into_samples::<i32>().map(Result::unwrap).collect::<Vec<_>>();
    assert!(pcm[512..].chunks_exact(2).all(|lr| lr == [2_097_151, -1_048_575]));
    assert!(gate.begin_write().is_none());
    assert!(engine.check_audio_config_idle().is_ok());
    let committed = std::fs::read(root.join(&wav)).unwrap();
    rt.process_interleaved(&mut [0.0; 512], 2, true);
    assert!(!rt.playing && !rt.recording && rt.record_tx.is_none());
    assert_eq!(std::fs::read(root.join(&wav)).unwrap(), committed);
    assert_eq!(std::fs::read(prior).unwrap(), b"prior recording");
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn a_partly_written_block_keeps_the_original_take_owned_until_safe_retry() {
    let (root, engine, mut rt, wav) = armed_without_hardware("stop-fence-retry");
    let gate = engine.active_recorder.lock().unwrap().as_ref().unwrap().gate.clone();
    let writer = gate.begin_write().unwrap();
    assert!(engine.stop_recording_take(&root, "audio/not-this-take.wav").is_err());
    assert!(!gate.is_closed());
    let started = Instant::now();
    let response = engine.finish_recording_take(&root, &wav, Duration::from_millis(5)).unwrap();
    assert!(matches!(response, Some(StopRecordingResult::Pending { pending: true })));
    assert!(started.elapsed() < Duration::from_secs(2));
    assert!(engine.check_audio_config_idle().is_err());
    assert!(gate.begin_write().is_none());
    assert!(root.join(&wav).exists());
    assert_eq!(std::fs::read_dir(root.join("peaks")).unwrap().count(), 0);

    // The original block was already producing before Stop. Finish that
    // entire block before the original writer can drain and seal the WAV.
    for _ in 0..61 { push_stereo(rt.record_tx.as_mut().unwrap(), 0.5, -0.25); }
    drop(writer);
    let Some(StopRecordingResult::Complete(take)) = engine.stop_recording_take(&root, &wav).unwrap() else {
        panic!("retained take did not finalize on retry");
    };
    assert_eq!(take.wav_relative_path, wav);
    let reader = hound::WavReader::open(root.join(&wav)).unwrap();
    assert_eq!(reader.duration(), 317);
    let pcm = reader.into_samples::<i32>().map(Result::unwrap).collect::<Vec<_>>();
    assert!(pcm[512..].chunks_exact(2).all(|lr| lr == [4_194_303, -2_097_151]));
    let bytes = std::fs::read(root.join(&wav)).unwrap();
    assert!(engine.stop_recording_take(&root, &wav).unwrap().is_none());
    assert_eq!(std::fs::read(root.join(&wav)).unwrap(), bytes);
    rt.process_interleaved(&mut [0.0; 512], 2, true);
    assert!(!rt.recording && rt.record_tx.is_none());
    assert!(engine.check_audio_config_idle().is_ok());
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn a_queued_old_arm_and_stale_stop_cannot_touch_a_later_take() {
    let root = temp_path("stop-fence-old-arm");
    let first = root.join("first");
    let second = root.join("second");
    let (engine, mut rt) = test_engine();
    let arm = |dir: &Path| AudioEngineHandle::arm_recording(
        &mut engine.active_recorder.lock().unwrap(), &engine.cmd_tx, dir, SR, 0.0,
    ).unwrap();
    let old_wav = arm(&first);
    let old_gate = engine.active_recorder.lock().unwrap().as_ref().unwrap().gate.clone();
    // No callback has seen Start; stopping an empty take still seals it.
    assert!(!matches!(engine.stop_recording_take(&first, &old_wav),
        Ok(Some(StopRecordingResult::Pending { .. }))));
    assert!(old_gate.is_closed());
    let old_bytes = std::fs::read(first.join(&old_wav)).unwrap();
    let new_wav = arm(&second);
    let new_gate = engine.active_recorder.lock().unwrap().as_ref().unwrap().gate.clone();
    assert!(engine.stop_recording_take(&first, &old_wav).is_err());
    assert!(!new_gate.is_closed());

    rt.process_interleaved(&mut [0.0; 512], 2, true);
    assert!(rt.playing && rt.recording);
    assert!(Arc::ptr_eq(rt.record_gate.as_ref().unwrap(), &new_gate));
    {
        let _lease = new_gate.begin_write().unwrap();
        push_stereo(rt.record_tx.as_mut().unwrap(), 0.5, -0.25);
    }
    let Some(StopRecordingResult::Complete(_)) = engine.stop_recording_take(&second, &new_wav).unwrap() else {
        panic!("new take was not finalizable after the stale commands");
    };
    let newer = hound::WavReader::open(second.join(&new_wav)).unwrap();
    assert_eq!(newer.duration(), 257);
    assert_eq!(&newer.into_samples::<i32>().map(Result::unwrap).collect::<Vec<_>>()[512..],
        &[4_194_303, -2_097_151]);
    assert_eq!(std::fs::read(first.join(&old_wav)).unwrap(), old_bytes);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn first_pcm_position_survives_count_in_loop_wrap_and_a_pending_stop() {
    let root = temp_path("capture-position");
    let (engine, mut rt) = test_engine();
    let mut stereo = [0.0; 512];
    engine.send(EngineCommand::SetBpm(120.0));
    engine.send(EngineCommand::SetLowLatency(true));
    engine.send(EngineCommand::SeekBeats(8.0)); // Last renderer playhead at Record request.
    engine.send(EngineCommand::Play);
    for _ in 0..140 {
        rt.process_interleaved(&mut stereo, 2, true);
    }
    rt.process_interleaved(&mut stereo[..320], 2, true);
    assert_eq!(rt.playhead_samples, 228_000); // Native advanced 36,000 frames = 1.5 beats.
    engine.send(EngineCommand::SetLoop { enabled: true, start_beat: 8.0, end_beat: 9.51 });
    let wav = AudioEngineHandle::arm_recording(
        &mut engine.active_recorder.lock().unwrap(), &engine.cmd_tx, &root, SR, 1.0,
    ).unwrap();
    let gate = engine.active_recorder.lock().unwrap().as_ref().unwrap().gate.clone();
    rt.process_interleaved(&mut stereo, 2, true);
    assert!(rt.count_in_samples_left > 0);
    assert_eq!(gate.capture_start_beat(), None);
    while rt.count_in_samples_left > 0 {
        rt.process_interleaved(&mut stereo, 2, true);
    }
    assert_eq!(rt.playhead_samples, 228_000);
    assert_eq!(gate.capture_start_beat(), None);
    let (mut mic, receiver) = HeapRb::<f32>::new(1024).split();
    *rt.input_rx.lock().unwrap() = Some(receiver);
    rt.input_sr.store(SR, Ordering::Relaxed);
    for frame in 0..256 {
        // Synthetic 500 Hz square tone, with a level change at the loop seam.
        let level = if frame < 240 { 0.25 } else { 0.5 };
        let sign = if frame % 96 < 48 { 1.0 } else { -1.0 };
        push_stereo(&mut mic, level * sign, -0.125 * sign);
    }
    rt.process_interleaved(&mut stereo, 2, true);
    assert_eq!(rt.playhead_samples, 192_016); // 240 samples to loop end, then 16 after wrap.
    assert_eq!(gate.capture_start_beat(), Some(9.5));

    let outstanding = gate.begin_write().unwrap();
    assert!(matches!(engine.finish_recording_take(&root, &wav, Duration::from_millis(2)).unwrap(),
        Some(StopRecordingResult::Pending { pending: true })));
    assert!(gate.is_closed() && gate.begin_write().is_none());
    drop(outstanding);
    let Some(StopRecordingResult::Complete(take)) = engine.stop_recording_take(&root, &wav).unwrap() else {
        panic!("the admitted PCM did not finish on retry");
    };
    assert_eq!(take.capture_start_beat, Some(9.5));
    assert_eq!(take.duration_seconds, 256.0 / f64::from(SR));
    let path = root.join(&wav);
    let file = hound::WavReader::open(&path).unwrap();
    assert_eq!((file.spec().bits_per_sample, file.spec().sample_rate, file.duration()), (24, SR, 256));
    let pcm = file.into_samples::<i32>().map(Result::unwrap).collect::<Vec<_>>();
    for (frame, pair) in pcm.chunks_exact(2).enumerate() {
        let peak = if frame < 240 { 2_097_151 } else { 4_194_303 };
        let sign = if frame % 96 < 48 { 1 } else { -1 };
        assert_eq!(pair, [peak * sign, -1_048_575 * sign]);
    }
    let saved = std::fs::read(&path).unwrap();
    assert!(engine.stop_recording_take(&root, &wav).unwrap().is_none());
    assert_eq!(std::fs::read(&path).unwrap(), saved);
    eprintln!("request=8.0 first_pcm=9.5 stop_after_wrap=8.000666667 receipt={}", serde_json::to_string(&take).unwrap());

    // With no count-in and low-latency monitoring off, a later take has a
    // new onset and another stale Stop cannot supply the first take's beat.
    engine.send(EngineCommand::SetLoop { enabled: false, start_beat: 0.0, end_beat: 16.0 });
    engine.send(EngineCommand::SetLowLatency(false));
    engine.send(EngineCommand::SeekBeats(5.25));
    let next = root.join("second-take");
    let next_wav = AudioEngineHandle::arm_recording(
        &mut engine.active_recorder.lock().unwrap(), &engine.cmd_tx, &next, SR, 0.0,
    ).unwrap();
    assert!(engine.stop_recording_take(&root, &wav).is_err());
    rt.process_interleaved(&mut stereo, 2, true);
    let Some(StopRecordingResult::Complete(next_take)) = engine.stop_recording_take(&next, &next_wav).unwrap() else {
        panic!("the next take was not finalized");
    };
    assert_eq!(next_take.capture_start_beat, Some(5.25));
    assert_eq!(std::fs::read(path).unwrap(), saved);
    std::fs::remove_dir_all(root).unwrap();
}
