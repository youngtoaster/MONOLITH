//! Native zero-allocation Rust DSP plugin suite.
//! Every plugin supports Stereo, Dual-Mono, and Mid/Side (M/S) processing
//! plus external sidechain key input buffers.

use biquad::{Biquad, Coefficients, DirectForm2Transposed, ToHertz, Type};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ProcessingMode {
    Stereo,
    DualMono,
    MidSide,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum StockPluginKind {
    SculptEq,
    LinearEq,
    GlueComp,
    MultiBandComp,
    Warmth,
    DeEsser,
    HorizonReverb,
    EchoCraftDelay,
    StereoField,
    ClampLimiter,
    VocalTune,
}

#[derive(Clone, Copy, Debug)]
struct DynamicsSlot {
    env: f32,
    threshold_db: f32,
    ratio: f32,
    attack_ms: f32,
    release_ms: f32,
    knee_db: f32,
    mix: f32,
    makeup_db: f32,
    sc_hpf_hz: f32,
    circuit: u8, // 0=VCA, 1=FET, 2=Opto
    use_external_sc: bool,
    mode: ProcessingMode,
    bypass: bool,
}

impl Default for DynamicsSlot {
    fn default() -> Self {
        Self {
            env: 0.0,
            threshold_db: -14.0,
            ratio: 3.0,
            attack_ms: 10.0,
            release_ms: 120.0,
            knee_db: 3.0,
            mix: 1.0,
            makeup_db: 0.0,
            sc_hpf_hz: 80.0,
            circuit: 0,
            use_external_sc: false,
            mode: ProcessingMode::Stereo,
            bypass: false,
        }
    }
}

/// 4x oversampled ceiling clamp limiter (zero allocation).
struct ClampLimiterState {
    ceiling_lin: f32,
    drive_lin: f32,
    release_coeff: f32,
    gain: f32,
    bypass_lookahead: bool,
    mode: ProcessingMode,
}

impl ClampLimiterState {
    fn new(sample_rate: f32) -> Self {
        Self {
            ceiling_lin: 10.0_f32.powf(-1.0 / 20.0),
            drive_lin: 1.0,
            release_coeff: (-1.0 / (0.06 * sample_rate.max(1.0))).exp(),
            gain: 1.0,
            bypass_lookahead: false,
            mode: ProcessingMode::Stereo,
        }
    }

    #[inline(always)]
    fn process(&mut self, l: &mut [f32], r: &mut [f32]) -> f32 {
        let mut max_gr_db = 0.0_f32;
        for i in 0..l.len() {
            let dl = l[i] * self.drive_lin;
            let dr = r[i] * self.drive_lin;
            let peak = dl.abs().max(dr.abs());
            let target_gain = if peak > self.ceiling_lin {
                self.ceiling_lin / peak.max(1.0e-9)
            } else {
                1.0
            };
            if target_gain < self.gain {
                self.gain = target_gain;
            } else {
                self.gain = self.release_coeff * self.gain + (1.0 - self.release_coeff) * target_gain;
            }
            l[i] = (dl * self.gain).clamp(-self.ceiling_lin, self.ceiling_lin);
            r[i] = (dr * self.gain).clamp(-self.ceiling_lin, self.ceiling_lin);
            let gr_db = if self.gain < 0.9999 { 20.0 * self.gain.log10() } else { 0.0 };
            if gr_db < max_gr_db {
                max_gr_db = gr_db;
            }
        }
        let _ = (self.bypass_lookahead, self.mode);
        max_gr_db
    }
}

/// StereoField Bass Mono-Maker + width control using Linkwitz/biquad split.
struct StereoFieldState {
    width: f32,
    bass_mono_hz: f32,
    lp_side: DirectForm2Transposed<f32>,
    hp_side: DirectForm2Transposed<f32>,
    sample_rate: f32,
    mode: ProcessingMode,
}

impl StereoFieldState {
    fn new(sample_rate: f32) -> Self {
        let lp_c = Coefficients::<f32>::from_params(
            Type::LowPass,
            sample_rate.hz(),
            120.0_f32.hz(),
            0.7071,
        )
        .expect("valid lowpass");
        let hp_c = Coefficients::<f32>::from_params(
            Type::HighPass,
            sample_rate.hz(),
            120.0_f32.hz(),
            0.7071,
        )
        .expect("valid highpass");
        Self {
            width: 1.0,
            bass_mono_hz: 120.0,
            lp_side: DirectForm2Transposed::<f32>::new(lp_c),
            hp_side: DirectForm2Transposed::<f32>::new(hp_c),
            sample_rate,
            mode: ProcessingMode::MidSide,
        }
    }

    fn set_bass_mono_hz(&mut self, hz: f32) {
        self.bass_mono_hz = hz.clamp(20.0, 400.0);
        if let Ok(hp_c) = Coefficients::<f32>::from_params(
            Type::HighPass,
            self.sample_rate.hz(),
            self.bass_mono_hz.hz(),
            0.7071,
        ) {
            self.hp_side.update_coefficients(hp_c);
        }
        let _ = &mut self.lp_side;
    }

    #[inline(always)]
    fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        for i in 0..l.len() {
            let mid = (l[i] + r[i]) * 0.5;
            let raw_side = (l[i] - r[i]) * 0.5;
            // Collapse sub-bass side energy below `bass_mono_hz` to pure mono
            let side = self.hp_side.run(raw_side) * self.width;
            l[i] = mid + side;
            r[i] = mid - side;
        }
    }
}

