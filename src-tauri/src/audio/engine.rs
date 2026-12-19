//! Real-time audio engine backed by `cpal` (Windows WASAPI), lock-free `ringbuf`
//! recording & telemetry SPSC buffers, `rustfft` 64-bin spectral analysis,
//! `ebur128` loudness metering, multi-track clip/automation/MIDI playback, and
//! per-track native Rust DSP chains.

mod aux_keys;
pub(super) use aux_keys::{mix_steps, AuxKeys, MixStep};
mod cache;
mod midi_timeline;
mod live_midi;
mod recording_gate;
mod reference_monitor;
mod solo;
pub(super) use solo::{plan_solo, SoloRoute};
use reference_monitor::ReferenceMonitor;
pub(super) use midi_timeline::{MidiBlock, MidiTimeline};
use cache::DecodedAudioCache;
use live_midi::LiveMidiTracks;
pub use recording_gate::RecordingGate;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use crossbeam_channel::{bounded, Receiver, Sender};
use ebur128::{EbuR128, Mode};
use ringbuf::traits::{Consumer, Observer, Producer, Split};
use ringbuf::HeapRb;
use rustfft::{num_complex::Complex, Fft, FftPlanner};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use super::decode::{compute_peaks_and_transients, decode_audio_file, DecodedAudio};
use super::recorder::DiskRecorder;
use super::reference::match_gain_linear;
use super::synth::{SynthBank, SynthPatch};
use super::telemetry::{
    TelemetrySnapshot, TrackMeterSample, FFT_BIN_COUNT, GONIOMETER_POINTS, MAX_TELEMETRY_TRACKS,
};
use crate::dsp::plugins::{PluginSlotConfig, PluginSlotRuntime, ProcessingMode, TrackDspRack};
use crate::midi::events::{MidiMessage, RoutedMidiEvent};
use crate::project::bundle::write_peak_cache;

const FFT_WINDOW_SIZE: usize = 1024;
const INPUT_RB_CAPACITY: usize = 32_768;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct AudioDeviceConfig {
    pub driver: String, // "WASAPI" | "WASAPI Shared"
    pub output_device: String,
    pub input_device: String,
    pub sample_rate: u32,
    pub buffer_size: u32,
    pub direct_monitoring: bool,
}

