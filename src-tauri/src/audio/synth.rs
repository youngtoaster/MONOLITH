//! Zero-allocation multi-timbral polyphonic synthesizer & drum kit engine
//! shared identically by real-time `cpal` playback, hardware `midir` input,
//! KeyMatrix virtual keyboard, and offline stem/master bounce rendering.

use serde::{Deserialize, Serialize};

pub const MAX_SYNTH_VOICES: usize = 32;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SynthPatch {
    AnalogPad,
    Sub808,
    GlassKeys,
    PolyPluck,
    StudioKit,
}

impl Default for SynthPatch {
    fn default() -> Self {
        Self::AnalogPad
    }
}

#[derive(Clone, Copy, Default)]
pub struct SynthVoice {
    pub active: bool,
    pub releasing: bool,
    pub sustained: bool,
    /// Timeline start/release in beats. None belongs to the live MIDI input.
    pub(super) timeline: Option<(f64, f64)>,
    pub track_index: usize,
    pub note: u8,
    pub velocity: f32,
    pub patch: SynthPatch,
    pub phase_a: f32,
    pub phase_b: f32,
    pub env: f32,
    pub age_samples: u32,
    pub filter_z: f32,
    pub rng_state: u32,
}

#[inline(always)]
fn midi_note_to_hz(note: u8, pitch_bend_semitones: f32) -> f32 {
    440.0 * 2.0_f32.powf((note as f32 + pitch_bend_semitones - 69.0) / 12.0)
}

#[inline(always)]
fn next_noise(state: &mut u32) -> f32 {
    let mut x = if *state == 0 { 0x6D2B_79F5 } else { *state };
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    *state = x;
    (x as f32 / u32::MAX as f32) * 2.0 - 1.0
}

#[inline(always)]
fn polyblep_saw(phase: f32, dt: f32) -> f32 {
    let mut v = 2.0 * phase - 1.0;
    if phase < dt {
        let t = phase / dt.max(1e-6);
        v -= t + t - t * t - 1.0;
    } else if phase > 1.0 - dt {
        let t = (phase - 1.0) / dt.max(1e-6);
        v -= t * t + t + t + 1.0;
    }
    v
}

pub struct SynthBank {
    pub voices: [SynthVoice; MAX_SYNTH_VOICES],
}

impl Default for SynthBank {
    fn default() -> Self {
        Self::new()
    }
}

impl SynthBank {
    pub fn new() -> Self {
        Self {
            voices: [SynthVoice::default(); MAX_SYNTH_VOICES],
        }
    }

    pub fn note_on(&mut self, track_index: usize, note: u8, velocity: u8, patch: SynthPatch) {
        self.start_voice(track_index, note, velocity, patch, None);
    }

    pub(super) fn start_voice(
        &mut self, track_index: usize, note: u8, velocity: u8, patch: SynthPatch,
        timeline: Option<(f64, f64)>,
    ) -> &mut SynthVoice {
        let mut target_slot = 0usize;
        let mut min_env = f32::MAX;
        for (idx, v) in self.voices.iter().enumerate() {
            if v.active && v.note == note && v.track_index == track_index &&
                v.timeline.is_some() == timeline.is_some()
            {
                target_slot = idx;
                break;
            }
            let level = if v.active { v.env } else { -1.0 };
            if level < min_env {
                min_env = level;
                target_slot = idx;
            }
        }
        self.voices[target_slot] = SynthVoice {
            active: true,
            releasing: false,
            sustained: false,
            timeline,
            track_index,
            note,
            velocity: (velocity as f32 / 127.0).clamp(0.05, 1.0),
            patch,
            phase_a: 0.0,
            phase_b: 0.0,
            env: 0.002,
            age_samples: 0,
            filter_z: 0.0,
            rng_state: 0x9E37_79B9 ^ ((note as u32) << 8) ^ (track_index as u32),
        };
        &mut self.voices[target_slot]
    }

    // Repositioning the timeline is not a key-up from the performer.
    pub(super) fn clear_timeline(&mut self) {
        for voice in &mut self.voices {
            if voice.timeline.is_some() {
                *voice = SynthVoice::default();
            }
        }
    }

    pub fn note_off(&mut self, track_index: usize, note: u8, sustain_down: bool) {
        for v in &mut self.voices {
            if v.active && v.timeline.is_none() && v.note == note && v.track_index == track_index {
                if sustain_down {
                    v.sustained = true;
                } else {
                    v.releasing = true;
                }
            }
        }
    }

    pub fn release_sustained(&mut self) {
        for v in &mut self.voices {
            if v.active && v.sustained {
                v.sustained = false;
                v.releasing = true;
            }
        }
    }

    pub(super) fn clear_input(&mut self, track: usize) {
        for voice in &mut self.voices {
            if voice.timeline.is_none() && voice.track_index == track {
                *voice = SynthVoice::default();
            }
        }
    }

    pub fn all_notes_off(&mut self) {
        for v in &mut self.voices {
            v.active = false;
            v.releasing = false;
            v.sustained = false;
            v.env = 0.0;
        }
    }

