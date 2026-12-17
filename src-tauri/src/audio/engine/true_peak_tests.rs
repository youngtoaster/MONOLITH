//! Compare the actual callback telemetry with EBU's offline over-sampled peak,
//! not the peak of the individual floating-point samples.
use super::*;

fn processor(capacity: usize) -> (RtProcessor, ringbuf::HeapCons<TelemetrySnapshot>) {
    let (_, commands) = bounded(8);
    let (_, midi) = bounded(4);
    let (sender, receiver) = HeapRb::new(capacity).split();
    let (reaper, _) = bounded(2);
    let rt = RtProcessor::new(
        48_000,
        1024,
        commands,
        midi,
        sender,
        Arc::new(Mutex::new(None)),
        reaper,
    );
    (rt, receiver)
}

fn reference(rt: &mut RtProcessor, waveform: Vec<f32>) {
    rt.graph.ref_audio = Some(Arc::new(DecodedAudio {
        sample_rate: 48_000,
        left: vec![0.0; waveform.len()],
        duration_seconds: waveform.len() as f64 / 48_000.0,
        right: waveform,
    }));
    rt.ref_b = true;
    rt.apply_command(EngineCommand::Play, true);
}

// 12 kHz, 45-degree phase: peaks fall halfway between the PCM samples.
fn burst(at: usize, duration: usize) -> Vec<f32> {
    let mut wave = vec![0.0; 8192];
    for (i, sample) in wave[at..at + duration].iter_mut().enumerate() {
        *sample = if i % 4 < 2 { 0.82 } else { -0.82 };
    }
    wave
}

#[test]
fn intersample_overload_reaches_dbtp_without_changing_the_sample_peak_or_pcm() {
    let (mut rt, mut rx) = processor(8);
    reference(&mut rt, burst(0, 1024));
    let mut out = [0.0; 2048];
    rt.process_interleaved(&mut out, 2, true);
    let measured = rx.try_pop().unwrap();
    let mut offline = EbuR128::new(2, 48000, Mode::TRUE_PEAK).unwrap();
    offline.add_frames_f32(&out).unwrap();
    let dbtp = (20.0 * offline.true_peak(1).unwrap().log10()) as f32;
    assert!(dbtp > 0.1);
    assert!(out.iter().all(|sample| sample.abs() <= 0.821));
    assert_eq!(measured.master_peak_l, -96.0);
    assert!((measured.master_peak_r - lin_to_db(0.82)).abs() < 0.01);
    assert!(
        (measured.true_peak_dbtp - dbtp).abs() < 0.01,
        "displayed {} dBTP, measured {dbtp} dBTP, sample peak {} dBFS",
        measured.true_peak_dbtp,
        measured.master_peak_r
    );
}

#[test]
fn each_meter_interval_keeps_early_overloads_but_does_not_latch_them_forever() {
    let (mut rt, mut rx) = processor(4);
    reference(&mut rt, burst(0, 448));
    for _ in 0..12 {
        rt.process_interleaved(&mut [0.0; 256], 2, true);
    }
    let first = rx.try_pop().unwrap();
    let silent = rx.try_pop().unwrap();
    assert!(
        first.true_peak_dbtp > 0.1,
        "early burst was lost: {}",
        first.true_peak_dbtp
    );
    assert_eq!(silent.true_peak_dbtp, -96.0);
    assert_eq!(silent.master_peak_r, -96.0);
}

#[test]
fn a_full_telemetry_ring_preserves_the_unpublished_transient() {
    let (mut rt, mut rx) = processor(1);
    reference(&mut rt, burst(800, 384));
    for _ in 0..12 {
        rt.process_interleaved(&mut [0.0; 256], 2, true);
    }
    assert_eq!(rx.try_pop().unwrap().true_peak_dbtp, -96.0);
    for _ in 0..6 {
        rt.process_interleaved(&mut [0.0; 256], 2, true);
    }
    assert!(rx.try_pop().unwrap().true_peak_dbtp > 0.1);
}

#[test]
fn coalescing_preserves_short_peaks_but_never_relabels_another_monitor_or_transport() {
    let earlier = TelemetrySnapshot {
        flags: 1,
        true_peak_dbtp: 1.3,
        ..TelemetrySnapshot::default()
    };
    let latest = TelemetrySnapshot {
        flags: 1,
        playhead_beats: 24.0,
        master_peak_l: -8.0,
        true_peak_dbtp: -7.5,
        ..TelemetrySnapshot::default()
    };
    let mut visible = latest;
    visible.include_earlier_peak(&earlier);
    assert_eq!(visible.true_peak_dbtp, 1.3);
    assert_eq!(visible.playhead_beats, 24.0);
    assert_eq!(visible.master_peak_l, -8.0);
    let mut bytes = [0u8; crate::audio::telemetry::FRAME_BYTE_SIZE];
    visible.write_into(&mut bytes);
    assert_eq!(f32::from_le_bytes(bytes[72..76].try_into().unwrap()), 1.3);
    for flags in [0, 1 | (1 << 4), 1 | (1 << 6)] {
        let mut changed = TelemetrySnapshot { flags, ..latest };
        changed.include_earlier_peak(&earlier);
        assert_eq!(changed.true_peak_dbtp, -7.5);
    }
}

#[test]
fn absent_meter_never_labels_raw_sample_peak_as_true_peak() {
    let (mut rt, mut rx) = processor(4);
    rt.peak_meter = None;
    reference(&mut rt, burst(0, 1024));
    rt.process_interleaved(&mut [0.0; 2048], 2, true);
    let snap = rx.try_pop().unwrap();
    assert!(snap.true_peak_dbtp.is_nan());
    assert!(snap.master_peak_r.is_finite() && snap.master_peak_r > -2.0);
}

#[test]
fn stop_play_without_a_stopped_ui_frame_starts_a_new_meter_interval() {
    let (mut rt, mut rx) = processor(4);
    reference(&mut rt, burst(0, 1024));
    rt.process_interleaved(&mut [0.0; 2048], 2, true);
    rt.apply_command(EngineCommand::Stop, true);
    rt.apply_command(EngineCommand::Play, true);
    rt.process_interleaved(&mut [0.0; 2048], 2, true);
    let old = rx.try_pop().unwrap();
    let mut next = rx.try_pop().unwrap();
    assert_eq!(old.flags, next.flags);
    assert!(old.true_peak_dbtp > 0.1);
    next.include_earlier_peak(&old);
    assert_eq!(next.true_peak_dbtp, -96.0);
}

#[test]
fn stopped_master_keeps_the_integrated_loudness_reading() {
    let (mut rt, mut rx) = processor(64);
    reference(&mut rt, burst(0, 8192));
    for _ in 0..48 {
        rt.process_interleaved(&mut [0.0; 2048], 2, true);
    }
    let before = rx.pop_iter().last().unwrap().lufs_integrated;
    assert!(before.is_finite() && before > -70.0);
    rt.apply_command(EngineCommand::Stop, true);
    rt.process_interleaved(&mut [0.0; 2048], 2, true);
    let after = rx.try_pop().unwrap();
    assert!((before - after.lufs_integrated).abs() < 0.1);
    assert_eq!(after.true_peak_dbtp, -96.0);
}