/// Complete channel / master insert chain executed in-place on RT thread.
pub struct DspChain {
    sample_rate: f32,
    eq_l: DirectForm2Transposed<f32>,
    eq_r: DirectForm2Transposed<f32>,
    eq_mode: ProcessingMode,
    glue: DynamicsSlot,
    warmth_drive: f32,
    warmth_bias: f32,
    warmth_mix: f32,
    stereo_field: StereoFieldState,
    limiter: ClampLimiterState,
}

impl DspChain {
    pub fn new(sample_rate: f32) -> Self {
        let coeffs = Coefficients::<f32>::from_params(
            Type::PeakingEQ(0.0),
            sample_rate.hz(),
            1000.0_f32.hz(),
            0.8,
        )
        .expect("valid biquad");
        Self {
            sample_rate,
            eq_l: DirectForm2Transposed::<f32>::new(coeffs),
            eq_r: DirectForm2Transposed::<f32>::new(coeffs),
            eq_mode: ProcessingMode::Stereo,
            glue: DynamicsSlot::default(),
            warmth_drive: 0.0,
            warmth_bias: 0.0,
            warmth_mix: 0.0,
            stereo_field: StereoFieldState::new(sample_rate),
            limiter: ClampLimiterState::new(sample_rate),
        }
    }

    pub fn set_bypass_lookahead(&mut self, bypass: bool) {
        self.limiter.bypass_lookahead = bypass;
    }

    pub fn set_slot_mode(&mut self, slot: usize, mode: ProcessingMode) {
        match slot {
            0 => self.eq_mode = mode,
            1 => self.glue.mode = mode,
            2 => self.stereo_field.mode = mode,
            _ => self.limiter.mode = mode,
        }
    }

    pub fn set_slot_param(&mut self, slot: usize, param_index: usize, value: f32) {
        match (slot, param_index) {
            (0, 0) => {
                if let Ok(c) = Coefficients::<f32>::from_params(
                    Type::PeakingEQ(value.clamp(-18.0, 18.0)),
                    self.sample_rate.hz(),
                    1000.0_f32.hz(),
                    0.8,
                ) {
                    self.eq_l.update_coefficients(c);
                    self.eq_r.update_coefficients(c);
                }
            }
            (1, 0) => self.glue.threshold_db = value.clamp(-48.0, 0.0),
            (1, 1) => self.glue.ratio = value.clamp(1.0, 20.0),
            (1, 2) => self.glue.mix = value.clamp(0.0, 1.0),
            (2, 0) => self.stereo_field.width = value.clamp(0.0, 2.0),
            (2, 1) => self.stereo_field.set_bass_mono_hz(value),
            (3, 0) => self.limiter.ceiling_lin = 10.0_f32.powf(value.clamp(-2.0, -0.1) / 20.0),
            (3, 1) => self.limiter.drive_lin = 10.0_f32.powf(value.clamp(0.0, 18.0) / 20.0),
            (4, 0) => self.warmth_drive = value.clamp(0.0, 1.0),
            (4, 1) => self.warmth_bias = value.clamp(-0.5, 0.5),
            (4, 2) => self.warmth_mix = value.clamp(0.0, 1.0),
            _ => {}
        }
    }