    /// Synthesizes one sample frame `(left, right)` for a single voice and advances its state.
    #[inline(always)]
    pub fn render_voice_sample(
        v: &mut SynthVoice,
        sample_rate: f32,
        pitch_bend_semitones: f32,
    ) -> (f32, f32) {
        let sr = sample_rate.max(8000.0);
        let t_sec = v.age_samples as f32 / sr;
        v.age_samples = v.age_samples.saturating_add(1);

        match v.patch {
            SynthPatch::AnalogPad => {
                let atk = 1.0 / (sr * 0.045).max(1.0);
                let rel = (-1.0 / (sr * 0.42).max(1.0)).exp();
                if v.releasing {
                    v.env *= rel;
                    if v.env < 0.0003 {
                        v.active = false;
                        return (0.0, 0.0);
                    }
                } else if v.env < 1.0 {
                    v.env = (v.env + atk).min(1.0);
                }

                let freq = midi_note_to_hz(v.note, pitch_bend_semitones);
                let dt_a = (freq * 0.9965) / sr;
                let dt_b = (freq * 1.0035) / sr;
                let saw_a = polyblep_saw(v.phase_a, dt_a);
                let saw_b = polyblep_saw(v.phase_b, dt_b);
                v.phase_a = (v.phase_a + dt_a).fract();
                v.phase_b = (v.phase_b + dt_b).fract();

                // Warm 1-pole resonant low-pass filter
                let cutoff = (0.08 + v.velocity * 0.16 + v.env * 0.10).clamp(0.04, 0.45);
                let raw = (saw_a + saw_b) * 0.5;
                v.filter_z += cutoff * (raw - v.filter_z);
                let out_l = (v.filter_z * 0.72 + saw_a * 0.14) * v.env * v.velocity * 0.24;
                let out_r = (v.filter_z * 0.72 + saw_b * 0.14) * v.env * v.velocity * 0.24;
                (out_l, out_r)
            }
            SynthPatch::Sub808 => {
                let atk = 1.0 / (sr * 0.004).max(1.0);
                let rel = (-1.0 / (sr * 0.22).max(1.0)).exp();
                if v.releasing {
                    v.env *= rel;
                    if v.env < 0.0003 {
                        v.active = false;
                        return (0.0, 0.0);
                    }
                } else if v.env < 1.0 {
                    v.env = (v.env + atk).min(1.0);
                }
                let base_freq = midi_note_to_hz(v.note, pitch_bend_semitones);
                let punch_mult = 1.0 + 1.8 * (-t_sec * 42.0).exp();
                let dt = (base_freq * punch_mult) / sr;
                let s = (v.phase_a * std::f32::consts::TAU).sin();
                let sat = (s * (1.2 + v.velocity * 1.1)).tanh() * 0.85;
                v.phase_a = (v.phase_a + dt).fract();
                let val = sat * v.env * v.velocity * 0.42;
                (val, val)
            }
            SynthPatch::GlassKeys => {
                let atk = 1.0 / (sr * 0.005).max(1.0);
                let rel = (-1.0 / (sr * 0.26).max(1.0)).exp();
                if v.releasing {
                    v.env *= rel;
                    if v.env < 0.0003 {
                        v.active = false;
                        return (0.0, 0.0);
                    }
                } else {
                    v.env = (v.env + atk).min(1.0);
                }
                let sustain_taper = (-t_sec * 1.4).exp().max(0.18);
                let freq = midi_note_to_hz(v.note, pitch_bend_semitones);
                let dt = freq / sr;
                let mod_sig = (v.phase_b * std::f32::consts::TAU).sin() * (1.6 * (-t_sec * 7.5).exp());
                let car = (v.phase_a * std::f32::consts::TAU + mod_sig).sin();
                let shimmer = (v.phase_a * std::f32::consts::TAU * 2.0).sin() * 0.18 * (-t_sec * 4.0).exp();
                v.phase_a = (v.phase_a + dt).fract();
                v.phase_b = (v.phase_b + dt * 3.0).fract();
                let val = (car + shimmer) * v.env * sustain_taper * v.velocity * 0.26;
                (val, val * 0.96)
            }
            SynthPatch::PolyPluck => {
                let atk = 1.0 / (sr * 0.003).max(1.0);
                let rel = (-1.0 / (sr * 0.14).max(1.0)).exp();
                if v.releasing {
                    v.env *= rel;
                    if v.env < 0.0003 {
                        v.active = false;
                        return (0.0, 0.0);
                    }
                } else {
                    v.env = (v.env + atk).min(1.0);
                }
                let decay = (-t_sec * 5.2).exp().max(0.06);
                let freq = midi_note_to_hz(v.note, pitch_bend_semitones);
                let dt = freq / sr;
                let osc = polyblep_saw(v.phase_a, dt);
                v.phase_a = (v.phase_a + dt).fract();
                let cutoff = (0.04 + decay * 0.42 * v.velocity).clamp(0.03, 0.55);
                v.filter_z += cutoff * (osc - v.filter_z);
                let val = v.filter_z * v.env * decay * v.velocity * 0.28;
                (val, val)
            }
            SynthPatch::StudioKit => {
                let n = v.note % 12;
                // Map percussion by note class around C2..B2 (or any octave)
                let (l, r, alive) = match v.note {
                    35 | 36 | 48 => {
                        // Kick drum
                        let amp = (-t_sec * 9.5).exp();
                        let freq = 46.0 + 135.0 * (-t_sec * 45.0).exp();
                        v.phase_a = (v.phase_a + freq / sr).fract();
                        let body = ((v.phase_a * std::f32::consts::TAU).sin() * 1.4).tanh() * amp;
                        let click = next_noise(&mut v.rng_state) * (-t_sec * 240.0).exp() * 0.25;
                        let s = (body + click) * v.velocity * 0.65;
                        (s, s, amp > 0.002)
                    }
                    38 | 40 => {
                        // Snare
                        let body_env = (-t_sec * 22.0).exp();
                        let noise_env = (-t_sec * 16.0).exp();
                        v.phase_a = (v.phase_a + 185.0 / sr).fract();
                        let tone = (v.phase_a * std::f32::consts::TAU).sin() * body_env * 0.45;
                        let raw_n = next_noise(&mut v.rng_state);
                        v.filter_z += 0.35 * (raw_n - v.filter_z);
                        let crisp = (raw_n - v.filter_z) * noise_env * 0.55;
                        let s = (tone + crisp) * v.velocity * 0.55;
                        (s, s * 0.96, noise_env > 0.002)
                    }
                    39 => {
                        // Clap
                        let burst = if t_sec < 0.032 && ((t_sec * 110.0) as i32) % 2 == 0 {
                            1.0
                        } else {
                            (-t_sec * 18.0).exp()
                        };
                        let raw_n = next_noise(&mut v.rng_state);
                        v.filter_z += 0.28 * (raw_n - v.filter_z);
                        let s = (raw_n - v.filter_z) * burst * v.velocity * 0.48;
                        (s * 0.94, s, burst > 0.003)
                    }
                    42 | 44 => {
                        // Closed hi-hat
                        let env = (-t_sec * 46.0).exp();
                        let raw_n = next_noise(&mut v.rng_state);
                        v.filter_z += 0.52 * (raw_n - v.filter_z);
                        let s = (raw_n - v.filter_z) * env * v.velocity * 0.34;
                        (s, s * 0.9, env > 0.002)
                    }
                    46 | 49 | 51 => {
                        // Open hat / Cymbal
                        let env = (-t_sec * 6.5).exp();
                        let raw_n = next_noise(&mut v.rng_state);
                        v.filter_z += 0.48 * (raw_n - v.filter_z);
                        let s = (raw_n - v.filter_z) * env * v.velocity * 0.30;
                        (s * 0.92, s, env > 0.002)
                    }
                    _ => {
                        // Tuned tom / perc
                        let amp = (-t_sec * 12.0).exp();
                        let base = 75.0 + (n as f32) * 14.0;
                        let freq = base + base * (-t_sec * 24.0).exp();
                        v.phase_a = (v.phase_a + freq / sr).fract();
                        let s = (v.phase_a * std::f32::consts::TAU).sin() * amp * v.velocity * 0.44;
                        (s, s, amp > 0.002)
                    }
                };
                if !alive {
                    v.active = false;
                }
                (l, r)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn synth_renders_nonzero_signal_for_all_patches() {
        let patches = [
            SynthPatch::AnalogPad,
            SynthPatch::Sub808,
            SynthPatch::GlassKeys,
            SynthPatch::PolyPluck,
            SynthPatch::StudioKit,
        ];
        for patch in patches {
            let mut bank = SynthBank::new();
            bank.note_on(0, 60, 110, patch);
            let mut peak = 0.0_f32;
            for _ in 0..2048 {
                for v in &mut bank.voices {
                    if v.active {
                        let (l, r) = SynthBank::render_voice_sample(v, 48_000.0, 0.0);
                        peak = peak.max(l.abs()).max(r.abs());
                        assert!(l.is_finite() && r.is_finite());
                    }
                }
            }
            assert!(peak > 0.01, "patch {:?} produced silence", patch);
        }
    }

    #[test]
    fn sustain_and_release_deactivates_voice() {
        let mut bank = SynthBank::new();
        bank.note_on(0, 64, 100, SynthPatch::PolyPluck);
        bank.note_off(0, 64, true);
        assert!(bank.voices.iter().any(|v| v.active && v.sustained));
        bank.release_sustained();
        for _ in 0..48_000 {
            for v in &mut bank.voices {
                if v.active {
                    let _ = SynthBank::render_voice_sample(v, 48_000.0, 0.0);
                }
            }
        }
        assert!(
            bank.voices.iter().all(|v| !v.active),
            "released voice stayed active forever"
        );
    }
}
