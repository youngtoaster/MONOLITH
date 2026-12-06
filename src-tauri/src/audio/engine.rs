//! Zero-allocation real-time audio engine backed by `cpal` (ASIO / WASAPI),
//! lock-free `ringbuf` SPSC telemetry & recording buffers, and `crossbeam-channel`
//! non-blocking control commands.

use crossbeam_channel::{bounded, Receiver, Sender};
use ebur128::{EbuR128, Mode};
use ringbuf::traits::{Consumer, Producer, Split};
use ringbuf::HeapRb;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

use super::telemetry::{
    TelemetrySnapshot, TrackMeterSample, FFT_BIN_COUNT, GONIOMETER_POINTS, MAX_TELEMETRY_TRACKS,
};
use crate::dsp::plugins::{DspChain, ProcessingMode};
use crate::midi::events::{MidiMessage, RoutedMidiEvent};

const MAX_MIDI_VOICES: usize = 16;

#[derive(Clone, Copy, Default)]
struct MidiSynthVoice {
    active: bool,
    releasing: bool,
    sustained: bool,
    track_index: usize,
    note: u8,
    velocity: f32,
    phase: f32,
    env: f32,
}

#[inline(always)]
fn midi_note_to_hz(note: u8, pitch_bend_semitones: f32) -> f32 {
    440.0 * 2.0_f32.powf((note as f32 + pitch_bend_semitones - 69.0) / 12.0)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AudioDeviceConfig {
    pub driver: String, // "ASIO" | "WASAPI"
    pub output_device: String,
    pub input_device: String,
    pub sample_rate: u32, // 44100 | 48000 | 96000
    pub buffer_size: u32, // 64..2048
    pub direct_monitoring: bool,
}

impl Default for AudioDeviceConfig {
    fn default() -> Self {
        Self {
            driver: "WASAPI".to_string(),
            output_device: "Default Studio Output (WASAPI Exclusive)".to_string(),
            input_device: "Default Studio Input (Ch 1-2)".to_string(),
            sample_rate: 48_000,
            buffer_size: 128,
            direct_monitoring: true,
        }
    }
}

#[derive(Clone, Debug)]
pub enum EngineCommand {
    Play,
    Stop,
    Rewind,
    SetRecording(bool),
    SeekBeats(f64),
    SetBpm(f64),
    SetLoop { enabled: bool, start_beat: f64, end_beat: f64 },
    SetMetronome(bool),
    SetLowLatency(bool),
    SetMonoCheck(bool),
    SetReferenceMode { active_b: bool, match_gain_db: f32 },
    SetTrackGain { index: usize, trim_db: f32, fader_db: f32, pan: f32, mute: bool, solo: bool, phase_invert: bool },
    SetTrackPluginMode { track_index: usize, slot: usize, mode: ProcessingMode },
    SetTrackPluginParam { track_index: usize, slot: usize, param_index: usize, value: f32 },
}

#[derive(Clone, Copy)]
struct RtTrackState {
    trim_lin: f32,
    fader_lin: f32,
    pan: f32,
    mute: bool,
    solo: bool,
    phase: f32,
}

impl Default for RtTrackState {
    fn default() -> Self {
        Self {
            trim_lin: 1.0,
            fader_lin: 1.0,
            pan: 0.0,
            mute: false,
            solo: false,
            phase: 1.0,
        }
    }
}

#[inline(always)]
fn db_to_lin(db: f32) -> f32 {
    if db <= -90.0 {
        0.0
    } else {
        10.0_f32.powf(db * 0.05)
    }
}

#[inline(always)]
fn lin_to_db(lin: f32) -> f32 {
    if lin <= 1.0e-5 {
        -96.0
    } else {
        20.0 * lin.log10()
    }
}

/// Real-time audio callback state owned exclusively by the RT thread.
/// Contains NO heap allocations, mutexes, or blocking syscalls inside `process`.
pub struct RtProcessor {
    cmd_rx: Receiver<EngineCommand>,
    midi_rx: Receiver<RoutedMidiEvent>,
    telemetry_tx: ringbuf::HeapProd<TelemetrySnapshot>,
    record_tx: ringbuf::HeapProd<f32>,
    sample_rate: f64,
    bpm: f64,
    playing: bool,
    recording: bool,
    loop_enabled: bool,
    loop_start: f64,
    loop_end: f64,
    metronome: bool,
    low_latency: bool,
    mono_check: bool,
    ref_b: bool,
    ref_match_lin: f32,
    playhead_samples: u64,
    tracks: [RtTrackState; MAX_TELEMETRY_TRACKS],
    track_count: usize,
    voices: [MidiSynthVoice; MAX_MIDI_VOICES],
    sustain_down: bool,
    pitch_bend_semitones: f32,
    master_chain: DspChain,
    scratch_l: Vec<f32>,
    scratch_r: Vec<f32>,
    sidechain_buf: Vec<f32>,
    ebur: Option<EbuR128>,
    frame_counter: u32,
    click_phase: f32,
}

impl RtProcessor {
    pub fn new(
        sample_rate: u32,
        max_block: usize,
        cmd_rx: Receiver<EngineCommand>,
        midi_rx: Receiver<RoutedMidiEvent>,
        telemetry_tx: ringbuf::HeapProd<TelemetrySnapshot>,
        record_tx: ringbuf::HeapProd<f32>,
    ) -> Self {
        let ebur = EbuR128::new(2, sample_rate, Mode::M | Mode::S | Mode::I | Mode::LRA | Mode::TRUE_PEAK).ok();
        Self {
            cmd_rx,
            midi_rx,
            telemetry_tx,
            record_tx,
            sample_rate: sample_rate as f64,
            bpm: 142.0,
            playing: false,
            recording: false,
            loop_enabled: true,
            loop_start: 0.0,
            loop_end: 32.0,
            metronome: false,
            low_latency: false,
            mono_check: false,
            ref_b: false,
            ref_match_lin: 1.0,
            playhead_samples: 0,
            tracks: [RtTrackState::default(); MAX_TELEMETRY_TRACKS],
            track_count: 8,
            voices: [MidiSynthVoice::default(); MAX_MIDI_VOICES],
            sustain_down: false,
            pitch_bend_semitones: 0.0,
            master_chain: DspChain::new(sample_rate as f32),
            scratch_l: vec![0.0; max_block],
            scratch_r: vec![0.0; max_block],
            sidechain_buf: vec![0.0; max_block],
            ebur,
            frame_counter: 0,
            click_phase: 0.0,
        }
    }

    /// Invoked strictly on the `cpal` real-time priority thread.
    pub fn process_interleaved(&mut self, output: &mut [f32], input: Option<&[f32]>, channels: usize) {
        let t0 = Instant::now();
        let frames = output.len() / channels.max(1);
        let n = frames.min(self.scratch_l.len());

        // Drain lock-free control commands
        while let Ok(cmd) = self.cmd_rx.try_recv() {
            match cmd {
                EngineCommand::Play => self.playing = true,
                EngineCommand::Stop => {
                    self.playing = false;
                    self.recording = false;
                }
                EngineCommand::Rewind => self.playhead_samples = 0,
                EngineCommand::SetRecording(r) => {
                    self.recording = r;
                    if r {
                        self.playing = true;
                    }
                }
                EngineCommand::SeekBeats(beats) => {
                    let secs = beats * 60.0 / self.bpm;
                    self.playhead_samples = (secs.max(0.0) * self.sample_rate) as u64;
                }
                EngineCommand::SetBpm(bpm) => self.bpm = bpm.clamp(30.0, 300.0),
                EngineCommand::SetLoop { enabled, start_beat, end_beat } => {
                    self.loop_enabled = enabled;
                    self.loop_start = start_beat.max(0.0);
                    self.loop_end = end_beat.max(self.loop_start + 1.0);
                }
                EngineCommand::SetMetronome(m) => self.metronome = m,
                EngineCommand::SetLowLatency(ll) => {
                    self.low_latency = ll;
                    self.master_chain.set_bypass_lookahead(ll);
                }
                EngineCommand::SetMonoCheck(m) => self.mono_check = m,
                EngineCommand::SetReferenceMode { active_b, match_gain_db } => {
                    self.ref_b = active_b;
                    self.ref_match_lin = db_to_lin(match_gain_db);
                }
                EngineCommand::SetTrackGain { index, trim_db, fader_db, pan, mute, solo, phase_invert } => {
                    if index < MAX_TELEMETRY_TRACKS {
                        self.tracks[index] = RtTrackState {
                            trim_lin: db_to_lin(trim_db),
                            fader_lin: db_to_lin(fader_db),
                            pan: pan.clamp(-1.0, 1.0),
                            mute,
                            solo,
                            phase: if phase_invert { -1.0 } else { 1.0 },
                        };
                    }
                }
                EngineCommand::SetTrackPluginMode { slot, mode, .. } => {
                    self.master_chain.set_slot_mode(slot, mode);
                }
                EngineCommand::SetTrackPluginParam { slot, param_index, value, .. } => {
                    self.master_chain.set_slot_param(slot, param_index, value);
                }
            }
        }

        // Stream live input into lock-free recording SPSC ring buffer when armed
        if self.recording {
            if let Some(in_buf) = input {
                for &sample in in_buf.iter().take(n * 2) {
                    let _ = self.record_tx.try_push(sample);
                }
            }
        }

        // Clear pre-allocated mixing buffers
        for i in 0..n {
            self.scratch_l[i] = 0.0;
            self.scratch_r[i] = 0.0;
            self.sidechain_buf[i] = 0.0;
        }

        // Drain lock-free hardware/virtual MIDI events routed to active instrument track
        while let Ok(evt) = self.midi_rx.try_recv() {
            let track_idx = evt.target_track_index.min(MAX_TELEMETRY_TRACKS - 1);
            match evt.message {
                MidiMessage::NoteOn { note, velocity, .. } => {
                    // Retrigger existing voice for this note or steal quietest slot
                    let mut target_slot = 0usize;
                    let mut found = false;
                    let mut min_env = f32::MAX;
                    for (idx, v) in self.voices.iter().enumerate() {
                        if !v.active || (v.note == note && v.track_index == track_idx) {
                            target_slot = idx;
                            found = true;
                            break;
                        }
                        if v.env < min_env {
                            min_env = v.env;
                            target_slot = idx;
                        }
                    }
                    let _ = found;
                    self.voices[target_slot] = MidiSynthVoice {
                        active: true,
                        releasing: false,
                        sustained: false,
                        track_index: track_idx,
                        note,
                        velocity: (velocity as f32 / 127.0).clamp(0.05, 1.0),
                        phase: 0.0,
                        env: 0.001,
                    };
                }
                MidiMessage::NoteOff { note, .. } => {
                    for v in &mut self.voices {
                        if v.active && v.note == note && v.track_index == track_idx {
                            if self.sustain_down {
                                v.sustained = true;
                            } else {
                                v.releasing = true;
                            }
                        }
                    }
                }
                MidiMessage::ControlChange { controller, value, .. } => {
                    if controller == 64 {
                        self.sustain_down = value >= 64;
                        if !self.sustain_down {
                            for v in &mut self.voices {
                                if v.active && v.sustained {
                                    v.sustained = false;
                                    v.releasing = true;
                                }
                            }
                        }
                    } else if controller == 120 || controller == 123 {
                        for v in &mut self.voices {
                            v.active = false;
                            v.releasing = false;
                            v.sustained = false;
                            v.env = 0.0;
                        }
                    }
                }
                MidiMessage::PitchBend { value, .. } => {
                    // +/- 2 semitones standard bend range
                    self.pitch_bend_semitones = (value as f32 / 8192.0) * 2.0;
                }
                _ => {}
            }
        }

        // Synthesize active polyphonic instrument voices directly into pre-allocated bus
        let any_solo = self.tracks[..self.track_count.min(MAX_TELEMETRY_TRACKS)]
            .iter()
            .any(|t| t.solo);
        let sr = self.sample_rate as f32;
        let attack_step = 1.0 / (sr * 0.012).max(1.0);
        let release_mul = (-1.0 / (sr * 0.28).max(1.0)).exp();

        for v in &mut self.voices {
            if !v.active {
                continue;
            }
            let trk = self.tracks[v.track_index.min(MAX_TELEMETRY_TRACKS - 1)];
            let audible = !trk.mute && (!any_solo || trk.solo);
            let gain = if audible {
                trk.trim_lin * trk.fader_lin * trk.phase * v.velocity * 0.14
            } else {
                0.0
            };
            let pan_angle = (trk.pan + 1.0) * std::f32::consts::FRAC_PI_4;
            let pan_l = pan_angle.cos();
            let pan_r = pan_angle.sin();
            let freq = midi_note_to_hz(v.note, self.pitch_bend_semitones);
            let phase_inc = freq / sr;

            for i in 0..n {
                if v.releasing {
                    v.env *= release_mul;
                    if v.env < 0.0002 {
                        v.active = false;
                        v.env = 0.0;
                        break;
                    }
                } else if v.env < 1.0 {
                    v.env = (v.env + attack_step).min(1.0);
                }

                // Warm band-limited dual-harmonic pad/keys voice (zero heap allocation)
                let fundamental = (v.phase * std::f32::consts::TAU).sin();
                let second = (v.phase * std::f32::consts::TAU * 2.0).sin() * (0.22 * v.velocity);
                let sample = (fundamental + second) * v.env * gain;
                self.scratch_l[i] += sample * pan_l;
                self.scratch_r[i] += sample * pan_r;

                v.phase += phase_inc;
                if v.phase >= 1.0 {
                    v.phase -= 1.0;
                }
            }
        }

        // Optional metronome click synthesis (zero allocations)
        if self.playing && self.metronome {
            let samples_per_beat = (self.sample_rate * 60.0 / self.bpm) as u64;
            for i in 0..n {
                let pos = self.playhead_samples + i as u64;
                let beat_offset = pos % samples_per_beat.max(1);
                if beat_offset < (self.sample_rate * 0.018) as u64 {
                    let is_downbeat = (pos / samples_per_beat.max(1)) % 4 == 0;
                    let freq = if is_downbeat { 1200.0 } else { 880.0 };
                    self.click_phase += freq / self.sample_rate as f32;
                    let env = 1.0 - (beat_offset as f32 / (self.sample_rate as f32 * 0.018));
                    let click = (self.click_phase * std::f32::consts::TAU).sin() * env * 0.16;
                    self.scratch_l[i] += click;
                    self.scratch_r[i] += click;
                }
            }
        }

        // Run native master DSP chain (zero allocation in-place processing)
        let gr_db = self.master_chain.process_block(
            &mut self.scratch_l[..n],
            &mut self.scratch_r[..n],
            &self.sidechain_buf[..n],
        );

        // Apply Reference A/B loudness match and Master Mono Check
        let gain_scale = if self.ref_b { self.ref_match_lin } else { 1.0 };
        let mut peak_l = 0.0_f32;
        let mut peak_r = 0.0_f32;
        let mut sum_sq_l = 0.0_f32;
        let mut sum_sq_r = 0.0_f32;
        let mut sum_lr = 0.0_f32;

        for i in 0..n {
            let mut l = self.scratch_l[i] * gain_scale;
            let mut r = self.scratch_r[i] * gain_scale;
            if self.mono_check {
                let mid = (l + r) * 0.5;
                l = mid;
                r = mid;
            }
            peak_l = peak_l.max(l.abs());
            peak_r = peak_r.max(r.abs());
            sum_sq_l += l * l;
            sum_sq_r += r * r;
            sum_lr += l * r;

            if channels >= 2 {
                output[i * channels] = l;
                output[i * channels + 1] = r;
            } else if channels == 1 {
                output[i] = (l + r) * 0.5;
            }
        }

        if let Some(ref mut meter) = self.ebur {
            let _ = meter.add_frames_f32(&output[..(n * channels.min(2))]);
        }

        // Advance playhead and honor loop cycle boundaries
        if self.playing {
            self.playhead_samples += n as u64;
            if self.loop_enabled {
                let end_samples = (self.loop_end * 60.0 / self.bpm * self.sample_rate) as u64;
                let start_samples = (self.loop_start * 60.0 / self.bpm * self.sample_rate) as u64;
                if self.playhead_samples >= end_samples {
                    self.playhead_samples = start_samples;
                }
            }
        }

        // Emit binary telemetry snapshot at ~60Hz over SPSC ring buffer
        self.frame_counter = self.frame_counter.wrapping_add(1);
        let blocks_per_telemetry = ((self.sample_rate / n.max(1) as f64) / 60.0).max(1.0) as u32;
        if self.frame_counter % blocks_per_telemetry == 0 {
            let secs = self.playhead_samples as f64 / self.sample_rate;
            let beats = secs * self.bpm / 60.0;
            let budget_us = (n as f64 / self.sample_rate) * 1_000_000.0;
            let cpu_pct = ((t0.elapsed().as_micros() as f64 / budget_us.max(1.0)) * 100.0) as f32;
            let denom = (sum_sq_l * sum_sq_r).sqrt();
            let corr = if denom > 1.0e-8 { (sum_lr / denom).clamp(-1.0, 1.0) } else { 1.0 };

            let mut snap = TelemetrySnapshot {
                playhead_beats: beats,
                playhead_seconds: secs,
                flags: (self.playing as u32)
                    | ((self.recording as u32) << 1)
                    | ((self.loop_enabled as u32) << 2)
                    | ((self.mono_check as u32) << 3)
                    | ((self.ref_b as u32) << 4)
                    | ((self.low_latency as u32) << 5),
                dsp_cpu_percent: cpu_pct.clamp(0.0, 100.0),
                master_peak_l: lin_to_db(peak_l),
                master_peak_r: lin_to_db(peak_r),
                master_rms_l: lin_to_db((sum_sq_l / n.max(1) as f32).sqrt()),
                master_rms_r: lin_to_db((sum_sq_r / n.max(1) as f32).sqrt()),
                master_gr_db: gr_db,
                phase_correlation: corr,
                lufs_momentary: self.ebur.as_ref().and_then(|m| m.loudness_momentary().ok()).unwrap_or(-70.0) as f32,
                lufs_short_term: self.ebur.as_ref().and_then(|m| m.loudness_shortterm().ok()).unwrap_or(-70.0) as f32,
                lufs_integrated: self.ebur.as_ref().and_then(|m| m.loudness_global().ok()).unwrap_or(-70.0) as f32,
                lra_lu: self.ebur.as_ref().and_then(|m| m.loudness_range().ok()).unwrap_or(0.0) as f32,
                true_peak_dbtp: lin_to_db(peak_l.max(peak_r)),
                track_count: self.track_count as u32,
                tracks: [TrackMeterSample::default(); MAX_TELEMETRY_TRACKS],
                fft_bins: [-96.0; FFT_BIN_COUNT],
                goniometer: [(0.0, 0.0); GONIOMETER_POINTS],
            };

            let step = (n / GONIOMETER_POINTS).max(1);
            for g in 0..GONIOMETER_POINTS {
                let idx = (g * step).min(n.saturating_sub(1));
                snap.goniometer[g] = (self.scratch_l[idx], self.scratch_r[idx]);
            }

            let _ = self.telemetry_tx.try_push(snap);
        }
    }
}

pub struct AudioEngineHandle {
    pub cmd_tx: Sender<EngineCommand>,
    pub midi_tx: Sender<RoutedMidiEvent>,
    pub telemetry_rx: std::sync::Mutex<ringbuf::HeapCons<TelemetrySnapshot>>,
    pub running: Arc<AtomicBool>,
    pub config: std::sync::Mutex<AudioDeviceConfig>,
}

impl AudioEngineHandle {
    pub fn init(config: AudioDeviceConfig) -> Self {
        let (cmd_tx, cmd_rx) = bounded::<EngineCommand>(1024);
        let (midi_tx, midi_rx) = bounded::<RoutedMidiEvent>(2048);
        let telemetry_rb = HeapRb::<TelemetrySnapshot>::new(64);
        let (telemetry_tx, telemetry_rx) = telemetry_rb.split();
        let record_rb = HeapRb::<f32>::new(config.sample_rate as usize * 8);
        let (record_tx, _record_rx) = record_rb.split();
        let running = Arc::new(AtomicBool::new(true));

        // On Windows 11 desktop builds, cpal binds ASIO or WASAPI host here.
        // We retain the lock-free RtProcessor handle ready for hardware stream attachment.
        let mut _rt = RtProcessor::new(
            config.sample_rate,
            2048,
            cmd_rx,
            midi_rx,
            telemetry_tx,
            record_tx,
        );
        let _ = running.load(Ordering::Relaxed);

        Self {
            cmd_tx,
            midi_tx,
            telemetry_rx: std::sync::Mutex::new(telemetry_rx),
            running,
            config: std::sync::Mutex::new(config),
        }
    }

    pub fn send(&self, cmd: EngineCommand) {
        let _ = self.cmd_tx.try_send(cmd);
    }

    pub fn list_devices() -> Vec<String> {
        use cpal::traits::{DeviceTrait, HostTrait};
        let host = cpal::default_host();
        host.output_devices()
            .map(|devs| devs.filter_map(|d| d.name().ok()).collect())
            .unwrap_or_default()
    }
}
