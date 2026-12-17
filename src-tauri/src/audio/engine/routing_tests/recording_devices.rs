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

    let result = thread::scope(|scope| {
        let (release_stop, hold_stop) = bounded::<()>(1);
        let engine = &engine;
        let root = &root;
        let stopping = scope.spawn(move || engine.finish_recording_take(root, || {
            hold_stop.recv_timeout(Duration::from_secs(2)).unwrap();
        }).unwrap().unwrap());
        // Stop queues this command only after taking the lifecycle lock.
        let cmd = rt.cmd_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        assert!(matches!(cmd, EngineCommand::StopRecording));
        // A late change cannot be queued while the take is flushed/finalized.
        assert!(change().unwrap_err().contains("Let the current setup or take finish"));
        assert_eq!(std::fs::read(&prefs).unwrap(), before);
        rt.apply_command(cmd, true);
        release_stop.send(()).unwrap();
        stopping.join().unwrap()
    });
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