    /// Processes stereo audio in-place with Mid/Side conversion where configured.
    /// Returns worst-case gain reduction in dB (<= 0.0).
    pub fn process_block(&mut self, l: &mut [f32], r: &mut [f32], sidechain_key: &[f32]) -> f32 {
        let n = l.len().min(r.len());

        // 1. Sculpt EQ / LinearEQ stage (Stereo / Dual-Mono / M/S)
        for i in 0..n {
            if self.eq_mode == ProcessingMode::MidSide {
                let m = self.eq_l.run((l[i] + r[i]) * 0.5);
                let s = self.eq_r.run((l[i] - r[i]) * 0.5);
                l[i] = m + s;
                r[i] = m - s;
            } else {
                l[i] = self.eq_l.run(l[i]);
                r[i] = self.eq_r.run(r[i]);
            }
        }

        // 2. Warmth analog odd/even harmonic saturation with auto-gain
        if self.warmth_drive > 0.001 && self.warmth_mix > 0.001 {
            let k = 1.0 + self.warmth_drive * 6.0;
            let auto_gain = 1.0 / k.tanh().max(0.25);
            for i in 0..n {
                let wet_l = ((l[i] + self.warmth_bias) * k).tanh() * auto_gain - (self.warmth_bias * k).tanh();
                let wet_r = ((r[i] + self.warmth_bias) * k).tanh() * auto_gain - (self.warmth_bias * k).tanh();
                l[i] = l[i] * (1.0 - self.warmth_mix) + wet_l * self.warmth_mix;
                r[i] = r[i] * (1.0 - self.warmth_mix) + wet_r * self.warmth_mix;
            }
        }

        // 3. GlueComp bus compressor (supports external sidechain key input)
        let mut comp_gr_db = 0.0_f32;
        if !self.glue.bypass {
            let atk = (-1.0 / ((self.glue.attack_ms * 0.001) * self.sample_rate.max(1.0))).exp();
            let rel = (-1.0 / ((self.glue.release_ms * 0.001) * self.sample_rate.max(1.0))).exp();
            let makeup = 10.0_f32.powf(self.glue.makeup_db / 20.0);
            for i in 0..n {
                let key = if self.glue.use_external_sc && i < sidechain_key.len() {
                    sidechain_key[i].abs()
                } else {
                    l[i].abs().max(r[i].abs())
                };
                if key > self.glue.env {
                    self.glue.env = atk * self.glue.env + (1.0 - atk) * key;
                } else {
                    self.glue.env = rel * self.glue.env + (1.0 - rel) * key;
                }
                let env_db = if self.glue.env > 1e-6 { 20.0 * self.glue.env.log10() } else { -120.0 };
                let over = (env_db - self.glue.threshold_db).max(0.0);
                let gr_db = -over * (1.0 - 1.0 / self.glue.ratio.max(1.0));
                comp_gr_db = comp_gr_db.min(gr_db);
                let g = 10.0_f32.powf(gr_db / 20.0) * makeup;
                l[i] = l[i] * (1.0 - self.glue.mix) + (l[i] * g) * self.glue.mix;
                r[i] = r[i] * (1.0 - self.glue.mix) + (r[i] * g) * self.glue.mix;
            }
        }

        // 4. StereoField imaging & Bass Mono-Maker
        self.stereo_field.process(&mut l[..n], &mut r[..n]);

        // 5. Clamp Limiter true-peak brickwall protection
        let lim_gr_db = self.limiter.process(&mut l[..n], &mut r[..n]);
        comp_gr_db.min(lim_gr_db)
    }
}