impl Default for AudioDeviceConfig {
    fn default() -> Self {
        Self {
            driver: "WASAPI".to_string(),
            output_device: String::new(),
            input_device: String::new(),
            sample_rate: 48_000,
            buffer_size: 256,
            direct_monitoring: true,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AudioDeviceInventory {
    pub output_devices: Vec<String>,
    pub input_devices: Vec<String>,
    pub active_output: String,
    pub selected_output: String,
    pub active_input: String,
    pub sample_rate: u32,
    pub buffer_size: u32,
    pub stream_active: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EngineSendSpec {
    pub target_bus_index: usize,
    pub level_db: f32,
    pub pre_fader: bool,
    pub enabled: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EngineAutoPoint {
    pub beat: f64,
    pub value: f32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EngineTrackSpec {
    pub id: String,
    pub index: usize,
    pub kind: String, // "audio" | "midi" | "aux" | "vca" | "master"
    pub trim_db: f32,
    pub fader_db: f32,
    pub pan: f32,
    pub mute: bool,
    pub solo: bool,
    pub solo_safe: bool,
    pub record_arm: bool,
    pub input_monitor: bool,
    pub phase_invert: bool,
    pub output_bus_index: Option<usize>,
    pub group_id: Option<String>,
    pub vca_target_group: Option<String>,
    pub synth_patch: SynthPatch,
    pub automation_enabled: bool,
    pub automation_points: Vec<EngineAutoPoint>,
    pub sends: Vec<EngineSendSpec>,
    pub inserts: Vec<PluginSlotConfig>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EngineCompSegment {
    // Additional source material before this take's local beat zero. Older
    // sessions use the region's shared offset for every lane.
    #[serde(default)]
    pub source_lead_beats: f64,
    pub start_beat: f64,
    pub end_beat: f64,
    pub wav_path: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EngineMidiNote {
    pub pitch: u8,
    pub start_beat: f64,
    pub duration_beats: f64,
    pub velocity: u8,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FadeMode { #[default] Level, Speed, #[serde(rename = "sCurve")] SCurve }

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct FadeShape {
    #[serde(default)] pub in_mode: FadeMode,
    #[serde(default)] pub out_mode: FadeMode,
    pub in_curve: f64,
    pub out_curve: f64,
    pub in_pitch: f64,
    pub out_pitch: f64,
    pub in_rate: f64,
    pub out_rate: f64,
}

impl Default for FadeShape {
    fn default() -> Self { Self { in_mode: FadeMode::Level, out_mode: FadeMode::Level, in_curve: 0.0, out_curve: 0.0, in_pitch: 0.0, out_pitch: 0.0, in_rate: 1.0, out_rate: 1.0 } }
}

impl FadeShape {
    // Both ends of each edit stay pinned to their original source positions.
    fn edge(distance: f64, length: f64, curve: f64, rate: f64, mode: FadeMode) -> (f64, f64) {
        if length <= 0.0 || distance >= length { return (1.0, 0.0); }
        let t = (distance / length).clamp(0.0, 1.0);
        let gain = if curve == 0.0 { t } else { t.powf(2.0_f64.powf(curve.clamp(-1.0, 1.0))) };
        if matches!(mode, FadeMode::Speed) {
            // Integrate a zero-to-unity speed ramp anchored at the inner edge.
            let exponent = 1.0 + 2.0_f64.powf(curve.clamp(-1.0, 1.0));
            return (1.0, length * (1.0 - t).powf(exponent) / exponent);
        }
        let gain = if matches!(mode, FadeMode::SCurve) { gain * gain * (3.0 - 2.0 * gain) } else { gain };
        let shift = (rate.clamp(0.5, 2.0) - 1.0) * distance * (1.0 - t).powi(2);
        (gain, shift)
    }

    pub fn sample(self, beat: f64, duration: f64, attack: f64, release: f64) -> (f64, f32) {
        let (a, shift_a) = Self::edge(beat, attack.min(duration), self.in_curve, self.in_rate, self.in_mode);
        let (b, shift_b) = Self::edge(duration - beat, release.min(duration), self.out_curve, self.out_rate, self.out_mode);
        ((beat + shift_a - shift_b).clamp(0.0, duration), (a * b) as f32)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EngineRegionSpec {
    pub id: String,
    pub track_index: usize,
    pub kind: String, // "audio" | "midi"
    pub start_beat: f64,
    pub duration_beats: f64,
    pub offset_beats: f64,
    pub clip_gain_db: f32,
    #[serde(default)]
    pub fade_shape: FadeShape,
    pub fade_in_beats: f64,
    pub fade_out_beats: f64,
    pub muted: bool,
    pub wav_path: Option<String>,
    pub active_gates: Vec<(f64, f64)>,
    pub take_segments: Vec<EngineCompSegment>,
    pub midi_notes: Vec<EngineMidiNote>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EngineReferenceSpec {
    pub wav_path: String,
    pub active_b: bool,
    pub gain_offset_db: f32,
    pub auto_match: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MixSessionSyncPayload {
    #[serde(default)]
    pub logic_monitor: bool,
    pub bundle_dir: Option<String>,
    pub bpm: f64,
    pub time_sig_num: u32,
    pub loop_enabled: bool,
    pub loop_start_beat: f64,
    pub loop_end_beat: f64,
    #[serde(default)]
    pub metronome_enabled: Option<bool>,
    #[serde(default)]
    pub midi_track_keys: Vec<u32>,
    pub tracks: Vec<EngineTrackSpec>,
    pub regions: Vec<EngineRegionSpec>,
    pub reference: Option<EngineReferenceSpec>,
}

impl MixSessionSyncPayload {
    // Plan once on the control thread, not in the audio callback. Keep the
    // original track indices for meters, edits, inserts and sidechains.
    pub(super) fn aux_render_order(&self) -> Result<Vec<usize>, String> {
        #[derive(Clone, Copy)]
        enum Visit { New, Active, Done }

        let mut state = vec![Visit::New; self.tracks.len()];
        let mut stack = Vec::new();
        let mut order = Vec::new();
        // Reverse postorder preserves mixer order for already sorted sessions.
        // Use an explicit stack; imported projects may contain long bus chains.
        for root in (0..self.tracks.len()).rev() {
            if self.tracks[root].kind != "aux" || matches!(state[root], Visit::Done) {
                continue;
            }
            stack.push((root, false));
            while let Some((idx, leaving)) = stack.pop() {
                if leaving {
                    state[idx] = Visit::Done;
                    order.push(idx);
                    continue;
                }
                match state[idx] {
                    Visit::Done => continue,
                    Visit::Active => return Err(format!(
                        "Aux feedback at mixer channel {}. In the inspector, choose Stereo Out or disable a send in the loop.",
                        idx + 1
                    )),
                    Visit::New => state[idx] = Visit::Active,
                }
                stack.push((idx, true));
                let track = &self.tracks[idx];
                let sends = track.sends.iter().filter(|s| s.enabled).map(|s| s.target_bus_index);
                for dst in track.output_bus_index.into_iter().chain(sends) {
                    if self.tracks.get(dst).is_some_and(|t| t.kind == "aux") {
                        stack.push((dst, false));
                    }
                }
            }
        }
        order.reverse();
        Ok(order)
    }
}

#[derive(Clone)]
pub struct PreparedTakeSegment {
    pub source_lead_beats: f64,
    pub start_beat: f64,
    pub end_beat: f64,
    pub audio: Option<Arc<DecodedAudio>>,
}

#[derive(Clone)]
pub struct PreparedRegion {
    pub id: String,
    pub track_index: usize,
    pub is_midi: bool,
    pub start_beat: f64,
    pub duration_beats: f64,
    pub offset_beats: f64,
    pub clip_gain_lin: f32,
    pub fade_shape: FadeShape,
    pub fade_in_beats: f64,
    pub fade_out_beats: f64,
    pub muted: bool,
    pub audio: Option<Arc<DecodedAudio>>,
    pub active_gates: Vec<(f64, f64)>,
    pub take_segments: Vec<PreparedTakeSegment>,
    pub midi_notes: Vec<EngineMidiNote>,
}

#[derive(Clone)]
pub struct PreparedTrack {
    pub kind: TrackKindRt,
    pub trim_lin: f32,
    pub fader_lin: f32,
    pub pan: f32,
    pub mute: bool,
    pub solo: bool,
    pub solo_safe: bool,
    pub record_arm: bool,
    pub input_monitor: bool,
    pub phase: f32,
    pub output_bus_index: Option<usize>,
    pub group_id: Option<String>,
    pub vca_target_group: Option<String>,
    pub synth_patch: SynthPatch,
    pub automation_enabled: bool,
    pub automation_points: Vec<EngineAutoPoint>,
    pub sends: Vec<EngineSendSpec>,
    pub inserts: Vec<PluginSlotConfig>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum TrackKindRt {
    Audio,
    Midi,
    Aux,
    Vca,
    Master,
}

pub struct PreparedGraph {
    pub logic_monitor: bool,
    metronome_enabled: Option<bool>,
    new_project: bool,
    pub bpm: f64,
    pub time_sig_num: u32,
    pub loop_enabled: bool,
    pub loop_start_beat: f64,
    pub loop_end_beat: f64,
    pub tracks: Vec<PreparedTrack>,
    // Reserved on the control thread. Removed rack slots travel with the
    // departing graph so processor and hosted-worker teardown is off the callback.
    retired_rack_slots: Vec<Vec<PluginSlotRuntime>>,
    pub aux_order: Vec<usize>,
    aux_keys: Option<AuxKeys>,
    pub regions: Vec<PreparedRegion>,
    midi_timeline: MidiTimeline,
    live_midi: LiveMidiTracks,
    pub ref_audio: Option<Arc<DecodedAudio>>,
    pub ref_active_b: bool,
    pub ref_match_lin: f32,
    pub ref_ceiling_db: f32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RecordedTakeResult {
    pub wav_relative_path: String,
    pub peak_relative_path: String,
    pub duration_seconds: f64,
    pub capture_start_beat: Option<f64>,
    pub peaks: Vec<f32>,
    pub transients: Vec<f64>,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum StopRecordingResult {
    Complete(RecordedTakeResult),
    Pending { pending: bool },
}

#[derive(Clone, Copy)]
pub enum CompanionTransport {
    Play,
    Pause,
    Stop,
    Seek(f64),
}

// One callback receipt at a time, reserved by AppState::graph_update.
// The callback never owns heap storage or locks for this receipt.
pub(crate) static COMPANION_RECEIPT: AtomicU64 = AtomicU64::new(0);
pub(crate) static COMPANION_SEQUENCE: AtomicU64 = AtomicU64::new(8);
pub(crate) const COMPANION_CLAIMED: u64 = 1;
pub(crate) const COMPANION_APPLIED: u64 = 2;
pub(crate) const COMPANION_REJECTED: u64 = 3;
pub(crate) const COMPANION_CANCELLED: u64 = 4;

pub enum EngineCommand {
    Play,
    Stop,
    Rewind,
    StartRecording {
        tx: Option<ringbuf::HeapProd<f32>>,
        count_in_beats: f64,
        gate: Arc<RecordingGate>,
    },
    SeekBeats(f64),
    SetBpm(f64),
    SetLoop {
        enabled: bool,
        start_beat: f64,
        end_beat: f64,
    },
    SetMetronome(bool),
    SetLowLatency(bool),
    SetMonoCheck(bool),
    SetReferenceMode {
        active_b: bool,
        match_gain_db: f32,
        auto_match: bool,
    },
    SetTrackGain {
        index: usize,
        trim_db: f32,
        fader_db: f32,
        pan: f32,
        mute: bool,
        solo: bool,
        phase_invert: bool,
    },
    SetTrackPluginMode {
        track_index: usize,
        slot: usize,
        mode: ProcessingMode,
    },
    SetTrackPluginParam {
        track_index: usize,
        slot: usize,
        param_index: usize,
        value: f32,
    },
    SwapGraph(PreparedGraph),
    ConfirmSession(Arc<AtomicU32>),
    CompanionTransport {
        operation: CompanionTransport,
        expected_playing: bool,
        ticket: u64,
        expires_at: Instant,
    },
    SetDirectMonitoring(bool),
}

#[inline(always)]
pub fn db_to_lin(db: f32) -> f32 {
    if db <= -71.5 {
        0.0
    } else {
        10.0_f32.powf(db * 0.05)
    }
}

#[inline(always)]
pub fn lin_to_db(lin: f32) -> f32 {
    if lin <= 1.0e-5 {
        -96.0
    } else {
        (20.0 * lin.log10()).clamp(-96.0, 6.0)
    }
}

#[inline(always)]
pub fn fader_norm_to_db(norm: f32) -> f32 {
    let n = norm.clamp(0.0, 1.0);
    if n <= 0.002 {
        return -72.0;
    }
    if n >= 0.78 {
        return ((n - 0.78) / 0.22) * 6.0;
    }
    let ratio = (n / 0.78).powf(1.0 / 2.05);
    ratio * 72.0 - 72.0
}

#[inline(always)]
fn eval_automation_db(points: &[EngineAutoPoint], beat: f64) -> Option<f32> {
    if points.is_empty() {
        return None;
    }
    if beat <= points[0].beat {
        return Some(fader_norm_to_db(points[0].value));
    }
    for w in points.windows(2) {
        if beat >= w[0].beat && beat <= w[1].beat {
            let span = (w[1].beat - w[0].beat).max(1e-5);
            let t = ((beat - w[0].beat) / span) as f32;
            let norm = w[0].value + (w[1].value - w[0].value) * t;
            return Some(fader_norm_to_db(norm));
        }
    }
    points.last().map(|p| fader_norm_to_db(p.value))
}

#[inline(always)]
fn sample_audio_at(buf: &DecodedAudio, idx_f: f64) -> (f32, f32) {
    if idx_f < 0.0 || buf.left.is_empty() {
        return (0.0, 0.0);
    }
    let i0 = idx_f.floor() as usize;
    if i0 >= buf.left.len() {
        return (0.0, 0.0);
    }
    let i1 = (i0 + 1).min(buf.left.len() - 1);
    let frac = (idx_f - i0 as f64) as f32;
    let l = buf.left[i0] * (1.0 - frac) + buf.left[i1] * frac;
    let r = buf.right[i0] * (1.0 - frac) + buf.right[i1] * frac;
    (l, r)
}

impl PreparedRegion {
    // Monitor and bounce must select exactly the same take, gate and source
    // frame. Segment coordinates are local to the clip, not to the WAV.
    pub fn audio_sample(&self, beat: f64, bpm: f64) -> Option<(f32, f32)> {
        if !self.active_gates.is_empty()
            && !self.active_gates.iter().any(|&(start, end)| beat >= start && beat <= end)
        {
            return None;
        }
        let (buf, lead) = self.take_segments.iter()
            .find(|seg| beat >= seg.start_beat && beat < seg.end_beat)
            .and_then(|seg| seg.audio.as_ref().map(|audio| (audio, seg.source_lead_beats)))
            .or_else(|| self.audio.as_ref().map(|audio| (audio, 0.0)))?;
        let shape = self.fade_shape;
        let (source, fade) = shape.sample(beat, self.duration_beats, self.fade_in_beats, self.fade_out_beats);
        let spb = buf.sample_rate as f64 * 60.0 / bpm;
        let origin = (self.offset_beats + lead) * spb;
        let pos = origin + source * spb;
        let weight = |distance: f64, length: f64| if length > distance && length > 0.0 {
            1.0 - distance / length
        } else { 0.0 };
        let pitch = shape.in_pitch * weight(beat, self.fade_in_beats.min(self.duration_beats))
            + shape.out_pitch * weight(self.duration_beats-beat, self.fade_out_beats.min(self.duration_beats));
        let (l,r) = if pitch.abs() < 1e-6 {
            sample_audio_at(buf,pos)
        } else {
            // Two overlapping grains share phase across stereo channels. At zero shift
            // both taps read the original sample, so the inner edge rejoins cleanly.
            let window = (0.04 * buf.sample_rate as f64).max(1.0);
            let phase = (beat * spb / window).fract();
            let ratio = 2.0_f64.powf(pitch.clamp(-24.0,24.0)/12.0);
            let tap = |p: f64| sample_audio_at(buf,(pos + (p-0.5)*window*(ratio-1.0))
                .clamp(origin, origin+self.duration_beats*spb));
            let (al,ar) = tap(phase);
            let (bl,br) = tap((phase+0.5).fract());
            let w = (std::f64::consts::PI * phase).sin().powi(2) as f32;
            (al*w + bl*(1.0-w), ar*w + br*(1.0-w))
        };
        let gain = self.clip_gain_lin * fade;
        Some((l * gain, r * gain))
    }
}

// The meter wire format is limited to 32 channels. It must not truncate audio buses.
const MAX_MIX_TRACKS: usize = 256;

// Keep the complete stereo frame together on overrun: a single-channel write would
// swap left and right on every subsequent frame. There is only one producer.
#[inline]
fn push_stereo(tx: &mut ringbuf::HeapProd<f32>, left: f32, right: f32) {
    if tx.vacant_len() >= 2 {
        tx.push_slice(&[left, right]);
    }
}

// Read directly from the occupied ring slices, never through the destination.
// Downsampling can need more source frames than the entire output scratch buffer.
// The clock remainder is in units of 1/output_rate source frames.
fn read_live_input(
    rx: &mut ringbuf::HeapCons<f32>,
    dest: &mut [f32],
    input_rate: u32,
    output_rate: u32,
    phase: &mut u64,
) -> usize {
    let frames = dest.len() / 2;
    let input = u64::from(input_rate);
    let output = u64::from(output_rate);
    let needed = (frames as u64 * input).div_ceil(output) as usize;
    let queued = rx.occupied_len() / 2;
    // An input packet can span several output callbacks, especially when a
    // callback is split at a loop boundary. Don't discard it as stale audio.
    let keep = needed.max(input_rate as usize / 100) * 3;
    if queued > keep {
        rx.skip((queued - needed) * 2);
        *phase = 0;
    }
    if input == output {
        *phase = 0;
        return rx.pop_slice(dest) / 2;
    }

    let (head, tail) = rx.as_slices();
    let available = (head.len() + tail.len()) / 2;
    let sample = |i: usize| if i < head.len() { head[i] } else { tail[i - head.len()] };
    let mut position = *phase;
    let mut written = 0;
    for frame in dest.chunks_exact_mut(2) {
        let i = (position / output) as usize;
        if i >= available {
            break;
        }
        let next = (i + 1).min(available - 1);
        let frac = (position % output) as f32 / output as f32;
        for (ch, out) in frame.iter_mut().enumerate() {
            *out = sample(i * 2 + ch) * (1.0 - frac) + sample(next * 2 + ch) * frac;
        }
        position += input;
        written += 1;
    }
    let consumed = ((position / output) as usize).min(available);
    rx.skip(consumed * 2);
    *phase = if written == frames { position - consumed as u64 * output } else { 0 };
    written
}

/// Real-time audio processor executed strictly inside the `cpal` audio thread
/// (or fallback tick thread when no audio device exists).
pub struct RtProcessor {
    cmd_rx: Receiver<EngineCommand>,
    midi_rx: Receiver<RoutedMidiEvent>,
    telemetry_tx: ringbuf::HeapProd<TelemetrySnapshot>,
    record_tx: Option<ringbuf::HeapProd<f32>>,
    record_gate: Option<Arc<RecordingGate>>,
    input_rx: Arc<Mutex<Option<ringbuf::HeapCons<f32>>>>,
    reaper_tx: Sender<PreparedGraph>,
    deferred_graph: Option<PreparedGraph>,

    pub sample_rate: f64,
    bpm: f64,
    time_sig_num: u32,
    playing: bool,
    recording: bool,
    count_in_samples_left: u64,
    count_in_total_beats: f64,
    recorded_samples: u64,
    live_input_peak: f32,
    input_sr: Arc<AtomicU32>,
    input_phase: u64,
    loop_enabled: bool,
    loop_start: f64,
    loop_end: f64,
    metronome: bool,
    low_latency: bool,
    mono_check: bool,
    ref_b: bool,
    ref_match_lin: f32,
    reference_monitor: ReferenceMonitor,
    direct_monitoring: bool,
    playhead_samples: u64,
    chase_midi: bool,

    monitor_gain: f32,
    graph: PreparedGraph,
    racks: Vec<TrackDspRack>,
    synth: SynthBank,
    sustain_down: bool,
    pitch_bend_semitones: f32,

    sidechain_keys: Vec<Vec<f32>>,
    track_bufs_l: Vec<Vec<f32>>,
    track_bufs_r: Vec<Vec<f32>>,
    solo_routes: [SoloRoute; MAX_MIX_TRACKS],
    solo_planned_for: Option<usize>,
    track_gr: [f32; MAX_MIX_TRACKS],
    track_peak_l: [f32; MAX_MIX_TRACKS],
    track_peak_r: [f32; MAX_MIX_TRACKS],
    track_rms_l: [f32; MAX_MIX_TRACKS],
    track_rms_r: [f32; MAX_MIX_TRACKS],
    master_l: Vec<f32>,
    master_r: Vec<f32>,
    input_scratch: Vec<f32>,

    ebur: Option<EbuR128>,
    peak_meter: Option<EbuR128>,
    unpublished_true_peak: Option<f32>,
    meter_reset_pending: bool,
    meter_epoch: u32,
    fft_plan: Arc<dyn Fft<f32>>,
    fft_hann: Vec<f32>,
    fft_ring: [f32; FFT_WINDOW_SIZE],
    fft_ring_pos: usize,
    fft_buf: Vec<Complex<f32>>,
    fft_scratch: Vec<Complex<f32>>,
    fft_smoothed: [f32; FFT_BIN_COUNT],

    frame_counter: u32,
    count_in_click_pos: u64,
}

impl RtProcessor {
    pub fn new(
        sample_rate: u32,
        max_block: usize,
        cmd_rx: Receiver<EngineCommand>,
        midi_rx: Receiver<RoutedMidiEvent>,
        telemetry_tx: ringbuf::HeapProd<TelemetrySnapshot>,
        input_rx: Arc<Mutex<Option<ringbuf::HeapCons<f32>>>>,
        reaper_tx: Sender<PreparedGraph>,
    ) -> Self {
        let sr = sample_rate.max(8000);
        let ebur = EbuR128::new(2, sr, Mode::M | Mode::S | Mode::I | Mode::LRA).ok();
        let mut planner = FftPlanner::<f32>::new();
        let fft_plan = planner.plan_fft_forward(FFT_WINDOW_SIZE);
        let scratch_len = fft_plan.get_inplace_scratch_len();
        let fft_hann: Vec<f32> = (0..FFT_WINDOW_SIZE)
            .map(|i| 0.5 * (1.0 - (std::f32::consts::TAU * i as f32 / (FFT_WINDOW_SIZE - 1) as f32).cos()))
            .collect();

        let racks = (0..MAX_MIX_TRACKS)
            .map(|_| TrackDspRack::new(sr as f32))
            .collect();

        let default_graph = PreparedGraph {
            retired_rack_slots: Vec::new(),
            logic_monitor: false,
            bpm: 120.0,
            time_sig_num: 4,
            loop_enabled: false,
            loop_start_beat: 0.0,
            loop_end_beat: 32.0,
            tracks: Vec::new(),
            aux_order: Vec::new(),
            aux_keys: None,
            regions: Vec::new(),
            midi_timeline: MidiTimeline::default(),
            live_midi: LiveMidiTracks::default(),
            ref_audio: None,
            ref_active_b: false,
            ref_match_lin: 1.0,
            ref_ceiling_db: 0.0,
            metronome_enabled: None,
            new_project: false,
        };

        Self {
            cmd_rx,
            midi_rx,
            telemetry_tx,
            record_tx: None,
            record_gate: None,
            input_rx,
            reaper_tx,
            deferred_graph: None,
            sample_rate: sr as f64,
            bpm: 120.0,
            time_sig_num: 4,
            playing: false,
            recording: false,
            count_in_samples_left: 0,
            count_in_total_beats: 0.0,
            recorded_samples: 0,
            live_input_peak: 0.0,
            input_sr: Arc::new(AtomicU32::new(sr)),
            input_phase: 0,
            loop_enabled: false,
            loop_start: 0.0,
            loop_end: 32.0,
            metronome: false,
            low_latency: false,
            mono_check: false,
            ref_b: false,
            ref_match_lin: 1.0,
            reference_monitor: ReferenceMonitor::default(),
            direct_monitoring: true,
            playhead_samples: 0,
            chase_midi: false,
            monitor_gain: 1.0,
            graph: default_graph,
            racks,
            synth: SynthBank::new(),
            sustain_down: false,
            pitch_bend_semitones: 0.0,
            sidechain_keys: (0..=MAX_MIX_TRACKS).map(|_| vec![0.0; max_block]).collect(),
            track_bufs_l: (0..MAX_MIX_TRACKS).map(|_| vec![0.0; max_block]).collect(),
            track_bufs_r: (0..MAX_MIX_TRACKS).map(|_| vec![0.0; max_block]).collect(),
            solo_routes: [SoloRoute::default(); MAX_MIX_TRACKS],
            solo_planned_for: None,
            track_gr: [0.0; MAX_MIX_TRACKS],
            track_peak_l: [-96.0; MAX_MIX_TRACKS],
            track_peak_r: [-96.0; MAX_MIX_TRACKS],
            track_rms_l: [-96.0; MAX_MIX_TRACKS],
            track_rms_r: [-96.0; MAX_MIX_TRACKS],
            master_l: vec![0.0; max_block],
            master_r: vec![0.0; max_block],
            input_scratch: vec![0.0; max_block * 2],
            ebur,
            peak_meter: EbuR128::new(2, sr, Mode::TRUE_PEAK).ok(),
            unpublished_true_peak: None,
            meter_reset_pending: false,
            meter_epoch: 0,
            fft_plan,
            fft_hann,
            fft_ring: [0.0; FFT_WINDOW_SIZE],
            fft_ring_pos: 0,
            fft_buf: vec![Complex::new(0.0, 0.0); FFT_WINDOW_SIZE],
            fft_scratch: vec![Complex::new(0.0, 0.0); scratch_len],
            fft_smoothed: [-96.0; FFT_BIN_COUNT],
            frame_counter: 0,
            count_in_click_pos: 0,
        }
    }

    pub fn input_sr_arc(&self) -> Arc<AtomicU32> {
        Arc::clone(&self.input_sr)
    }

    pub fn set_sample_rate(&mut self, new_sr: u32) {
        self.input_phase = 0;
        let sr = new_sr.max(8000);
        if (self.sample_rate - sr as f64).abs() < 1.0 {
            return;
        }
        self.playhead_samples = (self.playhead_samples as f64 * sr as f64 / self.sample_rate).round() as u64;
        self.sample_rate = sr as f64;
        self.reset_monitor_measurement();
        self.peak_meter = EbuR128::new(2, sr, Mode::TRUE_PEAK).ok();
        self.ebur = EbuR128::new(2, sr, Mode::M | Mode::S | Mode::I | Mode::LRA).ok();
        for (idx, rack) in self.racks.iter_mut().enumerate() {
            rack.sample_rate = sr as f32;
            if let Some(trk) = self.graph.tracks.get(idx) {
                rack.sync_from_configs(&trk.inserts, self.bpm);
            }
        }
    }

    fn ensure_block_capacity(&mut self, n: usize) {
        if self.master_l.len() < n {
            self.master_l.resize(n, 0.0);
            self.master_r.resize(n, 0.0);
            self.input_scratch.resize(n * 2, 0.0);
            for b in &mut self.sidechain_keys { b.resize(n, 0.0); }
            for b in &mut self.track_bufs_l {
                b.resize(n, 0.0);
            }
            for b in &mut self.track_bufs_r {
                b.resize(n, 0.0);
            }
        }
    }

    fn reset_monitor_measurement(&mut self) {
        self.unpublished_true_peak = None;
        self.meter_reset_pending = true;
    }

    fn stop_transport(&mut self) {
        self.reset_monitor_measurement();
        self.reference_monitor = ReferenceMonitor::default();
        self.playing = false;
        self.recording = false;
        self.count_in_samples_left = 0;
        self.count_in_total_beats = 0.0;
        self.recorded_samples = 0;
        self.record_tx = None;
        self.record_gate = None;
        self.synth.all_notes_off();
    }

    fn honor_recording_stop(&mut self) {
        if self.record_gate.as_ref().is_some_and(|gate| gate.is_closed()) {
            self.stop_transport();
        }
    }

    fn apply_command(&mut self, cmd: EngineCommand, emit_sound: bool) {
        match cmd {
            EngineCommand::Play => {
                if !self.playing { self.reset_monitor_measurement(); }
                self.chase_midi |= !self.playing;
                self.playing = true;
            }
            EngineCommand::Stop => self.stop_transport(),
            EngineCommand::CompanionTransport { operation, expected_playing, ticket, expires_at } => {
                if COMPANION_RECEIPT.compare_exchange(
                    ticket, ticket | COMPANION_CLAIMED, Ordering::AcqRel, Ordering::Acquire,
                ).is_err() { return; }
                let permitted = Instant::now() < expires_at && emit_sound && self.playing == expected_playing
                    && !self.recording && self.count_in_samples_left == 0
                    && self.record_gate.is_none() && self.record_tx.is_none()
                    && match operation {
                        CompanionTransport::Seek(beat) => !self.playing && beat.is_finite() && (0.0..=1_000_000.0).contains(&beat),
                        _ => true,
                    };
                if permitted {
                    match operation {
                        CompanionTransport::Play if !self.playing => self.apply_command(EngineCommand::Play, emit_sound),
                        CompanionTransport::Pause if self.playing => self.stop_transport(),
                        CompanionTransport::Stop => {
                            if self.playing { self.stop_transport(); }
                            self.apply_command(EngineCommand::Rewind, emit_sound);
                        }
                        CompanionTransport::Seek(beat) => self.apply_command(EngineCommand::SeekBeats(beat), emit_sound),
                        _ => {}
                    }
                }
                COMPANION_RECEIPT.store(
                    ticket | if permitted { COMPANION_APPLIED } else { COMPANION_REJECTED },
                    Ordering::Release,
                );
            }
            EngineCommand::Rewind => {
                self.reset_monitor_measurement();
                self.playhead_samples = 0;
                self.synth.clear_timeline();
                self.chase_midi = false;
            }
            EngineCommand::StartRecording { tx, count_in_beats, gate } => {
                // Stop can close a take before its Start reaches this callback.
                if gate.is_closed() {
                    self.stop_transport();
                    return;
                }
                if !self.playing || count_in_beats > 0.1 { self.reset_monitor_measurement(); }
                self.chase_midi |= !self.playing || count_in_beats > 0.1;
                if count_in_beats > 0.1 { self.synth.clear_timeline(); }
                if let Ok(mut guard) = self.input_rx.try_lock() {
                    if let Some(ref mut rx) = *guard {
                        rx.clear();
                    }
                }
                self.input_phase = 0;
                self.record_tx = tx;
                self.record_gate = Some(gate);
                self.recorded_samples = 0;
                self.live_input_peak = 0.0;
                self.count_in_total_beats = count_in_beats.max(0.0);
                if count_in_beats > 0.1 {
                    let secs = count_in_beats * 60.0 / self.bpm;
                    self.count_in_samples_left = (secs * self.sample_rate).round() as u64;
                    self.count_in_click_pos = 0;
                    self.recording = false;
                    self.playing = true;
                } else {
                    self.count_in_samples_left = 0;
                    self.recording = true;
                    self.playing = true;
                }
            }
            EngineCommand::SeekBeats(beats) => {
                self.reset_monitor_measurement();
                let secs = beats.max(0.0) * 60.0 / self.bpm;
                self.playhead_samples = (secs * self.sample_rate) as u64;
                self.synth.clear_timeline();
                self.chase_midi = true;
            }
            EngineCommand::SetBpm(bpm) => {
                let current_beats = (self.playhead_samples as f64 / self.sample_rate) * self.bpm / 60.0;
                self.bpm = bpm.clamp(30.0, 300.0);
                self.playhead_samples = ((current_beats * 60.0 / self.bpm) * self.sample_rate) as u64;
                for rack in &mut self.racks {
                    rack.sync_bpm(self.bpm);
                }
            }
            EngineCommand::SetLoop {
                enabled,
                start_beat,
                end_beat,
            } => {
                self.loop_enabled = enabled;
                self.loop_start = start_beat.max(0.0);
                self.loop_end = end_beat.max(self.loop_start + 0.0625);
            }
            EngineCommand::SetMetronome(m) => self.metronome = m,
            EngineCommand::SetLowLatency(ll) => {
                self.low_latency = ll;
                for rack in &mut self.racks {
                    rack.set_low_latency(ll);
                }
            }
            EngineCommand::SetMonoCheck(m) => self.mono_check = m,
            EngineCommand::SetReferenceMode {
                active_b,
                match_gain_db,
                auto_match,
            } => {
                if self.ref_b != active_b { self.reset_monitor_measurement(); }
                self.ref_b = active_b;
                self.ref_match_lin = if auto_match {
                    match_gain_linear(match_gain_db, self.graph.ref_ceiling_db)
                } else {
                    1.0
                };
            }
            EngineCommand::SetDirectMonitoring(dm) => self.direct_monitoring = dm,
            EngineCommand::SetTrackGain {
                index,
                trim_db,
                fader_db,
                pan,
                mute,
                solo,
                phase_invert,
            } => {
                if let Some(trk) = self.graph.tracks.get_mut(index) {
                    trk.trim_lin = db_to_lin(trim_db);
                    trk.fader_lin = db_to_lin(fader_db);
                    trk.pan = pan.clamp(-1.0, 1.0);
                    if trk.mute != mute || trk.solo != solo {
                        self.solo_planned_for = None;
                    }
                    trk.mute = mute;
                    trk.solo = solo;
                    trk.phase = if phase_invert { -1.0 } else { 1.0 };
                }
            }
            EngineCommand::SetTrackPluginMode {
                track_index,
                slot,
                mode,
            } => {
                if let Some(rack) = self.racks.get_mut(track_index) {
                    if let Some(s) = rack.slots.get_mut(slot) {
                        s.mode = mode;
                    }
                }
            }
            EngineCommand::SetTrackPluginParam { .. } => {}
            // FIFO marker after SwapGraph. The fallback clock processes commands
            // too, but only a hardware callback can confirm playback readiness.
            EngineCommand::ConfirmSession(status) => {
                status.store(if emit_sound { 1 } else { 2 }, Ordering::Release);
            }
            EngineCommand::SwapGraph(next_graph) => {
                self.solo_planned_for = None;
                self.bpm = next_graph.bpm.clamp(30.0, 300.0);
                self.time_sig_num = next_graph.time_sig_num.max(1);
                self.loop_enabled = next_graph.loop_enabled;
                self.loop_start = next_graph.loop_start_beat.max(0.0);
                self.loop_end = next_graph.loop_end_beat.max(self.loop_start + 0.0625);
                if let Some(enabled) = next_graph.metronome_enabled {
                    self.metronome = enabled;
                }
                if next_graph.new_project || self.ref_b != next_graph.ref_active_b
                    || (self.ref_b && !matches!((&self.graph.ref_audio, &next_graph.ref_audio),
                        (Some(prev), Some(next)) if Arc::ptr_eq(prev, next)))
                {
                    self.reset_monitor_measurement();
                }
                self.ref_b = next_graph.ref_active_b;
                self.ref_match_lin = next_graph.ref_match_lin;

                for (idx, trk) in next_graph.tracks.iter().enumerate() {
                    if let Some(rack) = self.racks.get_mut(idx) {
                        rack.sync_from_configs(&trk.inserts, self.bpm);
                        rack.set_low_latency(self.low_latency);
                    }
                }
                next_graph.live_midi.remap(&self.graph.live_midi, &mut self.synth);
                if !next_graph.live_midi.retains_any(&self.graph.live_midi) {
                    self.sustain_down = false;
                    self.pitch_bend_semitones = 0.0;
                }
                next_graph.midi_timeline.reconcile(&mut self.synth);
                let mut old = std::mem::replace(&mut self.graph, next_graph);
                // Racks outlive graph swaps. If the new session has fewer
                // tracks, no later update would clear the abandoned slots.
                // Move their allocations intact to the existing graph reaper;
                // the old graph reserved one entry per former track.
                for rack in self.racks.iter_mut().take(old.tracks.len()).skip(self.graph.tracks.len()) {
                    if !rack.slots.is_empty() {
                        debug_assert!(old.retired_rack_slots.len() < old.retired_rack_slots.capacity());
                        old.retired_rack_slots.push(std::mem::take(&mut rack.slots));
                    }
                }
                let _ = self.reaper_tx.try_send(old);
            }
        }
    }

    /// Invoked strictly inside the real-time audio callback (zero heap allocs for normal block sizes).
    pub fn process_interleaved(&mut self, output: &mut [f32], channels: usize, emit_sound: bool) {
        let ch = channels.max(1);
        // Stop the old take before applying commands for a later take, even
        // if all command slots were occupied when the artist pressed Stop.
        self.honor_recording_stop();
        while let Some(cmd) = self.deferred_graph.take().map(EngineCommand::SwapGraph)
            .or_else(|| self.cmd_rx.try_recv().ok())
        {
            match cmd {
                // This callback is the only producer. If the reaper is behind,
                // keep playing rather than free a song's PCM on the audio thread.
                // Leave later commands (especially confirmation) in FIFO order.
                EngineCommand::SwapGraph(graph) if self.reaper_tx.is_full() => {
                    self.deferred_graph = Some(graph);
                    break;
                }
                cmd => self.apply_command(cmd, emit_sound),
            }
        }
        self.honor_recording_stop();
        let mut remaining = output;
        while !remaining.is_empty() {
            let mut count = remaining.len();
            if self.playing && self.loop_enabled && self.count_in_samples_left == 0 {
                let end = (self.loop_end * 60.0 / self.bpm * self.sample_rate) as u64;
                if end > self.playhead_samples {
                    let frames = (end - self.playhead_samples).min((count / ch) as u64) as usize;
                    if frames > 0 { count = count.min(frames * ch); }
                }
            }
            let (block, rest) = remaining.split_at_mut(count);
            self.render_interleaved_block(block, ch, emit_sound);
            remaining = rest;
        }
    }

    fn render_interleaved_block(&mut self, output: &mut [f32], ch: usize, emit_sound: bool) {
        let t0 = Instant::now();
        let n = output.len() / ch;
        self.ensure_block_capacity(n);
        // Claim the block before consuming its live input. A Stop arriving
        // mid-capture then keeps that full block, including the final frame.
        let record_lease = if self.recording && self.count_in_samples_left == 0 {
            self.record_gate.as_ref().and_then(|gate| gate.begin_write())
        } else {
            None
        };

        // Monitor and record the same rate-matched stereo signal.
        let mut input_len_frames = 0;
        if let Ok(mut guard) = self.input_rx.try_lock() {
            if let Some(rx) = guard.as_mut() {
                input_len_frames = read_live_input(
                    rx,
                    &mut self.input_scratch[..n * 2],
                    self.input_sr.load(Ordering::Relaxed).max(8_000),
                    self.sample_rate as u32,
                    &mut self.input_phase,
                );
            }
        }
        let block_in_peak = self.input_scratch[..input_len_frames * 2]
            .iter()
            .fold(0.0_f32, |peak, sample| peak.max(sample.abs()));
        self.live_input_peak = if block_in_peak > self.live_input_peak {
            block_in_peak
        } else {
            (self.live_input_peak * 0.88).max(block_in_peak)
        };

        // Write live mic/line input to disk recorder when actively recording
        if let Some(lease) = record_lease {
            if let Some(ref mut rec_tx) = self.record_tx {
                if self.recorded_samples == 0 && n != 0 {
                    let samples_per_beat = self.sample_rate * 60.0 / self.bpm.max(30.0);
                    lease.mark_capture_start(self.playhead_samples as f64 / samples_per_beat);
                }
                for f in 0..n {
                    let (il, ir) = if f < input_len_frames {
                        (self.input_scratch[f * 2], self.input_scratch[f * 2 + 1])
                    } else {
                        (0.0, 0.0)
                    };
                    push_stereo(rec_tx, il, ir);
                }
                self.recorded_samples += n as u64;
            }
        }

        // Drain hardware & virtual MIDI events into polyphonic SynthBank
        while let Ok(evt) = self.midi_rx.try_recv() {
            let Some(track_idx) = self.graph.live_midi.index(evt.target_track_key) else { continue; };
            let patch = self.graph.tracks[track_idx].synth_patch;
            match evt.message {
                MidiMessage::NoteOn { note, velocity, .. } => {
                    self.synth.note_on(track_idx, note, velocity, patch);
                }
                MidiMessage::NoteOff { note, .. } => {
                    self.synth.note_off(track_idx, note, self.sustain_down);
                }
                MidiMessage::ControlChange { controller, value, .. } => {
                    if controller == 64 {
                        self.sustain_down = value >= 64;
                        if !self.sustain_down {
                            self.synth.release_sustained();
                        }
                    } else if controller == 120 || controller == 123 {
                        // A controller reset should not silence the arrangement.
                        self.sustain_down = false;
                        self.pitch_bend_semitones = 0.0;
                        self.synth.clear_input(track_idx);
                    }
                }
                MidiMessage::PitchBend { value, .. } => {
                    self.pitch_bend_semitones = (value as f32 / 8192.0) * 2.0;
                }
                _ => {}
            }
        }

        let track_count = self.graph.tracks.len().min(MAX_MIX_TRACKS);
        for t in 0..track_count {
            self.track_bufs_l[t][..n].fill(0.0);
            self.track_bufs_r[t][..n].fill(0.0);
            self.track_gr[t] = 0.0;
        }
        self.master_l[..n].fill(0.0);
        self.master_r[..n].fill(0.0);

        let counting_in = self.count_in_samples_left > 0;
        let active_roll = self.playing && !counting_in;
        let samples_per_beat = self.sample_rate * 60.0 / self.bpm.max(30.0);
        let beat_start = self.playhead_samples as f64 / samples_per_beat;
        let beat_end = (self.playhead_samples + n as u64) as f64 / samples_per_beat;

        // 1. Render audio regions into per-track buffers
        if active_roll {
            for region in &self.graph.regions {
                if region.muted || region.is_midi || region.track_index >= track_count {
                    continue;
                }
                let reg_end = region.start_beat + region.duration_beats;
                if beat_end <= region.start_beat || beat_start >= reg_end {
                    continue;
                }

                let t_idx = region.track_index;
                for i in 0..n {
                    let b = (self.playhead_samples + i as u64) as f64 / samples_per_beat;
                    if b < region.start_beat || b >= reg_end {
                        continue;
                    }
                    let rel_beat = b - region.start_beat;

                    let Some((sl, sr_s)) = region.audio_sample(rel_beat, self.bpm) else { continue };
                    self.track_bufs_l[t_idx][i] += sl;
                    self.track_bufs_r[t_idx][i] += sr_s;
                }
            }
        }

        // 2–3. Render MIDI with exact note boundaries, including live keys
        // while stopped. The same clock drives offline master and stem export.
        if self.chase_midi && active_roll && n > 0 {
            self.graph.midi_timeline.chase(
                &mut self.synth, &self.graph.tracks[..track_count],
                self.playhead_samples, samples_per_beat,
            );
            self.chase_midi = false;
        }
        self.graph.midi_timeline.render(MidiBlock {
            synth: &mut self.synth,
            tracks: &self.graph.tracks[..track_count],
            left: &mut self.track_bufs_l,
            right: &mut self.track_bufs_r,
            first_frame: self.playhead_samples, frames: n, samples_per_beat,
            sample_rate: self.sample_rate as f32, pitch_bend: self.pitch_bend_semitones,
            rolling: active_roll,
        });

        // 4. Direct input monitoring on armed audio tracks with Input Monitor enabled
        if self.direct_monitoring && input_len_frames > 0 {
            for t in 0..track_count {
                let trk = &self.graph.tracks[t];
                if trk.kind == TrackKindRt::Audio && trk.record_arm && trk.input_monitor {
                    for i in 0..n.min(input_len_frames) {
                        self.track_bufs_l[t][i] += self.input_scratch[i * 2];
                        self.track_bufs_r[t][i] += self.input_scratch[i * 2 + 1];
                    }
                }
            }
        }

        crate::dsp::plugins::capture_sidechain_keys(&self.track_bufs_l[..track_count], &self.track_bufs_r[..track_count], &mut self.sidechain_keys[..track_count], n);

        let key_count = track_count + self.graph.aux_keys.as_ref().map_or(0, AuxKeys::silence_count);
        if key_count > track_count {
            self.sidechain_keys[track_count][..n].fill(0.0);
        }

        // 5. Rebuild once after a graph swap or a batch of mute/solo commands.
        let solo = &mut self.solo_routes[..track_count];
        if self.solo_planned_for != Some(track_count) {
            plan_solo(&self.graph.tracks[..track_count], &self.graph.aux_order, solo);
            self.solo_planned_for = Some(track_count);
        }

        // 6–7. Process racks and completed Aux inputs in dependency order.
        for step in mix_steps(self.graph.aux_keys.as_ref(), &self.graph.tracks[..track_count], &self.graph.aux_order) {
            let t = match step {
                MixStep::AuxKey(t) => {
                    crate::dsp::plugins::capture_sidechain_key(
                        &self.track_bufs_l[t][..n], &self.track_bufs_r[t][..n], &mut self.sidechain_keys[t][..n],
                    );
                    continue;
                }
                MixStep::Rack(t) if t < track_count => t,
                _ => continue,
            };
            let trk = &self.graph.tracks[t];
            if trk.kind == TrackKindRt::Aux {
                let muted = trk.mute;
                for i in 0..n { self.track_bufs_l[t][i] *= trk.trim_lin; self.track_bufs_r[t][i] *= trk.trim_lin; }
                let gr_db = self.racks[t].process_block(
                    &mut self.track_bufs_l[t][..n],
                    &mut self.track_bufs_r[t][..n],
                    active_roll.then_some((beat_start,samples_per_beat)),
                    &self.sidechain_keys[..key_count],
                );
                self.track_gr[t] = gr_db;

                let level = if trk.automation_enabled {
                    eval_automation_db(&trk.automation_points, beat_start).map(db_to_lin).unwrap_or(trk.fader_lin)
                } else { trk.fader_lin };
                let fader = if muted { 0.0 } else { level * trk.phase };
                for send in &trk.sends {
                    let dst = send.target_bus_index;
                    if muted || !send.enabled || dst == t || dst >= track_count
                        || self.graph.tracks[dst].kind != TrackKindRt::Aux || !solo[t].allows_send(solo[dst]) { continue; }
                    let gain = db_to_lin(send.level_db) * if send.pre_fader { 1.0 } else { fader };
                    for i in 0..n {
                        let left = self.track_bufs_l[t][i] * gain;
                        let right = self.track_bufs_r[t][i] * gain;
                        self.track_bufs_l[dst][i] += left;
                        self.track_bufs_r[dst][i] += right;
                    }
                }
                let pan_angle = (trk.pan + 1.0) * std::f32::consts::FRAC_PI_4;
                let fader = if solo[t].allows_output(trk.output_bus_index, solo) { fader } else { 0.0 };
                let pan_l = pan_angle.cos() * fader;
                let pan_r = pan_angle.sin() * fader;
                let downstream_aux = trk.output_bus_index.filter(|&dst| {
                    dst != t && dst < track_count && self.graph.tracks[dst].kind == TrackKindRt::Aux
                });

                let mut pk_l = 0.0_f32;
                let mut pk_r = 0.0_f32;
                let mut sq_l = 0.0_f32;
                let mut sq_r = 0.0_f32;
                for i in 0..n {
                    let fl = self.track_bufs_l[t][i] * pan_l;
                    let fr = self.track_bufs_r[t][i] * pan_r;
                    pk_l = pk_l.max(fl.abs());
                    pk_r = pk_r.max(fr.abs());
                    sq_l += fl * fl;
                    sq_r += fr * fr;
                    if let Some(dst) = downstream_aux {
                        self.track_bufs_l[dst][i] += fl;
                        self.track_bufs_r[dst][i] += fr;
                    } else {
                        self.master_l[i] += fl;
                        self.master_r[i] += fr;
                    }
                }
                self.track_peak_l[t] = lin_to_db(pk_l);
                self.track_peak_r[t] = lin_to_db(pk_r);
                self.track_rms_l[t] = lin_to_db((sq_l / n.max(1) as f32).sqrt());
                self.track_rms_r[t] = lin_to_db((sq_r / n.max(1) as f32).sqrt());
                continue;
            }

            let muted = trk.mute;

            // Apply input trim & polarity
            let pre_gain = trk.trim_lin * trk.phase;
            for i in 0..n {
                self.track_bufs_l[t][i] *= pre_gain;
                self.track_bufs_r[t][i] *= pre_gain;
            }

            // Use pre-insert keys independent of track order.
            let gr_db = self.racks[t].process_block(
                &mut self.track_bufs_l[t][..n],
                &mut self.track_bufs_r[t][..n],
                active_roll.then_some((beat_start,samples_per_beat)),
                &self.sidechain_keys[..key_count],
            );
            self.track_gr[t] = gr_db;

            // Compute VCA fader offset + Automation override
            let vca_lin = trk
                .group_id
                .as_deref()
                .and_then(|gid| {
                    self.graph.tracks[..track_count]
                        .iter()
                        .find(|v| v.kind == TrackKindRt::Vca && v.vca_target_group.as_deref() == Some(gid))
                        .map(|v| if v.mute { 0.0 } else { v.fader_lin })
                })
                .unwrap_or(1.0);

            let auto_fader_lin = if trk.automation_enabled && active_roll {
                eval_automation_db(&trk.automation_points, beat_start)
                    .map(db_to_lin)
                    .unwrap_or(trk.fader_lin)
            } else {
                trk.fader_lin
            };

            let post_fader_gain = if muted { 0.0 } else { auto_fader_lin * vca_lin };
            let pan_angle = (trk.pan + 1.0) * std::f32::consts::FRAC_PI_4;
            let pan_l = pan_angle.cos();
            let pan_r = pan_angle.sin();

            // Pre-fader & Post-fader Sends into Aux buses
            for snd in &trk.sends {
                if !snd.enabled || muted || snd.target_bus_index >= track_count || snd.target_bus_index == t
                    || !solo[t].allows_send(solo[snd.target_bus_index]) {
                    continue;
                }
                let s_lin = db_to_lin(snd.level_db) * if snd.pre_fader { 1.0 } else { post_fader_gain };
                let dst = snd.target_bus_index;
                for i in 0..n {
                    let sl = self.track_bufs_l[t][i] * s_lin;
                    let sr_s = self.track_bufs_r[t][i] * s_lin;
                    self.track_bufs_l[dst][i] += sl;
                    self.track_bufs_r[dst][i] += sr_s;
                }
            }

            let post_fader_gain = if solo[t].allows_output(trk.output_bus_index, solo) { post_fader_gain } else { 0.0 };
            // Apply fader + pan & measure post-fader track meter
            let mut pk_l = 0.0_f32;
            let mut pk_r = 0.0_f32;
            let mut sq_l = 0.0_f32;
            let mut sq_r = 0.0_f32;
            let dest_bus = trk.output_bus_index;

            for i in 0..n {
                let fl = self.track_bufs_l[t][i] * post_fader_gain * pan_l;
                let fr = self.track_bufs_r[t][i] * post_fader_gain * pan_r;
                pk_l = pk_l.max(fl.abs());
                pk_r = pk_r.max(fr.abs());
                sq_l += fl * fl;
                sq_r += fr * fr;

                if let Some(bus_idx) = dest_bus {
                    if bus_idx < track_count
                        && bus_idx != t
                        && self.graph.tracks[bus_idx].kind == TrackKindRt::Aux
                    {
                        self.track_bufs_l[bus_idx][i] += fl;
                        self.track_bufs_r[bus_idx][i] += fr;
                        continue;
                    }
                }
                self.master_l[i] += fl;
                self.master_r[i] += fr;
            }
            if trk.record_arm && (self.recording || trk.input_monitor || block_in_peak > 1.0e-5) {
                pk_l = pk_l.max(block_in_peak);
                pk_r = pk_r.max(block_in_peak);
            }
            self.track_peak_l[t] = lin_to_db(pk_l);
            self.track_peak_r[t] = lin_to_db(pk_r);
            self.track_rms_l[t] = lin_to_db((sq_l / n.max(1) as f32).sqrt());
            self.track_rms_r[t] = lin_to_db((sq_r / n.max(1) as f32).sqrt());
        }

        // 8. Metronome click synthesis (count-in OR active playback with metronome enabled)
        // Keep A's metronome in the fade instead of cutting it off abruptly.
        if (counting_in || (active_roll && self.metronome))
            && (!self.ref_b || (active_roll && self.reference_monitor.mixing_a())) {
            let spb_f = samples_per_beat.max(1.0);
            let click_len_f = (self.sample_rate * 0.028).max(32.0);
            let tsig = (self.time_sig_num as u64).max(1);
            for i in 0..n {
                let pos_f = if counting_in {
                    (self.count_in_click_pos + i as u64) as f64
                } else {
                    (self.playhead_samples + i as u64) as f64
                };
                let beat_idx = (pos_f / spb_f).floor() as u64;
                let in_beat_sample = pos_f - (beat_idx as f64 * spb_f);
                if in_beat_sample < click_len_f {
                    let is_downbeat = beat_idx % tsig == 0;
                    let click_t = (in_beat_sample / self.sample_rate) as f32;
                    let freq = if is_downbeat { 1760.0_f32 } else { 1174.66_f32 };
                    let env = (-click_t * 145.0).exp();
                    let click = (click_t * freq * std::f32::consts::TAU).sin()
                        * env
                        * if is_downbeat { 0.44 } else { 0.30 };
                    self.master_l[i] += click;
                    self.master_r[i] += click;
                }
            }
        }

        // 9. Master Bus DSP rack + fader
        let master_idx = self.graph.tracks[..track_count]
            .iter()
            .position(|t| t.kind == TrackKindRt::Master);
        let master_gr_db = if let Some(m_idx) = master_idx {
            let trk = &self.graph.tracks[m_idx];
            let m_gain = if trk.mute { 0.0 } else { trk.fader_lin * trk.phase * trk.trim_lin };
            for i in 0..n {
                // Fold any direct buffer signal that landed on master track slot
                self.master_l[i] = (self.master_l[i] + self.track_bufs_l[m_idx][i]) * m_gain;
                self.master_r[i] = (self.master_r[i] + self.track_bufs_r[m_idx][i]) * m_gain;
            }
            let gr = self.racks[m_idx].process_block(
                &mut self.master_l[..n],
                &mut self.master_r[..n],
                active_roll.then_some((beat_start,samples_per_beat)),
                &self.sidechain_keys[..key_count],
            );
            self.track_gr[m_idx] = gr;
            gr
        } else {
            0.0
        };

        // 10. Slew live A/B changes and level-match bypass in the monitor
        // path, never in the recorded PCM or the offline master bounce.
        let reference = self.graph.ref_audio.as_deref().filter(|r| !r.left.is_empty());
        if !active_roll {
            self.reference_monitor = ReferenceMonitor::default();
            if self.ref_b && reference.is_some() {
                self.master_l[..n].fill(0.0);
                self.master_r[..n].fill(0.0);
            }
        } else {
            // No B media means exact A passthrough. Never leave a partly
            // completed fade suspended until an unrelated file reappears.
            if reference.is_none() && !self.reference_monitor.only_a() {
                self.reference_monitor = ReferenceMonitor::default();
            }
            self.reference_monitor.select(
                self.ref_b && reference.is_some(), self.ref_match_lin, self.sample_rate,
            );
            if let Some(buf) = reference.filter(|_| !self.reference_monitor.only_a()) {
                let secs0 = self.playhead_samples as f64 / self.sample_rate;
                let scale = buf.sample_rate as f64 / self.sample_rate;
                for i in 0..n {
                    let idx = (secs0 * buf.sample_rate as f64 + i as f64 * scale)
                        % buf.left.len() as f64;
                    let (rl, rr) = sample_audio_at(buf, idx);
                    let [a, b] = self.reference_monitor.next_frame();
                    if a == 0.0 {
                        self.master_l[i] = rl * b;
                        self.master_r[i] = rr * b;
                    } else {
                        self.master_l[i] = self.master_l[i] * a + rl * b;
                        self.master_r[i] = self.master_r[i] * a + rr * b;
                    }
                }
            }
        }

        // 11. Mono check, output write, FFT ring fill, and EBU R128 measurement
        let mut peak_l = 0.0_f32;
        let mut peak_r = 0.0_f32;
        let mut sum_sq_l = 0.0_f32;
        let mut sum_sq_r = 0.0_f32;
        let mut sum_lr = 0.0_f32;

        // Linked gain reduction applies to live Logic monitoring only. Keep
        // conservative headroom and avoid hard clipping summed or unstable FX.
        let release = 1.0 / (self.sample_rate as f32 * 0.25);
        for i in 0..n {
            let (mut l, mut r) = (self.master_l[i], self.master_r[i]);
            if !l.is_finite() || !r.is_finite() {
                l = 0.0;
                r = 0.0;
            }
            if self.graph.logic_monitor {
                let peak = l.abs().max(r.abs());
                self.monitor_gain += (0.5 - self.monitor_gain) * release;
                self.monitor_gain = self.monitor_gain.min(0.5).min(0.25 / peak.max(0.001));
                l *= self.monitor_gain;
                r *= self.monitor_gain;
            } else {
                l = l.clamp(-1.5, 1.5);
                r = r.clamp(-1.5, 1.5);
            }
            if self.mono_check {
                let mid = (l + r) * 0.5;
                l = mid;
                r = mid;
            }
            self.master_l[i] = l;
            self.master_r[i] = r;

            peak_l = peak_l.max(l.abs());
            peak_r = peak_r.max(r.abs());
            sum_sq_l += l * l;
            sum_sq_r += r * r;
            sum_lr += l * r;

            self.fft_ring[self.fft_ring_pos] = (l + r) * 0.5;
            self.fft_ring_pos = (self.fft_ring_pos + 1) % FFT_WINDOW_SIZE;

            let out_l = if emit_sound { l.clamp(-1.0, 1.0) } else { 0.0 };
            let out_r = if emit_sound { r.clamp(-1.0, 1.0) } else { 0.0 };
            if ch >= 2 {
                output[i * ch] = out_l;
                output[i * ch + 1] = out_r;
                for extra in 2..ch {
                    output[i * ch + extra] = 0.0;
                }
            } else {
                output[i] = (out_l + out_r) * 0.5;
            }
        }

        if let Some(m_idx) = master_idx {
            self.track_peak_l[m_idx] = lin_to_db(peak_l);
            self.track_peak_r[m_idx] = lin_to_db(peak_r);
            self.track_rms_l[m_idx] = lin_to_db((sum_sq_l / n.max(1) as f32).sqrt());
            self.track_rms_r[m_idx] = lin_to_db((sum_sq_r / n.max(1) as f32).sqrt());
        }

        // Keep integrated loudness/LRA available after the user stops.
        // Only the separate, short peak interpolator needs resetting.
        let slices: [&[f32]; 2] = [&self.master_l[..n], &self.master_r[..n]];
        if let Some(meter) = &mut self.ebur {
            let _ = meter.add_frames_planar_f32(&slices);
        }
        // Coalesce Stop / switch / Play in a single callback. In addition
        // to the peak accumulator, reset the interpolator's old sample tail
        // in place or it can still contaminate the next source's peak.
        if self.meter_reset_pending {
            self.meter_reset_pending = false;
            self.meter_epoch = self.meter_epoch.wrapping_add(1);
            if let Some(meter) = &mut self.peak_meter { meter.reset(); }
        }
        if let Some(meter) = &mut self.peak_meter {
            if meter.add_frames_planar_f32(&slices).is_ok() {
                // Use the oversampled peak of every callback, not the raw
                // sample peak of whichever block happens to trigger the UI.
                if let (Ok(l), Ok(r)) = (meter.prev_true_peak(0), meter.prev_true_peak(1)) {
                    let peak = l.max(r) as f32;
                    if peak.is_finite() {
                        self.unpublished_true_peak = Some(self.unpublished_true_peak.unwrap_or(0.0).max(peak));
                    }
                }
            }
        }

        // 12. Advance count-in or playhead & honor loop bounds
        if counting_in {
            if self.count_in_samples_left <= n as u64 {
                self.count_in_samples_left = 0;
                if let Ok(mut guard) = self.input_rx.try_lock() {
                    if let Some(ref mut rx) = *guard {
                        rx.clear();
                    }
                }
                self.recorded_samples = 0;
                self.input_phase = 0;
                self.recording = self.record_tx.is_some();
            } else {
                self.count_in_samples_left -= n as u64;
                self.count_in_click_pos += n as u64;
            }
        } else if self.playing {
            let prev_samples = self.playhead_samples;
            self.playhead_samples += n as u64;
            if self.loop_enabled {
                let end_samples = (self.loop_end * 60.0 / self.bpm * self.sample_rate) as u64;
                let start_samples = (self.loop_start * 60.0 / self.bpm * self.sample_rate) as u64;
                if end_samples > start_samples
                    && prev_samples < end_samples
                    && self.playhead_samples >= end_samples
                {
                    self.playhead_samples = start_samples;
                    self.synth.clear_timeline();
                    self.chase_midi = true;
                }
            }
        }

        // 13. Emit real 60Hz binary telemetry snapshot
        self.frame_counter = self.frame_counter.wrapping_add(1);
        let blocks_per_telemetry = ((self.sample_rate / n.max(1) as f64) / 60.0).max(1.0) as u32;
        if self.frame_counter % blocks_per_telemetry == 0 {
            // Real 1024-pt Hann-windowed rustfft 64-bin spectrum
            for k in 0..FFT_WINDOW_SIZE {
                let idx = (self.fft_ring_pos + k) % FFT_WINDOW_SIZE;
                self.fft_buf[k] = Complex::new(self.fft_ring[idx] * self.fft_hann[k], 0.0);
            }
            self.fft_plan.process_with_scratch(&mut self.fft_buf, &mut self.fft_scratch);

            let nyquist = self.sample_rate as f32 * 0.5;
            let bin_hz = self.sample_rate as f32 / FFT_WINDOW_SIZE as f32;
            for b in 0..FFT_BIN_COUNT {
                let frac = b as f32 / (FFT_BIN_COUNT - 1) as f32;
                let freq = 20.0 * (nyquist.min(20_000.0) / 20.0).powf(frac);
                let center_bin = ((freq / bin_hz).round() as usize).clamp(1, FFT_WINDOW_SIZE / 2 - 1);
                let lo = center_bin.saturating_sub(1).max(1);
                let hi = (center_bin + 1).min(FFT_WINDOW_SIZE / 2 - 1);
                let mut mag = 0.0_f32;
                for k in lo..=hi {
                    mag = mag.max(self.fft_buf[k].norm() / (FFT_WINDOW_SIZE as f32 * 0.25));
                }
                let db = lin_to_db(mag);
                self.fft_smoothed[b] = if db > self.fft_smoothed[b] {
                    self.fft_smoothed[b] + (db - self.fft_smoothed[b]) * 0.65
                } else {
                    (self.fft_smoothed[b] - 2.4).max(-96.0)
                };
            }

            let secs = self.playhead_samples as f64 / self.sample_rate;
            let beats = secs * self.bpm / 60.0;
            let budget_us = (n as f64 / self.sample_rate) * 1_000_000.0;
            let cpu_pct = ((t0.elapsed().as_micros() as f64 / budget_us.max(1.0)) * 100.0) as f32;
            let denom = (sum_sq_l * sum_sq_r).sqrt();
            let corr = if denom > 1.0e-8 {
                (sum_lr / denom).clamp(-1.0, 1.0)
            } else {
                1.0
            };

            let mut snap = TelemetrySnapshot {
                meter_epoch: self.meter_epoch,
                playhead_beats: beats,
                playhead_seconds: secs,
                flags: (self.playing as u32)
                    | ((self.recording as u32) << 1)
                    | ((self.loop_enabled as u32) << 2)
                    | ((self.mono_check as u32) << 3)
                    | ((self.ref_b as u32) << 4)
                    | ((self.low_latency as u32) << 5)
                    | (((self.count_in_samples_left > 0) as u32) << 6),
                dsp_cpu_percent: cpu_pct.clamp(0.0, 100.0),
                master_peak_l: lin_to_db(peak_l),
                master_peak_r: lin_to_db(peak_r),
                master_rms_l: lin_to_db((sum_sq_l / n.max(1) as f32).sqrt()),
                master_rms_r: lin_to_db((sum_sq_r / n.max(1) as f32).sqrt()),
                master_gr_db,
                phase_correlation: corr,
                lufs_momentary: self.ebur.as_ref().and_then(|m| m.loudness_momentary().ok()).unwrap_or(-70.0) as f32,
                lufs_short_term: self.ebur.as_ref().and_then(|m| m.loudness_shortterm().ok()).unwrap_or(-70.0) as f32,
                lufs_integrated: self.ebur.as_ref().and_then(|m| m.loudness_global().ok()).unwrap_or(-70.0) as f32,
                lra_lu: self.ebur.as_ref().and_then(|m| m.loudness_range().ok()).unwrap_or(0.0) as f32,
                // A missing meter is unavailable, not a sample-peak estimate.
                true_peak_dbtp: self.unpublished_true_peak.map_or(f32::NAN, |peak| {
                    if peak > 0.0 { (20.0 * peak.log10()).max(-96.0) } else { -96.0 }
                }),
                track_count: track_count.min(MAX_TELEMETRY_TRACKS) as u32,
                tracks: [TrackMeterSample::default(); MAX_TELEMETRY_TRACKS],
                fft_bins: self.fft_smoothed,
                goniometer: [(0.0, 0.0); GONIOMETER_POINTS],
                count_in_beats_left: if self.count_in_samples_left > 0 {
                    (self.count_in_samples_left as f64 / samples_per_beat.max(1.0)) as f32
                } else {
                    0.0
                },
                count_in_total_beats: self.count_in_total_beats as f32,
                input_peak: self.live_input_peak,
                recorded_seconds: self.recorded_samples as f32 / self.sample_rate.max(1.0) as f32,
            };

            for t in 0..track_count.min(MAX_TELEMETRY_TRACKS) {
                snap.tracks[t] = TrackMeterSample {
                    peak_l: self.track_peak_l[t],
                    peak_r: self.track_peak_r[t],
                    rms_l: self.track_rms_l[t],
                    rms_r: self.track_rms_r[t],
                    gr_db: self.track_gr[t],
                };
            }

            let step = (n / GONIOMETER_POINTS).max(1);
            for g in 0..GONIOMETER_POINTS {
                let idx = (g * step).min(n.saturating_sub(1));
                snap.goniometer[g] = (self.master_l[idx], self.master_r[idx]);
            }

            if self.telemetry_tx.try_push(snap).is_ok() {
                self.unpublished_true_peak = None;
            }
        }
    }
}

struct ActiveStreams {
    _out_stream: Option<cpal::Stream>,
    _in_stream: Option<cpal::Stream>,
    fallback_stop: Option<Arc<AtomicBool>>,
    fallback_handle: Option<JoinHandle<()>>,
    active_output_name: String,
    active_input_name: String,
    active_sample_rate: u32,
    stream_active: bool,
}

impl ActiveStreams {
    fn shutdown(&mut self) {
        if let Some(flag) = self.fallback_stop.take() {
            flag.store(false, Ordering::Relaxed);
        }
        if let Some(h) = self.fallback_handle.take() {
            let _ = h.join();
        }
        self._out_stream = None;
        self._in_stream = None;
        self.stream_active = false;
    }
}

enum SupervisorCmd {
    Configure(AudioDeviceConfig, Sender<AudioDeviceInventory>),
    Query(Sender<AudioDeviceInventory>),
    Shutdown(Sender<()>),
}

struct ActiveRecording {
    recorder: DiskRecorder,
    absolute_wav: PathBuf,
    relative_wav: String,
    sample_rate: u32,
    gate: Arc<RecordingGate>,
}

const RECORDING_STOP_WAIT: Duration = Duration::from_millis(200);

const RECORDING_DEVICE_LOCKED: &str =
    "Stop recording and let the take finish before changing audio devices.";

pub struct AudioEngineHandle {
    pub cmd_tx: Sender<EngineCommand>,
    pub midi_tx: Sender<RoutedMidiEvent>,
    pub telemetry_rx: Mutex<ringbuf::HeapCons<TelemetrySnapshot>>,
    pub running: Arc<AtomicBool>,
    pub config: Mutex<AudioDeviceConfig>,

    supervisor_tx: Sender<SupervisorCmd>,
    active_sr: Arc<std::sync::atomic::AtomicU32>,
    audio_cache: DecodedAudioCache,
    active_recorder: Arc<Mutex<Option<ActiveRecording>>>,
    last_session: Mutex<Option<MixSessionSyncPayload>>,
}

impl AudioEngineHandle {
    pub fn init(mut config: AudioDeviceConfig) -> Self {
        let (cmd_tx, cmd_rx) = bounded::<EngineCommand>(1024);
        let (midi_tx, midi_rx) = bounded::<RoutedMidiEvent>(2048);
        let telemetry_rb = HeapRb::<TelemetrySnapshot>::new(64);
        let (telemetry_tx, telemetry_rx) = telemetry_rb.split();
        let input_rx: Arc<Mutex<Option<ringbuf::HeapCons<f32>>>> = Arc::new(Mutex::new(None));
        let (reaper_tx, reaper_rx) = bounded::<PreparedGraph>(32);

        thread::spawn(move || {
            while let Ok(old_graph) = reaper_rx.recv() {
                drop(old_graph);
            }
        });

        let rt = Arc::new(Mutex::new(RtProcessor::new(
            config.sample_rate,
            4096,
            cmd_rx,
            midi_rx,
            telemetry_tx,
            Arc::clone(&input_rx),
            reaper_tx,
        )));
        let in_sr_slot = rt
            .lock()
            .map(|r| r.input_sr_arc())
            .unwrap_or_else(|_| Arc::new(AtomicU32::new(config.sample_rate.max(44_100))));

        let running = Arc::new(AtomicBool::new(true));
        let active_sr = Arc::new(std::sync::atomic::AtomicU32::new(config.sample_rate.max(44_100)));
        let (sup_tx, sup_rx) = bounded::<SupervisorCmd>(16);
        let (init_tx, init_rx) = bounded::<AudioDeviceInventory>(1);
        let active_recorder = Arc::new(Mutex::new(None));
        let recording_sup = Arc::clone(&active_recorder);

        let rt_sup = Arc::clone(&rt);
        let in_sup = Arc::clone(&input_rx);
        let in_sr_sup = Arc::clone(&in_sr_slot);
        let sr_sup = Arc::clone(&active_sr);
        let mut init_cfg = config.clone();

        thread::spawn(move || {
            let mut active_streams = Self::build_streams(&mut init_cfg, &rt_sup, &in_sup, &in_sr_sup);
            sr_sup.store(active_streams.active_sample_rate, Ordering::Relaxed);
            let host = cpal::default_host();
            let make_inv = |st: &ActiveStreams, cfg: &AudioDeviceConfig| -> AudioDeviceInventory {
                let output_devices: Vec<String> = host
                    .output_devices()
                    .map(|devs| devs.filter_map(|d| d.name().ok()).collect())
                    .unwrap_or_default();
                let input_devices: Vec<String> = host
                    .input_devices()
                    .map(|devs| devs.filter_map(|d| d.name().ok()).collect())
                    .unwrap_or_default();
                AudioDeviceInventory {
                    output_devices,
                    input_devices,
                    selected_output: cfg.output_device.clone(),
                    active_output: st.active_output_name.clone(),
                    active_input: st.active_input_name.clone(),
                    sample_rate: st.active_sample_rate,
                    buffer_size: cfg.buffer_size,
                    stream_active: st.stream_active,
                }
            };
            let _ = init_tx.send(make_inv(&active_streams, &init_cfg));

            loop {
                let msg = match sup_rx.recv_timeout(Duration::from_secs(1)) {
                    Ok(msg) => msg,
                    Err(crossbeam_channel::RecvTimeoutError::Disconnected) => break,
                    Err(crossbeam_channel::RecvTimeoutError::Timeout) => {
                        if init_cfg.output_device.is_empty() {
                            let preferred = host.default_output_device().and_then(|device| device.name().ok());
                            let active = active_streams.stream_active.then_some(&active_streams.active_output_name);
                            if preferred.as_ref() != active {
                                // Following the system default also rebuilds the input
                                // stream and may change its rate. Never do that mid-take.
                                let Ok(recording) = recording_sup.try_lock() else { continue; };
                                if recording.is_some() { continue; }
                                active_streams.shutdown();
                                active_streams = Self::build_streams(&mut init_cfg, &rt_sup, &in_sup, &in_sr_sup);
                                sr_sup.store(active_streams.active_sample_rate, Ordering::Relaxed);
                            }
                        }
                        continue;
                    }
                };
                match msg {
                    SupervisorCmd::Configure(mut next_cfg, reply) => {
                        active_streams.shutdown();
                        active_streams = Self::build_streams(&mut next_cfg, &rt_sup, &in_sup, &in_sr_sup);
                        sr_sup.store(active_streams.active_sample_rate, Ordering::Relaxed);
                        init_cfg = next_cfg;
                        let _ = reply.send(make_inv(&active_streams, &init_cfg));
                    }
                    SupervisorCmd::Query(reply) => {
                        let _ = reply.send(make_inv(&active_streams, &init_cfg));
                    }
                    SupervisorCmd::Shutdown(reply) => {
                        active_streams.shutdown();
                        let _ = reply.send(());
                        break;
                    }
                }
            }
            active_streams.shutdown();
        });

        if let Ok(inv) = init_rx.recv() {
            config.input_device = inv.active_input;
            config.sample_rate = inv.sample_rate;
        }

        Self {
            cmd_tx,
            midi_tx,
            telemetry_rx: Mutex::new(telemetry_rx),
            running,
            config: Mutex::new(config),
            supervisor_tx: sup_tx,
            active_sr,
            audio_cache: DecodedAudioCache::default(),
            active_recorder,
            last_session: Mutex::new(None),
        }
    }

    fn build_streams(
        config: &mut AudioDeviceConfig,
        rt: &Arc<Mutex<RtProcessor>>,
        input_rx_slot: &Arc<Mutex<Option<ringbuf::HeapCons<f32>>>>,
        input_sr_slot: &Arc<AtomicU32>,
    ) -> ActiveStreams {
        let host = cpal::default_host();

        // 1. Setup Input Stream across default + fallback Windows input devices & sample formats (F32/I16/I32/U16)
        let mut in_candidates: Vec<cpal::Device> = Vec::new();
        if !config.input_device.is_empty() {
            if let Ok(mut devs) = host.input_devices() {
                if let Some(d) = devs.find(|d| d.name().ok().as_deref() == Some(config.input_device.as_str())) {
                    in_candidates.push(d);
                }
            }
        }
        if let Some(def_in) = host.default_input_device() {
            let def_name = def_in.name().ok();
            let already = def_name
                .as_ref()
                .map(|n| in_candidates.iter().any(|d| d.name().ok().as_ref() == Some(n)))
                .unwrap_or(false);
            if !already {
                in_candidates.push(def_in);
            }
        }

        #[cfg(target_os = "android")]
        if !crate::android::capture_requested() {
            in_candidates.clear();
        }
        let mut active_input_name = "None".to_string();
        let mut in_stream_opt = None;
        'input_search: for dev in in_candidates {
            let dev_name = dev.name().unwrap_or_else(|_| "Input Device".to_string());
            let mut cfg_options: Vec<(cpal::StreamConfig, cpal::SampleFormat)> = Vec::new();
            if let Ok(def_cfg) = dev.default_input_config() {
                cfg_options.push((
                    cpal::StreamConfig {
                        channels: def_cfg.channels(),
                        sample_rate: def_cfg.sample_rate(),
                        buffer_size: cpal::BufferSize::Default,
                    },
                    def_cfg.sample_format(),
                ));
            }
            if let Ok(ranges) = dev.supported_input_configs() {
                for r in ranges {
                    let sr = cpal::SampleRate(config.sample_rate.clamp(r.min_sample_rate().0, r.max_sample_rate().0));
                    cfg_options.push((
                        cpal::StreamConfig {
                            channels: r.channels(),
                            sample_rate: sr,
                            buffer_size: cpal::BufferSize::Default,
                        },
                        r.sample_format(),
                    ));
                }
            }

            for (stream_cfg, fmt) in cfg_options {
                let in_ch = stream_cfg.channels.max(1) as usize;
                let in_rb = HeapRb::<f32>::new(INPUT_RB_CAPACITY);
                let (mut in_prod, in_cons) = in_rb.split();
                let input_res = match fmt {
                    cpal::SampleFormat::I16 => dev.build_input_stream(
                        &stream_cfg,
                        move |data: &[i16], _| {
                            for frame in data.chunks(in_ch) {
                                let l = frame[0] as f32 / 32768.0;
                                let r = if in_ch >= 2 { frame[1] as f32 / 32768.0 } else { l };
                                push_stereo(&mut in_prod, l, r);
                            }
                        },
                        |_| {},
                        None,
                    ),
                    cpal::SampleFormat::I32 => dev.build_input_stream(
                        &stream_cfg,
                        move |data: &[i32], _| {
                            const SCALE: f32 = 1.0 / 2_147_483_648.0;
                            for frame in data.chunks(in_ch) {
                                let l = frame[0] as f32 * SCALE;
                                let r = if in_ch >= 2 { frame[1] as f32 * SCALE } else { l };
                                push_stereo(&mut in_prod, l, r);
                            }
                        },
                        |_| {},
                        None,
                    ),
                    cpal::SampleFormat::U16 => dev.build_input_stream(
                        &stream_cfg,
                        move |data: &[u16], _| {
                            for frame in data.chunks(in_ch) {
                                let l = (frame[0] as f32 - 32768.0) / 32768.0;
                                let r = if in_ch >= 2 { (frame[1] as f32 - 32768.0) / 32768.0 } else { l };
                                push_stereo(&mut in_prod, l, r);
                            }
                        },
                        |_| {},
                        None,
                    ),
                    _ => dev.build_input_stream(
                        &stream_cfg,
                        move |data: &[f32], _| {
                            for frame in data.chunks(in_ch) {
                                let l = frame[0];
                                let r = if in_ch >= 2 { frame[1] } else { l };
                                push_stereo(&mut in_prod, l, r);
                            }
                        },
                        |_| {},
                        None,
                    ),
                };
                if let Ok(stream) = input_res {
                    if stream.play().is_ok() {
                        if let Ok(mut guard) = input_rx_slot.lock() {
                            *guard = Some(in_cons);
                        }
                        input_sr_slot.store(stream_cfg.sample_rate.0.max(8_000), Ordering::Relaxed);
                        active_input_name = dev_name;
                        in_stream_opt = Some(stream);
                        break 'input_search;
                    }
                }
            }
        }

        // 2. Setup Output Stream (WASAPI with automatic sample-format, channel-count, and default-device fallback)
        let mut out_candidates: Vec<cpal::Device> = Vec::new();
        if !config.output_device.is_empty() {
            if let Ok(mut devs) = host.output_devices() {
                if let Some(d) = devs.find(|d| d.name().ok().as_deref() == Some(config.output_device.as_str())) {
                    out_candidates.push(d);
                }
            }
        }
        if let Some(def_dev) = host.default_output_device() {
            let def_name = def_dev.name().ok();
            let already = def_name
                .as_ref()
                .map(|n| out_candidates.iter().any(|d| d.name().ok().as_ref() == Some(n)))
                .unwrap_or(false);
            if !already {
                out_candidates.push(def_dev);
            }
        }

        let try_open_output = |dev: &cpal::Device,
                               stream_cfg: &cpal::StreamConfig,
                               sample_format: cpal::SampleFormat|
         -> Option<cpal::Stream> {
            let ch_usize = stream_cfg.channels.max(1) as usize;
            let rt_clone = Arc::clone(rt);
            match sample_format {
                cpal::SampleFormat::F32 => dev
                    .build_output_stream(
                        stream_cfg,
                        move |data: &mut [f32], _| {
                            if let Ok(mut processor) = rt_clone.try_lock() {
                                processor.process_interleaved(data, ch_usize, true);
                            } else {
                                data.fill(0.0);
                            }
                        },
                        |err| eprintln!("[Monolith WASAPI] output stream error: {err}"),
                        None,
                    )
                    .ok()
                    .and_then(|s| s.play().ok().map(|_| s)),
                cpal::SampleFormat::I16 => {
                    let mut scratch = vec![0.0_f32; 4096 * ch_usize.max(2)];
                    dev.build_output_stream(
                        stream_cfg,
                        move |data: &mut [i16], _| {
                            if scratch.len() < data.len() {
                                scratch.resize(data.len(), 0.0);
                            }
                            let buf = &mut scratch[..data.len()];
                            if let Ok(mut processor) = rt_clone.try_lock() {
                                processor.process_interleaved(buf, ch_usize, true);
                            } else {
                                buf.fill(0.0);
                            }
                            for (dst, &src) in data.iter_mut().zip(buf.iter()) {
                                *dst = (src.clamp(-1.0, 1.0) * 32767.0).round() as i16;
                            }
                        },
                        |err| eprintln!("[Monolith WASAPI] output i16 stream error: {err}"),
                        None,
                    )
                    .ok()
                    .and_then(|s| s.play().ok().map(|_| s))
                }
                cpal::SampleFormat::U16 => {
                    let mut scratch = vec![0.0_f32; 4096 * ch_usize.max(2)];
                    dev.build_output_stream(
                        stream_cfg,
                        move |data: &mut [u16], _| {
                            if scratch.len() < data.len() {
                                scratch.resize(data.len(), 0.0);
                            }
                            let buf = &mut scratch[..data.len()];
                            if let Ok(mut processor) = rt_clone.try_lock() {
                                processor.process_interleaved(buf, ch_usize, true);
                            } else {
                                buf.fill(0.0);
                            }
                            for (dst, &src) in data.iter_mut().zip(buf.iter()) {
                                let v = (src.clamp(-1.0, 1.0) * 32767.0 + 32768.0).round();
                                *dst = v.clamp(0.0, 65535.0) as u16;
                            }
                        },
                        |err| eprintln!("[Monolith WASAPI] output u16 stream error: {err}"),
                        None,
                    )
                    .ok()
                    .and_then(|s| s.play().ok().map(|_| s))
                }
                _ => dev
                    .build_output_stream(
                        stream_cfg,
                        move |data: &mut [f32], _| {
                            if let Ok(mut processor) = rt_clone.try_lock() {
                                processor.process_interleaved(data, ch_usize, true);
                            } else {
                                data.fill(0.0);
                            }
                        },
                        |err| eprintln!("[Monolith WASAPI] output fallback stream error: {err}"),
                        None,
                    )
                    .ok()
                    .and_then(|s| s.play().ok().map(|_| s)),
            }
        };

        for dev in out_candidates {
            let out_name = dev.name().unwrap_or_else(|_| "Default Audio Output".to_string());
            if let Ok(def_cfg) = dev.default_output_config() {
                let desired_sr = config.sample_rate.clamp(44_100, 96_000);
                let def_sr = def_cfg.sample_rate().0;
                let chosen_sr = dev
                    .supported_output_configs()
                    .ok()
                    .and_then(|cfgs| {
                        cfgs.filter(|c| c.channels() >= 2)
                            .find(|c| c.min_sample_rate().0 <= desired_sr && c.max_sample_rate().0 >= desired_sr)
                            .map(|_| desired_sr)
                    })
                    .unwrap_or(def_sr);

                let native_ch = def_cfg.channels().max(1);
                let buffer_sz = if config.buffer_size >= 64 && config.buffer_size <= 2048 {
                    cpal::BufferSize::Fixed(config.buffer_size)
                } else {
                    cpal::BufferSize::Default
                };
                let candidates = [
                    (chosen_sr, native_ch, buffer_sz, def_cfg.sample_format()),
                    (chosen_sr, native_ch, cpal::BufferSize::Default, def_cfg.sample_format()),
                    (def_sr, native_ch, cpal::BufferSize::Default, def_cfg.sample_format()),
                    (def_sr, native_ch, cpal::BufferSize::Default, cpal::SampleFormat::F32),
                ];

                for (sr_cand, ch_cand, buf_cand, fmt_cand) in candidates {
                    if let Ok(mut rt_guard) = rt.lock() {
                        rt_guard.set_sample_rate(sr_cand);
                    }
                    let cfg_try = cpal::StreamConfig {
                        channels: ch_cand,
                        sample_rate: cpal::SampleRate(sr_cand),
                        buffer_size: buf_cand,
                    };
                    if let Some(stream) = try_open_output(&dev, &cfg_try, fmt_cand) {
                        config.input_device = active_input_name.clone();
                        config.sample_rate = sr_cand;
                        return ActiveStreams {
                            _out_stream: Some(stream),
                            _in_stream: in_stream_opt,
                            fallback_stop: None,
                            fallback_handle: None,
                            active_output_name: out_name,
                            active_input_name,
                            active_sample_rate: sr_cand,
                            stream_active: true,
                        };
                    }
                }
            }
        }

        // 3. Headless / no-audio-device fallback timer so transport & telemetry still tick
        let stop_flag = Arc::new(AtomicBool::new(true));
        let flag_c = Arc::clone(&stop_flag);
        let rt_c = Arc::clone(rt);
        let sr = config.sample_rate.max(44_100);
        let handle = thread::spawn(move || {
            let block_frames = 512usize;
            let mut dummy = vec![0.0_f32; block_frames * 2];
            let sleep_dur = Duration::from_secs_f64(block_frames as f64 / sr as f64);
            while flag_c.load(Ordering::Relaxed) {
                if let Ok(mut p) = rt_c.try_lock() {
                    p.process_interleaved(&mut dummy, 2, false);
                }
                thread::sleep(sleep_dur);
            }
        });

        ActiveStreams {
            _out_stream: None,
            _in_stream: in_stream_opt,
            fallback_stop: Some(stop_flag),
            fallback_handle: Some(handle),
            active_output_name: "No Audio Output Hardware".to_string(),
            active_input_name,
            active_sample_rate: sr,
            stream_active: false,
        }
    }

    pub fn send(&self, cmd: EngineCommand) {
        let _ = self.cmd_tx.try_send(cmd);
    }

    pub fn list_devices() -> Vec<String> {
        let host = cpal::default_host();
        host.output_devices()
            .map(|devs| devs.filter_map(|d| d.name().ok()).collect())
            .unwrap_or_default()
    }

    pub fn get_device_inventory(&self) -> AudioDeviceInventory {
        let (tx, rx) = crossbeam_channel::bounded(1);
        if self.supervisor_tx.send(SupervisorCmd::Query(tx)).is_ok() {
            if let Ok(inv) = rx.recv() {
                return inv;
            }
        }
        let cfg = self.config.lock().ok();
        AudioDeviceInventory {
            output_devices: Vec::new(),
            input_devices: Vec::new(),
            selected_output: cfg.as_ref().map(|c| c.output_device.clone()).unwrap_or_default(),
            active_output: cfg.as_ref().map(|c| c.output_device.clone()).unwrap_or_default(),
            active_input: cfg.as_ref().map(|c| c.input_device.clone()).unwrap_or_default(),
            sample_rate: self.current_sample_rate(),
            buffer_size: cfg.as_ref().map(|c| c.buffer_size).unwrap_or(256),
            stream_active: false,
        }
    }

    pub fn shutdown(&self) {
        self.running.store(false, Ordering::Relaxed);
        self.send(EngineCommand::Stop);
        if let Ok(mut guard) = self.active_recorder.lock() {
            if let Some(take) = guard.as_ref() {
                take.gate.close();
                if take.gate.wait_for_drain(RECORDING_STOP_WAIT) {
                    if let Some(take) = guard.take() {
                        let _ = take.recorder.stop();
                    }
                }
            }
        }
        let (tx, rx) = crossbeam_channel::bounded(1);
        if self.supervisor_tx.send(SupervisorCmd::Shutdown(tx)).is_ok() {
            let _ = rx.recv_timeout(Duration::from_millis(600));
        }
    }

    pub fn check_audio_config_idle(&self) -> Result<(), String> {
        self.audio_config_guard().map(|_| ())
    }

    fn audio_config_guard(&self) -> Result<std::sync::MutexGuard<'_, Option<ActiveRecording>>, String> {
        let recorder = self.active_recorder.try_lock().map_err(|_| {
            "Audio devices are busy. Let the current setup or take finish, then try again."
                .to_string()
        })?;
        if recorder.is_some() {
            return Err(RECORDING_DEVICE_LOCKED.into());
        }
        Ok(recorder)
    }

    pub fn apply_audio_config(
        &self,
        next_cfg: AudioDeviceConfig,
        remember_applied: impl FnOnce(&AudioDeviceConfig),
    ) -> Result<AudioDeviceInventory, String> {
        // Reserve the device lane until the supervisor's acknowledgement and
        // graph re-sync. Record cannot read the old sample rate while we wait.
        let _recorder = self.audio_config_guard()?;
        let (tx, rx) = crossbeam_channel::bounded(1);
        self.supervisor_tx
            .send(SupervisorCmd::Configure(next_cfg.clone(), tx))
            .map_err(|e| format!("Audio supervisor unavailable: {e}"))?;
        let inv = rx
            .recv()
            .map_err(|e| format!("Audio device configuration failed: {e}"))?;

        {
            let mut cfg_guard = self.config.lock().map_err(|e| e.to_string())?;
            cfg_guard.output_device = next_cfg.output_device.clone();
            cfg_guard.input_device = inv.active_input.clone();
            cfg_guard.sample_rate = inv.sample_rate;
            cfg_guard.buffer_size = inv.buffer_size;
            cfg_guard.direct_monitoring = next_cfg.direct_monitoring;
        }
        self.send(EngineCommand::SetDirectMonitoring(next_cfg.direct_monitoring));
        if let Ok(guard) = self.last_session.lock() {
            if let Some(payload) = guard.clone() {
                drop(guard);
                let _ = self.sync_session(payload);
            }
        }
        remember_applied(&next_cfg);
        Ok(inv)
    }

    fn resolve_and_decode(&self, wav_path: &str, bundle_dir: Option<&Path>, target_sr: u32) -> Option<Arc<DecodedAudio>> {
        let trimmed = wav_path.trim();
        let candidate = PathBuf::from(trimmed);
        let is_drive_or_unc = trimmed.starts_with("\\\\")
            || (trimmed.len() >= 2 && trimmed.as_bytes()[1] == b':');
        let abs = if candidate.is_absolute() || is_drive_or_unc {
            candidate
        } else if let Some(bdir) = bundle_dir {
            let rel = trimmed.trim_start_matches(['/', '\\']);
            bdir.join(rel)
        } else {
            return None;
        };

        self.audio_cache.resolve(abs, target_sr)
    }

    pub fn current_sample_rate(&self) -> u32 {
        self.active_sr.load(Ordering::Relaxed).max(44_100)
    }

    pub fn sync_session(&self, mut payload: MixSessionSyncPayload) -> Result<(), String> {
        if payload.tracks.len() > MAX_MIX_TRACKS {
            return Err(format!("Session exceeds the {MAX_MIX_TRACKS} channel playback limit, including buses and master."));
        }
        let aux_order = payload.aux_render_order()?;
        let aux_keys = AuxKeys::plan(&payload, &aux_order);
        let _preloads = self.audio_cache.begin_session();
        let target_sr = self.current_sample_rate();
        let bundle_dir = payload.bundle_dir.as_deref().map(PathBuf::from);

        let mut tracks: Vec<PreparedTrack> = payload
            .tracks
            .iter()
            .map(|t| PreparedTrack {
                kind: match t.kind.as_str() {
                    "midi" => TrackKindRt::Midi,
                    "aux" => TrackKindRt::Aux,
                    "vca" => TrackKindRt::Vca,
                    "master" => TrackKindRt::Master,
                    _ => TrackKindRt::Audio,
                },
                trim_lin: db_to_lin(t.trim_db),
                fader_lin: db_to_lin(t.fader_db),
                pan: t.pan.clamp(-1.0, 1.0),
                mute: t.mute,
                solo: t.solo,
                solo_safe: t.solo_safe,
                record_arm: t.record_arm,
                input_monitor: t.input_monitor,
                phase: if t.phase_invert { -1.0 } else { 1.0 },
                output_bus_index: t.output_bus_index,
                group_id: t.group_id.clone(),
                vca_target_group: t.vca_target_group.clone(),
                synth_patch: t.synth_patch,
                automation_enabled: t.automation_enabled,
                automation_points: t.automation_points.clone(),
                sends: t.sends.clone(),
                inserts: t.inserts.clone(),
            })
            .collect();

        if let Some(keys) = &aux_keys {
            for (i, track) in tracks.iter_mut().enumerate() {
                keys.prepare_inserts(i, &mut track.inserts);
            }
        }

        let live_midi = LiveMidiTracks::new(&payload.midi_track_keys, &tracks)?;

        // Pre-warm all 3rd-party VST3/CLAP instances on the control thread so the
        // real-time WASAPI audio callback never blocks on DLL loading or COM init.
        let mut active_external_ids = Vec::new();
        for trk in &tracks {
            for ins in &trk.inserts {
                if ins.kind == crate::dsp::plugins::StockPluginKind::External {
                    active_external_ids.push(ins.id.clone());
                    if let Some(ref spec) = ins.external {
                        let _ = crate::plugins::instance::acquire_slot_instance(
                            &ins.id,
                            spec,
                            target_sr as f64,
                        );
                    }
                }
            }
        }

        let mut regions: Vec<PreparedRegion> = payload
            .regions
            .iter()
            .map(|r| {
                let primary_audio = r
                    .wav_path
                    .as_deref()
                    .and_then(|p| self.resolve_and_decode(p, bundle_dir.as_deref(), target_sr));
                let take_segments = r
                    .take_segments
                    .iter()
                    .map(|seg| PreparedTakeSegment {
                        source_lead_beats: seg.source_lead_beats.max(0.0),
                        start_beat: seg.start_beat,
                        end_beat: seg.end_beat,
                        audio: seg
                            .wav_path
                            .as_deref()
                            .and_then(|p| self.resolve_and_decode(p, bundle_dir.as_deref(), target_sr)),
                    })
                    .collect();

                PreparedRegion {
                    id: r.id.clone(),
                    track_index: r.track_index,
                    is_midi: r.kind == "midi",
                    start_beat: r.start_beat,
                    duration_beats: r.duration_beats.max(0.1),
                    offset_beats: r.offset_beats.max(0.0),
                    clip_gain_lin: db_to_lin(r.clip_gain_db),
                    fade_shape: r.fade_shape,
                    fade_in_beats: r.fade_in_beats.max(0.0),
                    fade_out_beats: r.fade_out_beats.max(0.0),
                    muted: r.muted,
                    audio: primary_audio,
                    active_gates: r.active_gates.clone(),
                    take_segments,
                    midi_notes: r.midi_notes.clone(),
                }
            })
            .collect();

        if payload.logic_monitor && !regions.iter().any(|r| !r.is_midi && !r.muted && r.audio.is_some())
            && payload.regions.iter().any(|r| r.kind == "audio" && !r.muted && r.wav_path.is_some()) {
            return Err("Could not load the Logic audio files. Check the project's audio folder.".into());
        }
        let ref_audio = payload
            .reference
            .as_ref()
            .and_then(|rf| self.resolve_and_decode(&rf.wav_path, bundle_dir.as_deref(), target_sr));
        if ref_audio.is_none() {
            if payload.reference.as_ref().is_some_and(|r| r.active_b) {
                return Err("The reference file is unavailable. Switch to A or load a new reference.".into());
            }
            // Missing, optional B media must not block the A mix, but the
            // accepted snapshot must not advertise B as ready to audition.
            payload.reference = None;
        }
        let ref_ceiling_db = ref_audio.as_ref()
            .map_or(0.0, |pcm| self.audio_cache.reference_limit_db(pcm));
        let (ref_active_b, ref_match_lin) = payload
            .reference
            .as_ref()
            .map(|rf| {
                let gain = if rf.auto_match {
                    match_gain_linear(rf.gain_offset_db, ref_ceiling_db)
                } else {
                    1.0
                };
                (rf.active_b, gain)
            })
            .unwrap_or((false, 1.0));

        let mut graph = PreparedGraph {
            retired_rack_slots: Vec::with_capacity(tracks.len()),
            logic_monitor: payload.logic_monitor,
            metronome_enabled: payload.metronome_enabled,
            new_project: false,
            bpm: payload.bpm,
            time_sig_num: payload.time_sig_num,
            loop_enabled: payload.loop_enabled,
            loop_start_beat: payload.loop_start_beat,
            loop_end_beat: payload.loop_end_beat,
            tracks,
            aux_order,
            aux_keys,
            midi_timeline: MidiTimeline::prepare(&mut regions),
            live_midi,
            regions,
            ref_audio,
            ref_active_b,
            ref_match_lin,
            ref_ceiling_db,
        };
        // Publish the rebuild snapshot and its directory only after the FIFO
        // accepted the complete graph. Hold the same short control-side lock
        // as live A/B changes, never while decoding or loading plug-ins.
        let mut session = self.last_session.lock().map_err(|e| e.to_string())?;
        graph.new_project = session.as_ref().and_then(|s| s.bundle_dir.as_ref())
            != payload.bundle_dir.as_ref();
        self.cmd_tx.try_send(EngineCommand::SwapGraph(graph))
            .map_err(|_| "Audio engine did not accept the session".to_string())?;
        let previous = session.replace(payload);
        drop(session);
        drop(previous);
        crate::plugins::instance::retain_live_slots(&active_external_ids);
        Ok(())
    }

    pub fn set_reference_mode(
        &self, bundle_dir: Option<&str>, wav_path: &str, active_b: bool,
        match_gain_db: f32, auto_match: bool,
    ) -> Result<(), String> {
        // The next device rebuild must not resurrect the reference mode
        // from before a live switch. Never cache a rejected command.
        let mut session = self.last_session.lock().map_err(|e| e.to_string())?;
        let reference = session.as_mut()
            .filter(|s| s.bundle_dir.as_deref() == bundle_dir)
            .and_then(|s| s.reference.as_mut())
            .filter(|r| r.wav_path == wav_path)
            .ok_or("The requested reference is not loaded in this project.")?;
        self.cmd_tx.try_send(EngineCommand::SetReferenceMode {
            active_b, match_gain_db, auto_match,
        }).map_err(|_| "Audio engine did not accept the A/B switch".to_string())?;
        reference.active_b = active_b;
        reference.gain_offset_db = match_gain_db;
        reference.auto_match = auto_match;
        Ok(())
    }

    pub fn get_last_session(&self) -> Option<MixSessionSyncPayload> {
        self.last_session.lock().ok().and_then(|g| g.clone())
    }

    pub fn get_last_bundle_dir(&self) -> Option<PathBuf> {
        self.last_session.lock().ok().and_then(|session| {
            session.as_ref()?.bundle_dir.as_deref().map(PathBuf::from)
        })
    }

    pub fn get_or_decode_audio(&self, wav_path: &str, bundle_dir: Option<&Path>, target_sr: u32) -> Option<Arc<DecodedAudio>> {
        self.resolve_and_decode(wav_path, bundle_dir, target_sr)
    }

    pub fn cache_decoded_audio(&self, bundle_dir: &Path, wav_relative_path: &str, decoded: DecodedAudio) {
        let rel = wav_relative_path.trim().trim_start_matches(['/', '\\']);
        self.audio_cache.warm(bundle_dir.join(rel), decoded);
    }

    pub fn start_recording_take(&self, bundle_dir: &Path, count_in: bool, time_sig_num: u32) -> Result<String, String> {
        let mut recorder = self.active_recorder.try_lock().map_err(|_| {
            "Wait for the audio device change or the previous take to finish, then press Record again."
                .to_string()
        })?;
        if recorder.is_some() {
            return Err("Stop the current recording before starting a new take.".into());
        }
        let inventory = self.get_device_inventory();
        if !inventory.stream_active || inventory.active_input.is_empty() || inventory.active_input == "None" {
            return Err("Choose an active input and output in Studio settings before recording.".into());
        }
        let count_in_beats = if count_in { time_sig_num.max(1) as f64 } else { 0.0 };
        Self::arm_recording(&mut recorder, &self.cmd_tx, bundle_dir, self.current_sample_rate(), count_in_beats)
    }

    fn arm_recording(
        active: &mut Option<ActiveRecording>,
        commands: &Sender<EngineCommand>,
        bundle_dir: &Path,
        sr: u32,
        count_in_beats: f64,
    ) -> Result<String, String> {
        if active.is_some() {
            return Err("Stop the current recording before starting a new take.".into());
        }
        let stamp = chrono::Utc::now().format("%Y%m%d_%H%M%S_%3f");
        let wav_rel = format!("audio/rec_{stamp}.wav");
        let abs_wav = bundle_dir.join(&wav_rel);
        std::fs::create_dir_all(bundle_dir.join("audio")).map_err(|e| e.to_string())?;
        std::fs::create_dir_all(bundle_dir.join("peaks")).map_err(|e| e.to_string())?;

        let (rec_tx, rec_rx) = HeapRb::<f32>::new(sr as usize * 8).split();
        let recorder = DiskRecorder::start(abs_wav.clone(), sr, 2, 24, rec_rx)?;
        // A full transport queue is a failed start, not a silent recording.
        let gate = Arc::new(RecordingGate::default());
        let command = EngineCommand::StartRecording {
            tx: Some(rec_tx), count_in_beats, gate: Arc::clone(&gate),
        };
        if commands.try_send(command).is_err() {
            let _ = recorder.stop();
            let _ = std::fs::remove_file(&abs_wav);
            return Err("The audio engine did not accept the recording. Try again.".into());
        }
        *active = Some(ActiveRecording {
            recorder, absolute_wav: abs_wav, relative_wav: wav_rel.clone(), sample_rate: sr, gate,
        });
        Ok(wav_rel)
    }

    pub fn stop_recording_take(
        &self, bundle_dir: &Path, expected_wav: &str,
    ) -> Result<Option<StopRecordingResult>, String> {
        self.finish_recording_take(bundle_dir, expected_wav, RECORDING_STOP_WAIT)
    }

    fn finish_recording_take(
        &self, bundle_dir: &Path, expected_wav: &str, wait: Duration,
    ) -> Result<Option<StopRecordingResult>, String> {
        // Keep owning the device lane until all captured PCM is finalized.
        let mut active = match self.active_recorder.try_lock() {
            Ok(active) => active,
            Err(std::sync::TryLockError::WouldBlock) => {
                return Ok(Some(StopRecordingResult::Pending { pending: true }));
            }
            Err(error) => return Err(error.to_string()),
        };
        let Some(take) = active.as_ref() else { return Ok(None); };
        if take.relative_wav != expected_wav || take.absolute_wav != bundle_dir.join(expected_wav) {
            return Err("This Stop no longer matches the active recording take.".into());
        }
        take.gate.close();
        if !take.gate.wait_for_drain(wait) {
            // A slow callback may still own its last block. Never drain the
            // WAV ahead of that producer or undo the stop request on retry.
            return Ok(Some(StopRecordingResult::Pending { pending: true }));
        }
        let take = active.take().expect("recording held until its write fence closed");
        let finalized = take.recorder.stop()?;
        let decoded = decode_audio_file(&finalized, take.sample_rate)?;
        let (peaks, transients) = compute_peaks_and_transients(&decoded.left, &decoded.right, 220);

        let peak_rel = take.relative_wav.replace("audio/", "peaks/").replace(".wav", ".peak");
        let peak_abs = bundle_dir.join(&peak_rel);
        let pairs: Vec<(f32, f32)> = peaks.iter().map(|&p| (-p, p)).collect();
        let _ = write_peak_cache(&peak_abs, &pairs);
        let duration_seconds = decoded.duration_seconds;
        self.audio_cache.warm(take.absolute_wav, decoded);

        Ok(Some(StopRecordingResult::Complete(RecordedTakeResult {
            wav_relative_path: take.relative_wav,
            peak_relative_path: peak_rel,
            duration_seconds,
            capture_start_beat: take.gate.capture_start_beat(),
            peaks,
            transients,
        })))
    }

}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dsp::plugins::{EqBandConfig, StockPluginKind};
    use hound::{SampleFormat, WavSpec, WavWriter};
    use std::collections::HashMap;

    #[test]
    fn companion_transport_never_stops_a_take_or_replays_an_expired_action() {
        let (_, cmd_rx) = bounded(8);
        let (_, midi_rx) = bounded(4);
        let (telemetry_tx, _) = HeapRb::new(8).split();
        let (reaper_tx, _) = bounded(1);
        let mut rt = RtProcessor::new(48_000, 32, cmd_rx, midi_rx, telemetry_tx,
            Arc::new(Mutex::new(None)), reaper_tx);
        // A disjoint test ticket range keeps the production sequence untouched.
        let mut ticket = 1_u64 << 60;
        let mut next = |rt: &mut RtProcessor, operation, expected_playing, lifetime: Duration, emit_sound, cancelled| {
            ticket += 8;
            COMPANION_RECEIPT.store(ticket | if cancelled { COMPANION_CANCELLED } else { 0 }, Ordering::Release);
            rt.apply_command(EngineCommand::CompanionTransport {
                operation, expected_playing, ticket, expires_at: Instant::now() + lifetime,
            }, emit_sound);
            COMPANION_RECEIPT.load(Ordering::Acquire) & 7
        };
        let ttl = Duration::from_secs(10);
        rt.playing = true;
        rt.recording = true;
        rt.count_in_samples_left = 100;
        rt.playhead_samples = 7;
        assert_eq!(next(&mut rt, CompanionTransport::Stop, true, ttl, true, false), COMPANION_REJECTED);
        assert!(rt.playing && rt.recording);
        assert_eq!(rt.count_in_samples_left, 100);
        assert_eq!(rt.playhead_samples, 7);
        rt.recording = false;
        assert_eq!(next(&mut rt, CompanionTransport::Pause, true, ttl, true, false), COMPANION_REJECTED);
        rt.count_in_samples_left = 0;
        assert_eq!(next(&mut rt, CompanionTransport::Seek(8.0), true, ttl, true, false), COMPANION_REJECTED);
        assert_eq!(next(&mut rt, CompanionTransport::Pause, false, ttl, true, false), COMPANION_REJECTED);
        assert_eq!(next(&mut rt, CompanionTransport::Pause, true, Duration::ZERO, true, false), COMPANION_REJECTED);
        assert_eq!(next(&mut rt, CompanionTransport::Pause, true, ttl, true, true), COMPANION_CANCELLED);
        assert_eq!(next(&mut rt, CompanionTransport::Pause, true, ttl, false, false), COMPANION_REJECTED);
        assert!(rt.playing);
        assert_eq!(next(&mut rt, CompanionTransport::Pause, true, ttl, true, false), COMPANION_APPLIED);
        assert!(!rt.playing); assert_eq!(rt.playhead_samples, 7);
        assert_eq!(next(&mut rt, CompanionTransport::Seek(8.5), false, ttl, true, false), COMPANION_APPLIED);
        assert!(rt.playhead_samples > 7);
        assert_eq!(next(&mut rt, CompanionTransport::Play, false, ttl, true, false), COMPANION_APPLIED);
        assert!(rt.playing && !rt.recording);
        assert_eq!(next(&mut rt, CompanionTransport::Stop, true, ttl, true, false), COMPANION_APPLIED);
        assert!(!rt.playing); assert_eq!(rt.playhead_samples, 0);
    }

    #[test]
    fn failed_or_duplicate_record_starts_do_not_lose_the_current_take() {
        let tmp = std::env::temp_dir().join(format!(
            "monolith_record_start_{}_{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0),
        ));
        let mut active = None;
        let (commands, receiver) = bounded(1);
        let start = |active: &mut Option<ActiveRecording>| AudioEngineHandle::arm_recording(active, &commands, &tmp, 48_000, 4.0);
        commands.try_send(EngineCommand::Stop).unwrap();
        assert!(start(&mut active).unwrap_err().contains("did not accept"));
        assert!(active.is_none());
        assert_eq!(std::fs::read_dir(tmp.join("audio")).unwrap().count(), 0);
        receiver.try_recv().unwrap();

        let wav_rel = start(&mut active).unwrap();
        let EngineCommand::StartRecording { tx: Some(mut tx), count_in_beats, .. } = receiver.try_recv().unwrap() else {
            panic!("missing recording command");
        };
        assert_eq!(count_in_beats, 4.0);
        assert!(start(&mut active).unwrap_err().contains("current recording"));
        assert!(receiver.is_empty());
        tx.try_push(0.25).unwrap();
        tx.try_push(-0.25).unwrap();
        let take = active.take().unwrap();
        assert_eq!(take.relative_wav, wav_rel);
        assert_eq!(take.recorder.stop().unwrap(), take.absolute_wav);
        assert_eq!(hound::WavReader::open(take.absolute_wav).unwrap().duration(), 1);
        std::fs::remove_dir_all(tmp).unwrap();
    }

    fn make_slot(id: &str, kind: StockPluginKind) -> PluginSlotConfig {
        PluginSlotConfig {
            id: id.to_string(),
            kind,
            bypass: false,
            mode: ProcessingMode::Stereo,
            sidechain_track_index: None,
            params: HashMap::new(),
            external: None,
            eq_bands: if matches!(kind, StockPluginKind::SculptEq | StockPluginKind::LinearEq) {
                vec![EqBandConfig {
                    id: 1,
                    enabled: true,
                    band_type: "hp".to_string(),
                    freq: 85.0,
                    gain: 0.0,
                    q: 0.71,
                    routing: "Stereo".to_string(),
                }]
            } else {
                Vec::new()
            },
        }
    }

    #[test]
    fn a_shorter_graph_reaps_only_removed_racks_and_keeps_live_monitoring() {
        use crate::dsp::plugins::PluginEngine;

        fn graph(tracks: Vec<PreparedTrack>) -> PreparedGraph {
            PreparedGraph {
                retired_rack_slots: Vec::with_capacity(tracks.len()),
                logic_monitor: false,
                bpm: 120.0,
                time_sig_num: 4,
                loop_enabled: false,
                loop_start_beat: 0.0,
                loop_end_beat: 4.0,
                aux_order: vec![],
                aux_keys: None,
                tracks,
                regions: vec![],
                midi_timeline: MidiTimeline::default(),
                live_midi: LiveMidiTracks::default(),
                ref_audio: None,
                ref_active_b: false,
                ref_match_lin: 1.0,
                ref_ceiling_db: 0.0,
                metronome_enabled: None,
                new_project: false,
            }
        }

        let (cmd_tx, cmd_rx) = bounded(8);
        let (_, midi_rx) = bounded(4);
        let (telemetry_tx, _) = HeapRb::new(8).split();
        let (reaper_tx, reaper_rx) = bounded(1);
        let (mut mic, input) = HeapRb::<f32>::new(64).split();
        let mut rt = RtProcessor::new(
            48_000, 32, cmd_rx, midi_rx, telemetry_tx,
            Arc::new(Mutex::new(Some(input))), reaper_tx,
        );
        let retained = PreparedTrack {
            kind: TrackKindRt::Audio, trim_lin: 1.0, fader_lin: 1.0, pan: 0.0,
            mute: false, solo: false, solo_safe: false, record_arm: true,
            input_monitor: true, phase: 1.0, output_bus_index: None,
            group_id: None, vca_target_group: None, synth_patch: SynthPatch::AnalogPad,
            automation_enabled: false, automation_points: vec![], sends: vec![],
            inserts: vec![make_slot("retained", StockPluginKind::SampleDelay)],
        };
        let removed = PreparedTrack {
            input_monitor: false, record_arm: false,
            inserts: vec![make_slot("removed", StockPluginKind::Gain)],
            ..retained.clone()
        };

        cmd_tx.try_send(EngineCommand::SwapGraph(graph(vec![retained.clone(), removed]))).ok().unwrap();
        rt.process_interleaved(&mut [], 2, true);
        // Put sample history in the live rack. Rebuilding that rack would reset it.
        rt.racks[0].process_block(&mut [0.25], &mut [-0.5], None, &[]);
        let delay_head = |rack: &TrackDspRack| match &rack.slots[0].engine {
            PluginEngine::SampleDelay { head, .. } => *head,
            _ => panic!("unexpected insert kind"),
        };
        assert_eq!(delay_head(&rt.racks[0]), 1);
        assert_eq!(rt.racks[1].slots[0].id, "removed");

        cmd_tx.try_send(EngineCommand::SwapGraph(graph(vec![retained]))).ok().unwrap();
        let ack = Arc::new(AtomicU32::new(0));
        cmd_tx.try_send(EngineCommand::ConfirmSession(ack.clone())).ok().unwrap();
        // Existing bounded reaper backpressure still holds the swap and its FIFO confirmation.
        rt.process_interleaved(&mut [], 2, true);
        assert_eq!(ack.load(Ordering::Acquire), 0);
        assert_eq!(rt.racks[1].slots[0].id, "removed");
        assert!(reaper_rx.try_recv().unwrap().retired_rack_slots.is_empty());

        rt.process_interleaved(&mut [], 2, true);
        assert_eq!(ack.load(Ordering::Acquire), 1);
        assert!(rt.racks[1].slots.is_empty());
        assert_eq!(delay_head(&rt.racks[0]), 1);
        let retired = reaper_rx.try_recv().unwrap();
        assert_eq!(retired.retired_rack_slots.len(), 1);
        assert_eq!(retired.retired_rack_slots[0][0].id, "removed");

        // The retained track still records the raw stereo input and monitors it.
        let (tx, mut captured) = HeapRb::<f32>::new(16).split();
        rt.apply_command(EngineCommand::StartRecording {
            tx: Some(tx), count_in_beats: 0.0, gate: Arc::new(RecordingGate::default()),
        }, true);
        push_stereo(&mut mic, 0.25, -0.5);
        let mut out = [0.0; 2];
        rt.process_interleaved(&mut out, 2, true);
        assert_eq!(captured.try_pop(), Some(0.25));
        assert_eq!(captured.try_pop(), Some(-0.5));
        assert!(out[0] > 0.0);
    }

    // Run the actual output callback with a stereo ramp at the microphone's clock.
    // Check the raw stream sent to the recorder and the post-pan monitor together.
    fn check_live_input(input_rate: u32, output_rate: u32, blocks: &[usize]) {
        let (_, cmd_rx) = bounded(4);
        let (_, midi_rx) = bounded(4);
        let (telemetry_tx, _) = HeapRb::new(8).split();
        let (reaper_tx, _) = bounded(2);
        let (mut mic, input) = HeapRb::<f32>::new(INPUT_RB_CAPACITY).split();
        let mut rt = RtProcessor::new(
            output_rate, 4096, cmd_rx, midi_rx, telemetry_tx,
            Arc::new(Mutex::new(Some(input))), reaper_tx,
        );
        rt.input_sr.store(input_rate, Ordering::Relaxed);
        rt.graph.tracks.push(PreparedTrack {
            kind: TrackKindRt::Audio, trim_lin: 1.0, fader_lin: 1.0, pan: 0.0,
            mute: false, solo: false, solo_safe: false, record_arm: true,
            input_monitor: true, phase: 1.0, output_bus_index: None,
            group_id: None, vca_target_group: None, synth_patch: SynthPatch::AnalogPad,
            automation_enabled: false, automation_points: vec![], sends: vec![], inserts: vec![],
        });
        let (tx, mut recorded) = HeapRb::<f32>::new(8192).split();
        rt.apply_command(EngineCommand::StartRecording {
            tx: Some(tx), count_in_beats: 0.0, gate: Arc::new(RecordingGate::default()),
        }, true);
        let ratio = input_rate as f64 / output_rate as f64;
        let mut supplied = 0usize;
        let mut played = 0usize;
        for &n in blocks {
            let target = ((played + n) as f64 * ratio).ceil() as usize + 1;
            while supplied < target {
                let x = supplied as f32 / 65_536.0;
                push_stereo(&mut mic, x, -0.25 - x);
                supplied += 1;
            }
            let mut output = vec![0.0; n * 2];
            rt.process_interleaved(&mut output, 2, true);
            assert_eq!(recorded.occupied_len(), n * 2);
            for frame in output.chunks_exact(2) {
                let x = (played as f64 * ratio / 65_536.0) as f32;
                for (monitor, expected) in frame.iter().zip([x, -0.25 - x]) {
                    let raw = recorded.try_pop().unwrap();
                    assert!((raw - expected).abs() < 1e-6, "frame {played}: {raw} != {expected}");
                    assert!((monitor - expected * std::f32::consts::FRAC_1_SQRT_2).abs() < 1e-6);
                }
                played += 1;
            }
        }

        // An input dropout must not repeat the last microphone sample as DC.
        rt.input_rx.lock().unwrap().as_mut().unwrap().clear();
        let mut output = [1.0; 16];
        rt.process_interleaved(&mut output, 2, true);
        assert_eq!(output, [0.0; 16]);
        let mut raw = [1.0; 16];
        assert_eq!(recorded.pop_slice(&mut raw), 16);
        assert_eq!(raw, [0.0; 16]);
    }

    #[test]
    fn live_input_handles_more_source_frames_than_callback_capacity() {
        // 4,458 source frames must not be copied into a 4,096-frame output scratch buffer.
        check_live_input(96_000, 44_100, &[2048]);
    }

    #[test]
    fn live_input_tracks_stereo_frames_across_rates_and_block_boundaries() {
        for (input, output) in [(96_000, 48_000), (48_000, 44_100), (44_100, 48_000), (48_000, 48_000)] {
            check_live_input(input, output, &[256, 1, 127, 480, 64, 1024, 512, 3]);
        }
    }

    #[test]
    fn live_input_keeps_wrapped_stereo_pairs_and_skips_incomplete_writes() {
        let (mut tx, mut rx) = HeapRb::<f32>::new(9).split();
        for i in 0..5 {
            push_stereo(&mut tx, i as f32, -(i as f32));
        }
        // A single vacant slot cannot hold frame 4. Consume frame 0, then
        // write frame 4 across the end of the physical allocation.
        assert_eq!(rx.occupied_len(), 8);
        rx.skip(2);
        push_stereo(&mut tx, 4.0, -4.0);
        let mut phase = 0;
        let mut buf = [0.0; 6];
        assert_eq!(read_live_input(&mut rx, &mut buf, 72_000, 48_000, &mut phase), 3);
        assert_eq!(buf, [1.0, -1.0, 2.5, -2.5, 4.0, -4.0]);
        assert!(rx.is_empty());
    }

    #[test]
    fn live_input_short_loop_split_does_not_discard_the_next_packet() {
        let (mut tx, mut rx) = HeapRb::<f32>::new(960).split();
        for i in 0..480 {
            push_stereo(&mut tx, i as f32, -(i as f32));
        }
        let mut phase = 0;
        let mut buf = [0.0; 960];
        assert_eq!(read_live_input(&mut rx, &mut buf[..2], 48_000, 48_000, &mut phase), 1);
        assert_eq!(read_live_input(&mut rx, &mut buf[2..], 48_000, 48_000, &mut phase), 479);
        for (i, frame) in buf.chunks_exact(2).enumerate() {
            assert_eq!(frame, [i as f32, -(i as f32)]);
        }
    }

    #[test]
    fn vocal_stem_plays_through_vox_chain_and_seek_past_loop_end_preserves_position() {
        let tmp = std::env::temp_dir().join(format!(
            "monolith_vox_test_{}_{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        std::fs::create_dir_all(&tmp).expect("create temp dir");
        let wav_path = tmp.join("mono_vocal_44k.wav");

        // Write a real 1.5s mono 44.1kHz 16-bit vocal-band sine WAV stem
        let spec = WavSpec {
            channels: 1,
            sample_rate: 44_100,
            bits_per_sample: 16,
            sample_format: SampleFormat::Int,
        };
        {
            let mut w = WavWriter::create(&wav_path, spec).expect("wav writer");
            for i in 0..66_150 {
                let t = i as f32 / 44_100.0;
                let s = ((t * 261.63 * std::f32::consts::TAU).sin() * 0.45 * 32760.0) as i16;
                w.write_sample(s).expect("sample write");
            }
            w.finalize().expect("finalize wav");
        }

        let decoded = Arc::new(decode_audio_file(&wav_path, 48_000).expect("decode mono 44.1k wav"));
        assert!(!decoded.left.is_empty());

        let (_cmd_tx, cmd_rx) = bounded::<EngineCommand>(64);
        let (_midi_tx, midi_rx) = bounded::<RoutedMidiEvent>(64);
        let telemetry_rb = HeapRb::<TelemetrySnapshot>::new(16);
        let (telemetry_tx, _telemetry_rx) = telemetry_rb.split();
        let input_rx = Arc::new(Mutex::new(None));
        let (reaper_tx, _reaper_rx) = bounded::<PreparedGraph>(8);

        let mut rt = RtProcessor::new(48_000, 1024, cmd_rx, midi_rx, telemetry_tx, input_rx, reaper_tx);

        // Build Vocal + Bus + FX + Master routing matching Vocal + Beat Session
        let graph = PreparedGraph {
            retired_rack_slots: Vec::with_capacity(MAX_MIX_TRACKS),
            logic_monitor: false,
            bpm: 120.0,
            time_sig_num: 4,
            loop_enabled: true,
            loop_start_beat: 0.0,
            loop_end_beat: 16.0,
            aux_order: vec![1, 2],
            aux_keys: None,
            midi_timeline: MidiTimeline::default(),
            live_midi: LiveMidiTracks::default(),
            tracks: vec![
                PreparedTrack {
                    kind: TrackKindRt::Audio,
                    trim_lin: 1.0,
                    fader_lin: 1.0,
                    pan: 0.0,
                    mute: false,
                    solo: false,
                    solo_safe: false,
                    record_arm: false,
                    input_monitor: false,
                    phase: 1.0,
                    output_bus_index: Some(1),
                    group_id: Some("A".to_string()),
                    vca_target_group: None,
                    synth_patch: SynthPatch::AnalogPad,
                    automation_enabled: true,
                    automation_points: vec![
                        EngineAutoPoint { beat: 0.0, value: 0.78 },
                        EngineAutoPoint { beat: 16.0, value: 0.78 },
                    ],
                    sends: vec![EngineSendSpec {
                        target_bus_index: 2,
                        level_db: -12.0,
                        pre_fader: false,
                        enabled: true,
                    }],
                    inserts: vec![
                        make_slot("vt", StockPluginKind::VocalTune),
                        make_slot("eq", StockPluginKind::SculptEq),
                        make_slot("ds", StockPluginKind::DeEsser),
                        make_slot("gc", StockPluginKind::GlueComp),
                    ],
                },
                PreparedTrack {
                    kind: TrackKindRt::Aux,
                    trim_lin: 1.0,
                    fader_lin: 1.0,
                    pan: 0.0,
                    mute: false,
                    solo: false,
                    solo_safe: true,
                    record_arm: false,
                    input_monitor: false,
                    phase: 1.0,
                    output_bus_index: None,
                    group_id: None,
                    vca_target_group: None,
                    synth_patch: SynthPatch::AnalogPad,
                    automation_enabled: false,
                    automation_points: Vec::new(),
                    sends: Vec::new(),
                    inserts: Vec::new(),
                },
                PreparedTrack {
                    kind: TrackKindRt::Aux,
                    trim_lin: 1.0,
                    fader_lin: 0.5,
                    pan: 0.0,
                    mute: false,
                    solo: false,
                    solo_safe: true,
                    record_arm: false,
                    input_monitor: false,
                    phase: 1.0,
                    output_bus_index: None,
                    group_id: None,
                    vca_target_group: None,
                    synth_patch: SynthPatch::AnalogPad,
                    automation_enabled: false,
                    automation_points: Vec::new(),
                    sends: Vec::new(),
                    inserts: vec![make_slot("rvb", StockPluginKind::HorizonReverb)],
                },
                PreparedTrack {
                    kind: TrackKindRt::Master,
                    trim_lin: 1.0,
                    fader_lin: 1.0,
                    pan: 0.0,
                    mute: false,
                    solo: false,
                    solo_safe: true,
                    record_arm: false,
                    input_monitor: false,
                    phase: 1.0,
                    output_bus_index: None,
                    group_id: None,
                    vca_target_group: None,
                    synth_patch: SynthPatch::AnalogPad,
                    automation_enabled: false,
                    automation_points: Vec::new(),
                    sends: Vec::new(),
                    inserts: vec![make_slot("lim", StockPluginKind::ClampLimiter)],
                },
            ],
            regions: vec![
                PreparedRegion {
                    id: "vox_0".to_string(),
                    track_index: 0,
                    is_midi: false,
                    start_beat: 0.0,
                    duration_beats: 4.0,
                    offset_beats: 0.0,
                    clip_gain_lin: 1.0,
                    fade_shape: Default::default(),
                    fade_in_beats: 0.0,
                    fade_out_beats: 0.0,
                    muted: false,
                    audio: Some(Arc::clone(&decoded)),
                    active_gates: Vec::new(),
                    take_segments: Vec::new(),
                    midi_notes: Vec::new(),
                },
                PreparedRegion {
                    id: "vox_past_loop".to_string(),
                    track_index: 0,
                    is_midi: false,
                    start_beat: 20.0,
                    duration_beats: 4.0,
                    offset_beats: 0.0,
                    clip_gain_lin: 1.0,
                    fade_shape: Default::default(),
                    fade_in_beats: 0.0,
                    fade_out_beats: 0.0,
                    muted: false,
                    audio: Some(decoded),
                    active_gates: Vec::new(),
                    take_segments: Vec::new(),
                    midi_notes: Vec::new(),
                },
            ],
            ref_audio: None,
            ref_active_b: false,
            ref_match_lin: 1.0,
            ref_ceiling_db: 0.0,
            metronome_enabled: None,
            new_project: false,
        };

        rt.apply_command(EngineCommand::SwapGraph(graph), true);
        rt.apply_command(EngineCommand::Play, true);

        let mut out = vec![0.0_f32; 512 * 2];
        let mut max_amp = 0.0_f32;
        for _ in 0..8 {
            rt.process_interleaved(&mut out, 2, true);
            for &v in &out {
                assert!(v.is_finite());
                max_amp = max_amp.max(v.abs());
            }
        }
        assert!(max_amp > 0.02, "expected non-silent vocal stem output at beat 0, got peak {max_amp}");

        // A wrap seven frames into a callback must render the other 505 frames in the cycle.
        let boundary = (rt.loop_end * 60.0 / rt.bpm * rt.sample_rate) as u64;
        rt.playhead_samples = boundary - 7;
        rt.process_interleaved(&mut out, 2, true);
        assert_eq!(rt.playhead_samples, 505);

        // Seek past loop_end (16.0) to beat 20.5 and verify playback continues there without snapping to 0
        rt.apply_command(EngineCommand::SeekBeats(20.5), true);
        let mut past_peak = 0.0_f32;
        for _ in 0..8 {
            rt.process_interleaved(&mut out, 2, true);
            for &v in &out {
                past_peak = past_peak.max(v.abs());
            }
        }
        let current_beat = (rt.playhead_samples as f64 / rt.sample_rate) * rt.bpm / 60.0;
        assert!(
            current_beat >= 20.5,
            "playhead snapped back instead of staying near 20.5+ (got {current_beat})"
        );
        assert!(
            past_peak > 0.02,
            "expected vocal stem output at beat 20.5, got peak {past_peak}"
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn tracks_routed_to_master_index_produce_audible_master_output() {
        let sr = 48_000_u32;
        let frames = 48_000_usize;
        let sine: Vec<f32> = (0..frames)
            .map(|i| ((i as f32 / sr as f32) * 440.0 * std::f32::consts::TAU).sin() * 0.4)
            .collect();
        let decoded = Arc::new(DecodedAudio {
            sample_rate: sr,
            left: sine.clone(),
            right: sine,
            duration_seconds: 1.0,
        });

        let (cmd_tx, cmd_rx) = bounded::<EngineCommand>(64);
        let (_midi_tx, midi_rx) = bounded::<RoutedMidiEvent>(64);
        let telemetry_rb = HeapRb::<TelemetrySnapshot>::new(16);
        let (telemetry_tx, _telemetry_rx) = telemetry_rb.split();
        let input_rx = Arc::new(Mutex::new(None));
        let (reaper_tx, _reaper_rx) = bounded::<PreparedGraph>(8);

        let mut rt = RtProcessor::new(sr, 1024, cmd_rx, midi_rx, telemetry_tx, input_rx, reaper_tx);

        // Explicitly pass output_bus_index: Some(2) pointing to the Master track slot (legacy/external callers)
        let mut graph = PreparedGraph {
            retired_rack_slots: Vec::with_capacity(MAX_MIX_TRACKS),
            midi_timeline: MidiTimeline::default(),
            live_midi: LiveMidiTracks::default(),
            logic_monitor: false,
            bpm: 120.0,
            time_sig_num: 4,
            loop_enabled: false,
            loop_start_beat: 0.0,
            loop_end_beat: 16.0,
            aux_order: vec![],
            aux_keys: None,
            tracks: vec![
                PreparedTrack {
                    kind: TrackKindRt::Audio,
                    trim_lin: 1.0,
                    fader_lin: 1.0,
                    pan: 0.0,
                    mute: false,
                    solo: false,
                    solo_safe: false,
                    record_arm: false,
                    input_monitor: false,
                    phase: 1.0,
                    output_bus_index: Some(2),
                    group_id: None,
                    vca_target_group: None,
                    synth_patch: SynthPatch::AnalogPad,
                    automation_enabled: true,
                    automation_points: vec![EngineAutoPoint { beat: 0.0, value: 0.78 }],
                    sends: Vec::new(),
                    inserts: vec![make_slot("eq0", StockPluginKind::SculptEq)],
                },
                PreparedTrack {
                    kind: TrackKindRt::Midi,
                    trim_lin: 1.0,
                    fader_lin: 0.8,
                    pan: 0.0,
                    mute: false,
                    solo: false,
                    solo_safe: false,
                    record_arm: false,
                    input_monitor: false,
                    phase: 1.0,
                    output_bus_index: Some(2),
                    group_id: None,
                    vca_target_group: None,
                    synth_patch: SynthPatch::GlassKeys,
                    automation_enabled: false,
                    automation_points: Vec::new(),
                    sends: Vec::new(),
                    inserts: Vec::new(),
                },
                PreparedTrack {
                    kind: TrackKindRt::Master,
                    trim_lin: 1.0,
                    fader_lin: 1.0,
                    pan: 0.0,
                    mute: false,
                    solo: false,
                    solo_safe: true,
                    record_arm: false,
                    input_monitor: false,
                    phase: 1.0,
                    output_bus_index: None,
                    group_id: None,
                    vca_target_group: None,
                    synth_patch: SynthPatch::AnalogPad,
                    automation_enabled: false,
                    automation_points: Vec::new(),
                    sends: Vec::new(),
                    inserts: vec![make_slot("lim", StockPluginKind::ClampLimiter)],
                },
            ],
            regions: vec![
                PreparedRegion {
                    id: "aud_master".to_string(),
                    track_index: 0,
                    is_midi: false,
                    start_beat: 0.0,
                    duration_beats: 2.0,
                    offset_beats: 0.0,
                    clip_gain_lin: 1.0,
                    fade_shape: Default::default(),
                    fade_in_beats: 0.0,
                    fade_out_beats: 0.0,
                    muted: false,
                    audio: Some(decoded),
                    active_gates: Vec::new(),
                    take_segments: Vec::new(),
                    midi_notes: Vec::new(),
                },
                PreparedRegion {
                    id: "midi_master".to_string(),
                    track_index: 1,
                    is_midi: true,
                    start_beat: 2.0,
                    duration_beats: 2.0,
                    offset_beats: 0.0,
                    clip_gain_lin: 1.0,
                    fade_shape: Default::default(),
                    fade_in_beats: 0.0,
                    fade_out_beats: 0.0,
                    muted: false,
                    audio: None,
                    active_gates: Vec::new(),
                    take_segments: Vec::new(),
                    midi_notes: vec![EngineMidiNote {
                        pitch: 64,
                        start_beat: 0.0,
                        duration_beats: 1.5,
                        velocity: 110,
                    }],
                },
            ],
            ref_audio: None,
            ref_active_b: false,
            ref_match_lin: 1.0,
            ref_ceiling_db: 0.0,
            metronome_enabled: None,
            new_project: false,
        };

        graph.midi_timeline = MidiTimeline::prepare(&mut graph.regions);
        let status = Arc::new(AtomicU32::new(0));
        cmd_tx.try_send(EngineCommand::ConfirmSession(status.clone())).ok().unwrap();
        rt.process_interleaved(&mut [0.0; 4], 2, false);
        assert_eq!(status.load(Ordering::Acquire), 2);
        status.store(0, Ordering::Release);
        cmd_tx.try_send(EngineCommand::SwapGraph(graph)).ok().unwrap();
        cmd_tx.try_send(EngineCommand::ConfirmSession(status.clone())).ok().unwrap();
        assert_eq!(status.load(Ordering::Acquire), 0);
        rt.process_interleaved(&mut [0.0; 4], 2, true);
        assert_eq!(status.load(Ordering::Acquire), 1);
        rt.apply_command(EngineCommand::Play, true);

        let mut out = vec![0.0_f32; 512 * 2];
        let mut aud_peak = 0.0_f32;
        for _ in 0..8 {
            rt.process_interleaved(&mut out, 2, true);
            for &v in &out {
                aud_peak = aud_peak.max(v.abs());
            }
        }
        assert!(
            aud_peak > 0.05,
            "audio track targeting Master index produced silent output (peak {aud_peak})"
        );

        rt.apply_command(EngineCommand::SeekBeats(2.05), true);
        let mut midi_peak = 0.0_f32;
        for _ in 0..8 {
            rt.process_interleaved(&mut out, 2, true);
            for &v in &out {
                midi_peak = midi_peak.max(v.abs());
            }
        }
        assert!(
            midi_peak > 0.02,
            "MIDI track targeting Master index produced silent output (peak {midi_peak})"
        );

        // Only channel 48 has a clip, with the master on channel 49. Drive it
        // far above unity and verify the linked monitor ceiling and master mute.
        let mut audio = rt.graph.tracks[0].clone();
        audio.output_bus_index = None;
        audio.inserts.clear();
        let mut master = rt.graph.tracks[2].clone();
        master.inserts.clear();
        rt.graph.tracks = vec![audio; 48];
        rt.graph.tracks.push(master);
        rt.graph.regions.truncate(1);
        rt.graph.regions[0].track_index = 47;
        rt.graph.regions[0].clip_gain_lin = 100.0;
        rt.graph.logic_monitor = true;
        rt.apply_command(EngineCommand::SeekBeats(0.0), true);
        for _ in 0..24 {
            rt.process_interleaved(&mut out, 2, true);
            assert!(out.iter().all(|v| v.is_finite() && v.abs() <= 0.25001));
            assert!(out.iter().any(|v| v.abs() > 0.05));
        }
        rt.graph.tracks[48].mute = true;
        rt.process_interleaved(&mut out, 2, true);
        assert!(out.iter().all(|v| *v == 0.0));
    }
}

#[cfg(test)]
mod clip_fade_tests {
    use super::{FadeShape, FadeMode};
    #[test]
    fn speed_fades_join_at_unity_and_s_curves_are_complementary() {
        let speed = FadeShape { in_mode: FadeMode::Speed, out_mode: FadeMode::Speed, ..Default::default() };
        for (beat, expected) in [(0.0, 0.5), (0.5, 0.625), (1.0, 1.0), (3.0, 3.0), (3.5, 3.375), (4.0, 3.5)] {
            assert_eq!(speed.sample(beat, 4.0, 1.0, 1.0), (expected, 1.0));
        }
        let shape = FadeShape {in_mode: FadeMode::SCurve, out_mode: FadeMode::SCurve, ..Default::default()};
        for t in [0.0, 0.25, 0.5, 0.75, 1.0] {
            assert_eq!(shape.sample(t,1.0,1.0,0.0).1 + shape.sample(t,1.0,0.0,1.0).1, 1.0);
        }
    }

    #[test]
    fn equal_power_and_tape_edges_are_continuous_and_seekable() {
        let shape = FadeShape {in_curve:-1.0, out_curve:-1.0, in_rate:2.0, out_rate:0.5, ..Default::default()};
        for i in 0..=100 {
            let beat = i as f64 / 100.0;
            let (source,a) = shape.sample(beat,4.0,1.0,0.0);
            let (_,b) = shape.sample(3.0+beat,4.0,0.0,1.0);
            assert!((a*a+b*b-1.0).abs()<1e-5);
            assert!((0.0..=1.0).contains(&source));
        }
        let dt = 1e-5;
        assert!((shape.sample(dt,4.0,1.0,1.0).0/dt-2.0).abs()<0.001);
        assert!(((4.0-shape.sample(4.0-dt,4.0,1.0,1.0).0)/dt-0.5).abs()<0.001);
        assert_eq!(shape.sample(2.0,4.0,1.0,1.0),(2.0,1.0));
    }
}

#[cfg(test)]
mod routing_tests;

#[cfg(test)]
mod true_peak_tests;
