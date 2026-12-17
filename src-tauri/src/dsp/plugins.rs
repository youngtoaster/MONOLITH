//! Zero-allocation native Rust DSP plugin suite supporting per-track and bus inserts:
//! Sculpt EQ, LinearEQ, GlueComp, MultiBand Comp, Warmth, De-Esser,
//! Horizon Reverb, EchoCraft Delay, StereoField, Clamp Limiter, and VocalTune.

mod studio;
use biquad::{Biquad, Coefficients, DirectForm2Transposed, ToHertz, Type};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;

use crate::plugins::instance::{get_live_slot_instance, ExternalPluginSpec, HostedExternalPlugin};

pub const MAX_INSERTS_PER_TRACK: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ProcessingMode {
    Stereo,
    DualMono,
    MidSide,
}

impl Default for ProcessingMode {
    fn default() -> Self {
        Self::Stereo
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StockPluginKind {
    Gain,
    SculptEq,
    LinearEq,
    GlueComp,
    MultibandComp,
    Warmth,
    DeEsser,
    HorizonReverb,
    EchocraftDelay,
    Stereofield,
    ClampLimiter,
    VocalTune,
    PitchShift,
    Chorus,
    Tremolo,
    Bitcrusher,
    SampleDelay,
    PrismEq,
    LevelComp,
    PlatinumRoom,
    VoiceTransform,
    TwinDelay,
    DoubleTrack,
    Pedalboard,
    BpmCounter,
    NoiseGate,
    VoxLevel,
    Distortion,
    Overdrive,
    AirExciter,
    ClickSynth,
    External,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EqBandConfig {
    pub id: i32,
    pub enabled: bool,
    #[serde(rename = "type")]
    pub band_type: String, // "hp" | "ls" | "bell" | "hs" | "lp"
    pub freq: f32,
    pub gain: f32,
    pub q: f32,
    pub routing: String, // "Stereo" | "Mid" | "Side"
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PluginSlotConfig {
    pub id: String,
    pub kind: StockPluginKind,
    pub bypass: bool,
    pub mode: ProcessingMode,
    pub sidechain_track_index: Option<usize>,
    pub params: HashMap<String, serde_json::Value>,
    pub eq_bands: Vec<EqBandConfig>,
    #[serde(default)]
    pub external: Option<ExternalPluginSpec>,
}

impl PluginSlotConfig {
    pub fn param_f32(&self, key: &str, default: f32) -> f32 {
        self.params
            .get(key)
            .and_then(|v| v.as_f64())
            .map(|v| v as f32)
            .unwrap_or(default)
    }

    pub fn param_bool(&self, key: &str, default: bool) -> bool {
        self.params
            .get(key)
            .and_then(|v| v.as_bool())
            .unwrap_or(default)
    }

    pub fn param_str<'a>(&'a self, key: &str, default: &'a str) -> &'a str {
        self.params
            .get(key)
            .and_then(|v| v.as_str())
            .unwrap_or(default)
    }
}

fn make_biquad(
    band_type: &str,
    sample_rate: f32,
    freq: f32,
    gain: f32,
    q: f32,
) -> Coefficients<f32> {
    let sr = sample_rate.max(8000.0);
    let max_f = (sr * 0.46).min(20_000.0);
    let f = freq.clamp(20.0, max_f);
    let q_clamped = q.clamp(0.25, 12.0);
    let g_clamped = gain.clamp(-18.0, 18.0);
    let btype = match band_type {
        "hp" => Type::HighPass,
        "ls" => Type::LowShelf(g_clamped),
        "hs" => Type::HighShelf(g_clamped),
        "lp" => Type::LowPass,
        _ => Type::PeakingEQ(g_clamped),
    };
    Coefficients::<f32>::from_params(btype, sr.hz(), f.hz(), q_clamped)
        .unwrap_or_else(|_| {
            Coefficients::<f32>::from_params(Type::PeakingEQ(0.0), sr.hz(), 1000.0_f32.hz(), 0.7071)
                .expect("fallback biquad")
        })
}

#[inline]
fn new_filter(c: Coefficients<f32>) -> DirectForm2Transposed<f32> {
    DirectForm2Transposed::<f32>::new(c)
}

#[derive(Clone, Copy)]
struct EqBandRuntime {
    enabled: bool,
    routing: u8, // 0=Stereo, 1=Mid, 2=Side
    l: DirectForm2Transposed<f32>,
    r: DirectForm2Transposed<f32>,
}

impl EqBandRuntime {
    fn new(sr: f32) -> Self {
        let c = make_biquad("bell", sr, 1000.0, 0.0, 1.0);
        Self {
            enabled: false,
            routing: 0,
            l: new_filter(c),
            r: new_filter(c),
        }
    }

    fn update(&mut self, sr: f32, cfg: &EqBandConfig) {
        self.enabled = cfg.enabled;
        self.routing = match cfg.routing.as_str() {
            "Mid" => 1,
            "Side" => 2,
            _ => 0,
        };
        let c = make_biquad(&cfg.band_type, sr, cfg.freq, cfg.gain, cfg.q);
        self.l.update_coefficients(c);
        self.r.update_coefficients(c);
    }
}

pub struct EqProcessor {
    bands: [EqBandRuntime; 8],
    output_lin: f32,
}

impl EqProcessor {
    fn new(sr: f32, cfg: &PluginSlotConfig) -> Self {
        let mut s = Self {
            bands: [EqBandRuntime::new(sr); 8],
            output_lin: 1.0,
        };
        s.update(sr, cfg);
        s
    }

    fn update(&mut self, sr: f32, cfg: &PluginSlotConfig) {
        let out_db = cfg.param_f32("outputDb", 0.0).clamp(-18.0, 18.0);
        self.output_lin = 10.0_f32.powf(out_db * 0.05);
        for (i, band_rt) in self.bands.iter_mut().enumerate() {
            if let Some(b) = cfg.eq_bands.get(i) {
                band_rt.update(sr, b);
            } else {
                band_rt.enabled = false;
            }
        }
    }

    #[inline(always)]
    fn process(&mut self, l: &mut [f32], r: &mut [f32], mode: ProcessingMode) {
        let n = l.len().min(r.len());
        for i in 0..n {
            let mut sl = l[i];
            let mut sr_sig = r[i];
            if mode == ProcessingMode::MidSide {
                let mut mid = (sl + sr_sig) * 0.5;
                let mut side = (sl - sr_sig) * 0.5;
                for band in &mut self.bands {
                    if !band.enabled {
                        continue;
                    }
                    if band.routing != 2 {
                        mid = band.l.run(mid);
                    }
                    if band.routing != 1 {
                        side = band.r.run(side);
                    }
                }
                sl = mid + side;
                sr_sig = mid - side;
            } else {
                for band in &mut self.bands {
                    if !band.enabled {
                        continue;
                    }
                    if band.routing == 1 {
                        let m = band.l.run((sl + sr_sig) * 0.5);
                        let s = (sl - sr_sig) * 0.5;
                        sl = m + s;
                        sr_sig = m - s;
                    } else if band.routing == 2 {
                        let m = (sl + sr_sig) * 0.5;
                        let s = band.r.run((sl - sr_sig) * 0.5);
                        sl = m + s;
                        sr_sig = m - s;
                    } else {
                        sl = band.l.run(sl);
                        sr_sig = band.r.run(sr_sig);
                    }
                }
            }
            l[i] = sl * self.output_lin;
            r[i] = sr_sig * self.output_lin;
        }
    }
}

pub struct GlueCompProcessor {
    env_l: f32,
    env_r: f32,
    threshold_db: f32,
    ratio: f32,
    attack_ms: f32,
    release_ms: f32,
    knee_db: f32,
    mix: f32,
    makeup_lin: f32,
    sc_hpf: DirectForm2Transposed<f32>,
}

impl GlueCompProcessor {
    fn new(sr: f32, cfg: &PluginSlotConfig) -> Self {
        let sc_c = make_biquad("hp", sr, cfg.param_f32("scHpfHz", 90.0), 0.0, 0.7071);
        let mut s = Self {
            env_l: 0.0,
            env_r: 0.0,
            threshold_db: -16.0,
            ratio: 3.5,
            attack_ms: 12.0,
            release_ms: 140.0,
            knee_db: 3.5,
            mix: 0.85,
            makeup_lin: 1.0,
            sc_hpf: new_filter(sc_c),
        };
        s.update(sr, cfg);
        s
    }

    fn update(&mut self, sr: f32, cfg: &PluginSlotConfig) {
        let circuit = cfg.param_str("circuit", "VCA");
        let (atk_mul, rel_mul) = match circuit {
            "FET" => (0.55, 0.72),
            "Opto" => (1.8, 1.55),
            _ => (1.0, 1.0),
        };
        self.threshold_db = cfg.param_f32("thresholdDb", -16.0).clamp(-48.0, 0.0);
        self.ratio = cfg.param_f32("ratio", 3.5).clamp(1.0, 20.0);
        self.attack_ms = (cfg.param_f32("attackMs", 12.0) * atk_mul).clamp(0.3, 180.0);
        self.release_ms = (cfg.param_f32("releaseMs", 140.0) * rel_mul).clamp(10.0, 1200.0);
        self.knee_db = cfg.param_f32("kneeDb", 3.5).clamp(0.0, 12.0);
        self.mix = (cfg.param_f32("mixPct", 85.0) / 100.0).clamp(0.0, 1.0);
        self.makeup_lin = 10.0_f32.powf(cfg.param_f32("makeupDb", 0.0).clamp(-12.0, 24.0) * 0.05);
        let sc_hz = cfg.param_f32("scHpfHz", 90.0).clamp(20.0, 400.0);
        self.sc_hpf.update_coefficients(make_biquad("hp", sr, sc_hz, 0.0, 0.7071));
    }

    #[inline(always)]
    fn soft_knee_gr_db(&self, env_db: f32) -> f32 {
        let diff = env_db - self.threshold_db;
        let k = self.knee_db;
        if k <= 0.05 {
            if diff <= 0.0 {
                0.0
            } else {
                -diff * (1.0 - 1.0 / self.ratio)
            }
        } else if 2.0 * diff < -k {
            0.0
        } else if 2.0 * diff > k {
            -diff * (1.0 - 1.0 / self.ratio)
        } else {
            let x = diff + k * 0.5;
            ((1.0 / self.ratio - 1.0) * x * x) / (2.0 * k)
        }
    }

    #[inline(always)]
    fn process(
        &mut self,
        sr: f32,
        l: &mut [f32],
        r: &mut [f32],
        sidechain_key: Option<&[f32]>,
        mode: ProcessingMode,
    ) -> f32 {
        let n = l.len().min(r.len());
        let atk = (-1.0 / ((self.attack_ms * 0.001) * sr.max(1.0))).exp();
        let rel = (-1.0 / ((self.release_ms * 0.001) * sr.max(1.0))).exp();
        let mut worst_gr = 0.0_f32;

        for i in 0..n {
            let ext_sc = sidechain_key.and_then(|buf| buf.get(i).copied());
            if mode == ProcessingMode::DualMono {
                let kl = self.sc_hpf.run(ext_sc.unwrap_or(l[i])).abs();
                let kr = ext_sc.unwrap_or(r[i]).abs();
                self.env_l = if kl > self.env_l { atk * self.env_l + (1.0 - atk) * kl } else { rel * self.env_l + (1.0 - rel) * kl };
                self.env_r = if kr > self.env_r { atk * self.env_r + (1.0 - atk) * kr } else { rel * self.env_r + (1.0 - rel) * kr };
                let gr_l = self.soft_knee_gr_db(if self.env_l > 1e-6 { 20.0 * self.env_l.log10() } else { -120.0 });
                let gr_r = self.soft_knee_gr_db(if self.env_r > 1e-6 { 20.0 * self.env_r.log10() } else { -120.0 });
                worst_gr = worst_gr.min(gr_l.min(gr_r));
                let gl = 10.0_f32.powf(gr_l * 0.05) * self.makeup_lin;
                let gr = 10.0_f32.powf(gr_r * 0.05) * self.makeup_lin;
                l[i] = l[i] * (1.0 - self.mix) + (l[i] * gl) * self.mix;
                r[i] = r[i] * (1.0 - self.mix) + (r[i] * gr) * self.mix;
            } else {
                let raw_key = ext_sc.unwrap_or_else(|| l[i].abs().max(r[i].abs()));
                let key = self.sc_hpf.run(raw_key).abs();
                self.env_l = if key > self.env_l {
                    atk * self.env_l + (1.0 - atk) * key
                } else {
                    rel * self.env_l + (1.0 - rel) * key
                };
                let env_db = if self.env_l > 1e-6 { 20.0 * self.env_l.log10() } else { -120.0 };
                let gr_db = self.soft_knee_gr_db(env_db);
                worst_gr = worst_gr.min(gr_db);
                let g = 10.0_f32.powf(gr_db * 0.05) * self.makeup_lin;
                l[i] = l[i] * (1.0 - self.mix) + (l[i] * g) * self.mix;
                r[i] = r[i] * (1.0 - self.mix) + (r[i] * g) * self.mix;
            }
        }
        worst_gr
    }
}

pub struct MultiBandProcessor {
    lp1_l: DirectForm2Transposed<f32>,
    lp1_r: DirectForm2Transposed<f32>,
    lp2_l: DirectForm2Transposed<f32>,
    lp2_r: DirectForm2Transposed<f32>,
    lp3_l: DirectForm2Transposed<f32>,
    lp3_r: DirectForm2Transposed<f32>,
    envs: [f32; 4],
    thresh: [f32; 4],
    ratio: [f32; 4],
    gain_lin: [f32; 4],
    solo: [bool; 4],
}

impl MultiBandProcessor {
    fn new(sr: f32, cfg: &PluginSlotConfig) -> Self {
        let c1 = make_biquad("lp", sr, 140.0, 0.0, 0.7071);
        let c2 = make_biquad("lp", sr, 1100.0, 0.0, 0.7071);
        let c3 = make_biquad("lp", sr, 5200.0, 0.0, 0.7071);
        let mut s = Self {
            lp1_l: new_filter(c1),
            lp1_r: new_filter(c1),
            lp2_l: new_filter(c2),
            lp2_r: new_filter(c2),
            lp3_l: new_filter(c3),
            lp3_r: new_filter(c3),
            envs: [0.0; 4],
            thresh: [-18.0, -16.0, -19.0, -21.0],
            ratio: [2.8, 2.2, 2.6, 3.0],
            gain_lin: [1.0; 4],
            solo: [false; 4],
        };
        s.update(sr, cfg);
        s
    }

    fn update(&mut self, sr: f32, cfg: &PluginSlotConfig) {
        let x1 = cfg.param_f32("xover1Hz", 140.0).clamp(60.0, 350.0);
        let x2 = cfg.param_f32("xover2Hz", 1100.0).clamp(400.0, 2600.0);
        let x3 = cfg.param_f32("xover3Hz", 5200.0).clamp(2600.0, 12000.0);
        let c1 = make_biquad("lp", sr, x1, 0.0, 0.7071);
        let c2 = make_biquad("lp", sr, x2, 0.0, 0.7071);
        let c3 = make_biquad("lp", sr, x3, 0.0, 0.7071);
        self.lp1_l.update_coefficients(c1);
        self.lp1_r.update_coefficients(c1);
        self.lp2_l.update_coefficients(c2);
        self.lp2_r.update_coefficients(c2);
        self.lp3_l.update_coefficients(c3);
        self.lp3_r.update_coefficients(c3);

        for idx in 0..4 {
            let n = idx + 1;
            self.thresh[idx] = cfg.param_f32(&format!("b{n}Thresh"), -18.0).clamp(-48.0, 0.0);
            self.ratio[idx] = cfg.param_f32(&format!("b{n}Ratio"), 2.5).clamp(1.0, 16.0);
            self.gain_lin[idx] = 10.0_f32.powf(cfg.param_f32(&format!("b{n}Gain"), 0.0).clamp(-12.0, 12.0) * 0.05);
            self.solo[idx] = cfg.param_bool(&format!("b{n}Solo"), false);
        }
    }

    #[inline(always)]
    fn process(&mut self, sr: f32, l: &mut [f32], r: &mut [f32]) -> f32 {
        let atk = (-1.0 / (0.008 * sr.max(1.0))).exp();
        let rel = (-1.0 / (0.11 * sr.max(1.0))).exp();
        let any_solo = self.solo.iter().any(|&s| s);
        let mut worst_gr = 0.0_f32;

        for i in 0..l.len().min(r.len()) {
            let xl = l[i];
            let xr = r[i];

            let b1_l = self.lp1_l.run(xl);
            let b1_r = self.lp1_r.run(xr);
            let up1_l = self.lp2_l.run(xl);
            let up1_r = self.lp2_r.run(xr);
            let b2_l = up1_l - b1_l;
            let b2_r = up1_r - b1_r;
            let up2_l = self.lp3_l.run(xl);
            let up2_r = self.lp3_r.run(xr);
            let b3_l = up2_l - up1_l;
            let b3_r = up2_r - up1_r;
            let b4_l = xl - up2_l;
            let b4_r = xr - up2_r;

            let bands_l = [b1_l, b2_l, b3_l, b4_l];
            let bands_r = [b1_r, b2_r, b3_r, b4_r];

            let mut out_l = 0.0_f32;
            let mut out_r = 0.0_f32;
            for b in 0..4 {
                let peak = bands_l[b].abs().max(bands_r[b].abs());
                self.envs[b] = if peak > self.envs[b] {
                    atk * self.envs[b] + (1.0 - atk) * peak
                } else {
                    rel * self.envs[b] + (1.0 - rel) * peak
                };
                let env_db = if self.envs[b] > 1e-6 { 20.0 * self.envs[b].log10() } else { -120.0 };
                let over = (env_db - self.thresh[b]).max(0.0);
                let gr_db = -over * (1.0 - 1.0 / self.ratio[b]);
                worst_gr = worst_gr.min(gr_db);
                let g = 10.0_f32.powf(gr_db * 0.05) * self.gain_lin[b];
                if !any_solo || self.solo[b] {
                    out_l += bands_l[b] * g;
                    out_r += bands_r[b] * g;
                }
            }
            l[i] = out_l;
            r[i] = out_r;
        }
        worst_gr
    }
}

pub struct WarmthProcessor {
    drive: f32,
    bias: f32,
    mix: f32,
    auto_gain: bool,
    circuit_mult: f32,
}

impl WarmthProcessor {
    fn new(cfg: &PluginSlotConfig) -> Self {
        let mut s = Self {
            drive: 0.28,
            bias: 0.12,
            mix: 0.42,
            auto_gain: true,
            circuit_mult: 1.0,
        };
        s.update(cfg);
        s
    }

    fn update(&mut self, cfg: &PluginSlotConfig) {
        self.drive = (cfg.param_f32("drivePct", 28.0) / 100.0).clamp(0.0, 1.0);
        self.bias = cfg.param_f32("bias", 0.12).clamp(-0.5, 0.5);
        self.mix = (cfg.param_f32("mixPct", 42.0) / 100.0).clamp(0.0, 1.0);
        self.auto_gain = cfg.param_bool("autoGain", true);
        self.circuit_mult = match cfg.param_str("circuit", "Tape") {
            "Triode Tube" => 1.35,
            "Transformer" => 0.85,
            _ => 1.0,
        };
    }

    #[inline(always)]
    fn process(&self, l: &mut [f32], r: &mut [f32], mode: ProcessingMode) {
        if self.drive <= 0.001 || self.mix <= 0.001 {
            return;
        }
        let k = 1.0 + self.drive * 6.5 * self.circuit_mult;
        let auto = if self.auto_gain { 1.0 / k.tanh().max(0.25) } else { 1.0 };
        let offset = (self.bias * k).tanh() * auto;

        for i in 0..l.len().min(r.len()) {
            if mode == ProcessingMode::MidSide {
                let m = (l[i] + r[i]) * 0.5;
                let s = (l[i] - r[i]) * 0.5;
                let wm = ((m + self.bias) * k).tanh() * auto - offset;
                let m_out = m * (1.0 - self.mix) + wm * self.mix;
                l[i] = m_out + s;
                r[i] = m_out - s;
            } else {
                let wl = ((l[i] + self.bias) * k).tanh() * auto - offset;
                let wr = ((r[i] + self.bias) * k).tanh() * auto - offset;
                l[i] = l[i] * (1.0 - self.mix) + wl * self.mix;
                r[i] = r[i] * (1.0 - self.mix) + wr * self.mix;
            }
        }
    }
}

pub struct DeEsserProcessor {
    bp_l: DirectForm2Transposed<f32>,
    bp_r: DirectForm2Transposed<f32>,
    env: f32,
    threshold_db: f32,
    range_db: f32,
    split_band: bool,
    listen: bool,
}

impl DeEsserProcessor {
    fn new(sr: f32, cfg: &PluginSlotConfig) -> Self {
        let c = Coefficients::<f32>::from_params(Type::BandPass, sr.max(8000.0).hz(), 6850.0_f32.min(sr.max(8000.0) * 0.48).hz(), 2.2)
            .expect("bandpass");
        let mut s = Self {
            bp_l: new_filter(c),
            bp_r: new_filter(c),
            env: 0.0,
            threshold_db: -24.0,
            range_db: -7.5,
            split_band: true,
            listen: false,
        };
        s.update(sr, cfg);
        s
    }

    fn update(&mut self, sr: f32, cfg: &PluginSlotConfig) {
        let freq = cfg.param_f32("freqHz", 6850.0).clamp(2000.0, 14000.0).min(sr.max(8000.0) * 0.48);
        if let Ok(c) = Coefficients::<f32>::from_params(Type::BandPass, sr.max(8000.0).hz(), freq.hz(), 2.2) {
            self.bp_l.update_coefficients(c);
            self.bp_r.update_coefficients(c);
        }
        self.threshold_db = cfg.param_f32("thresholdDb", -24.0).clamp(-48.0, 0.0);
        self.range_db = cfg.param_f32("rangeDb", -7.5).clamp(-24.0, 0.0);
        self.split_band = cfg.param_str("topology", "Split-Band") != "Wideband";
        self.listen = cfg.param_bool("listen", false);
    }

    #[inline(always)]
    fn process(&mut self, sr: f32, l: &mut [f32], r: &mut [f32]) -> f32 {
        let atk = (-1.0 / (0.0015 * sr.max(1.0))).exp();
        let rel = (-1.0 / (0.045 * sr.max(1.0))).exp();
        let mut worst_gr = 0.0_f32;
        for i in 0..l.len().min(r.len()) {
            let sl = self.bp_l.run(l[i]);
            let s_r = self.bp_r.run(r[i]);
            let det = sl.abs().max(s_r.abs());
            self.env = if det > self.env {
                atk * self.env + (1.0 - atk) * det
            } else {
                rel * self.env + (1.0 - rel) * det
            };
            let env_db = if self.env > 1e-6 { 20.0 * self.env.log10() } else { -120.0 };
            let over = (env_db - self.threshold_db).max(0.0);
            let gr_db = (-over * 0.8).max(self.range_db);
            worst_gr = worst_gr.min(gr_db);
            let g = 10.0_f32.powf(gr_db * 0.05);
            if self.listen {
                l[i] = sl;
                r[i] = s_r;
            } else if self.split_band {
                l[i] = (l[i] - sl) + sl * g;
                r[i] = (r[i] - s_r) + s_r * g;
            } else {
                l[i] *= g;
                r[i] *= g;
            }
        }
        worst_gr
    }
}

pub struct HorizonReverbProcessor {
    pre_delay_l: Vec<f32>,
    pre_delay_r: Vec<f32>,
    pre_idx: usize,
    early: f32,
    pre_delay_samples: usize,
    comb_l: [Vec<f32>; 4],
    comb_r: [Vec<f32>; 4],
    comb_idx: [usize; 4],
    lp_l: [f32; 4],
    lp_r: [f32; 4],
    ap_l: [Vec<f32>; 2],
    ap_r: [Vec<f32>; 2],
    ap_idx: [usize; 2],
    feedback: [f32;4],
    damp: f32,
    width: f32,
    mix: f32,
}

impl HorizonReverbProcessor {
    fn new(sr: f32, cfg: &PluginSlotConfig) -> Self {
        let scale = sr.max(8000.0) / 48000.0;
        let comb_lens = [1557, 1617, 1491, 1422].map(|v| ((v as f32 * scale) as usize).max(32));
        let ap_lens = [556, 441].map(|v| ((v as f32 * scale) as usize).max(16));
        let max_pre = ((sr * 0.2) as usize).max(64);
        let mut s = Self {
            pre_delay_l: vec![0.0; max_pre],
            pre_delay_r: vec![0.0; max_pre],
            pre_idx: 0,
            early: 0.0,
            pre_delay_samples: 1152,
            comb_l: [
                vec![0.0; comb_lens[0]],
                vec![0.0; comb_lens[1]],
                vec![0.0; comb_lens[2]],
                vec![0.0; comb_lens[3]],
            ],
            comb_r: [
                vec![0.0; comb_lens[0] + 23],
                vec![0.0; comb_lens[1] + 23],
                vec![0.0; comb_lens[2] + 23],
                vec![0.0; comb_lens[3] + 23],
            ],
            comb_idx: [0; 4],
            lp_l: [0.0; 4],
            lp_r: [0.0; 4],
            ap_l: [vec![0.0; ap_lens[0]], vec![0.0; ap_lens[1]]],
            ap_r: [vec![0.0; ap_lens[0] + 19], vec![0.0; ap_lens[1] + 19]],
            ap_idx: [0; 2],
            feedback: [0.82;4],
            damp: 0.35,
            width: 1.18,
            mix: 0.4,
        };
        s.update(sr, cfg);
        s
    }

    fn update(&mut self, sr: f32, cfg: &PluginSlotConfig) {
        let alg_scale = match cfg.param_str("algorithm", "Plate") {
            "Room" => 0.72,
            "Hall" => 1.15,
            _ => 1.0,
        };
        self.early=cfg.param_f32("earlyPct",0.0).clamp(0.0,100.0)/100.0;
        let pre_ms = cfg.param_f32("preDelayMs", 24.0).clamp(0.0, 150.0);
        self.pre_delay_samples = ((pre_ms * 0.001 * sr) as usize).min(self.pre_delay_l.len().saturating_sub(1));
        let decay_sec = (cfg.param_f32("decaySec", 2.15) * alg_scale).clamp(0.2, 12.0);
        for c in 0..4 { self.feedback[c] = 0.001_f32.powf(self.comb_l[c].len() as f32 / (sr * decay_sec)); }
        let damp_hz = cfg.param_f32("dampingHz", 6400.0).clamp(800.0, 18000.0);
        self.damp = (1.0 - (damp_hz / (sr * 0.5)).clamp(0.05, 0.95)).clamp(0.05, 0.88);
        self.width = (cfg.param_f32("widthPct", 118.0) / 100.0).clamp(0.0, 1.8);
        self.mix = (cfg.param_f32("mixPct", 100.0) / 100.0).clamp(0.0, 1.0);
    }

    fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        let pre_cap = self.pre_delay_l.len();
        for i in 0..l.len().min(r.len()) {
            let in_l = l[i];
            let in_r = r[i];
            self.pre_delay_l[self.pre_idx] = in_l;
            self.pre_delay_r[self.pre_idx] = in_r;
            let read_pre = (self.pre_idx + pre_cap - self.pre_delay_samples) % pre_cap;
            let pd_l = self.pre_delay_l[read_pre];
            let pd_r = self.pre_delay_r[read_pre];
            self.pre_idx = (self.pre_idx + 1) % pre_cap;

            let input_l = pd_l*0.21 + pd_r*0.07;
            let input_r = pd_r*0.21 + pd_l*0.07;
            let mut acc_l = 0.0_f32;
            let mut acc_r = 0.0_f32;

            for c in 0..4 {
                let idx_l = self.comb_idx[c] % self.comb_l[c].len();
                let out_l = self.comb_l[c][idx_l];
                self.lp_l[c] = out_l * (1.0 - self.damp) + self.lp_l[c] * self.damp;
                self.comb_l[c][idx_l] = input_l + self.lp_l[c] * self.feedback[c];
                acc_l += out_l;

                let idx_r = self.comb_idx[c] % self.comb_r[c].len();
                let out_r = self.comb_r[c][idx_r];
                self.lp_r[c] = out_r * (1.0 - self.damp) + self.lp_r[c] * self.damp;
                self.comb_r[c][idx_r] = input_r + self.lp_r[c] * self.feedback[c];
                acc_r += out_r;

                self.comb_idx[c] = self.comb_idx[c].wrapping_add(1);
            }

            for a in 0..2 {
                let idx_l = self.ap_idx[a] % self.ap_l[a].len();
                let buf_l = self.ap_l[a][idx_l];
                let new_l = -acc_l + buf_l;
                self.ap_l[a][idx_l] = acc_l + buf_l * 0.5;
                acc_l = new_l;

                let idx_r = self.ap_idx[a] % self.ap_r[a].len();
                let buf_r = self.ap_r[a][idx_r];
                let new_r = -acc_r + buf_r;
                self.ap_r[a][idx_r] = acc_r + buf_r * 0.5;
                acc_r = new_r;

                self.ap_idx[a] = self.ap_idx[a].wrapping_add(1);
            }

            let mid = (acc_l + acc_r) * 0.5;
            let side = (acc_l - acc_r) * 0.5 * self.width;
            let mut wet_l = (mid + side) * 0.45;
            let mut wet_r = (mid - side) * 0.45;
            if self.early>0.0 {
                let tap=|fraction:usize| (read_pre+pre_cap-pre_cap/fraction)%pre_cap;
                wet_l+=self.early*(pd_l+0.55*self.pre_delay_r[tap(13)]+0.3*self.pre_delay_l[tap(6)]-wet_l);
                wet_r+=self.early*(pd_r+0.55*self.pre_delay_l[tap(11)]+0.3*self.pre_delay_r[tap(5)]-wet_r);
            }
            l[i] = in_l * (1.0 - self.mix) + wet_l * self.mix;
            r[i] = in_r * (1.0 - self.mix) + wet_r * self.mix;
        }
    }
}

pub struct EchoCraftDelayProcessor {
    buf_l: Vec<f32>,
    buf_r: Vec<f32>,
    write_idx: usize,
    delay_samples: usize,
    feedback: f32,
    mix: f32,
    ping_pong: bool,
    tape_sat: bool,
    hc_l: f32,
    hc_r: f32,
    hc_coeff: f32,
    sync_mult: f32,
    free_ms: Option<f32>,
    bass: [f32;2],
    bass_coeff: f32,
}

impl EchoCraftDelayProcessor {
    fn new(sr: f32, cfg: &PluginSlotConfig, bpm: f64) -> Self {
        let cap = (sr.max(8000.0) * 2.5) as usize;
        let mut s = Self {
            buf_l: vec![0.0; cap.max(4096)],
            buf_r: vec![0.0; cap.max(4096)],
            write_idx: 0,
            delay_samples: (sr * 0.35) as usize,
            feedback: 0.36,
            mix: 0.32,
            ping_pong: true,
            tape_sat: false,
            hc_l: 0.0,
            hc_r: 0.0,
            hc_coeff: 0.3,
            sync_mult: 0.75, free_ms:None, bass:[0.0;2], bass_coeff:0.02,
        };
        s.update(sr, cfg, bpm);
        s
    }

    fn update(&mut self, sr: f32, cfg: &PluginSlotConfig, bpm: f64) {
        self.free_ms=if cfg.param_str("syncDiv","1/8D")=="Free" {Some(cfg.param_f32("timeMs",320.0).clamp(10.0,2000.0))} else {None};
        self.bass_coeff=1.0-(-std::f32::consts::TAU*cfg.param_f32("lowCutHz",240.0).clamp(20.0,1200.0)/sr).exp();
        self.sync_mult = match cfg.param_str("syncDiv", "1/8D") {
            "1/4" => 1.0,
            "1/8" => 0.5,
            "1/8T" => 1.0 / 3.0,
            "1/16" => 0.25,
            _ => 0.75, // 1/8D
        };
        let beat_sec = 60.0 / bpm.clamp(30.0, 300.0);
        let delay_sec = self.free_ms.map_or(beat_sec*self.sync_mult as f64, |ms| ms as f64*0.001);
        self.delay_samples = ((delay_sec * sr as f64) as usize).clamp(1, self.buf_l.len().saturating_sub(1));
        self.feedback = (cfg.param_f32("feedbackPct", 36.0) / 100.0).clamp(0.0, 0.92);
        self.mix = (cfg.param_f32("mixPct", 32.0) / 100.0).clamp(0.0, 1.0);
        let style = cfg.param_str("style", "Ping-Pong");
        self.ping_pong = style == "Ping-Pong";
        self.tape_sat = style == "Tape";
        let hc_hz = cfg.param_f32("highCutHz", 4800.0).clamp(600.0, 20000.0);
        self.hc_coeff = (hc_hz / (sr * 0.5)).clamp(0.04, 0.96);
    }

    fn sync_bpm(&mut self, sr: f32, bpm: f64) {
        let beat_sec = 60.0 / bpm.clamp(30.0, 300.0);
        let delay_sec = self.free_ms.map_or(beat_sec*self.sync_mult as f64, |ms| ms as f64*0.001);
        self.delay_samples = ((delay_sec * sr as f64) as usize).clamp(1, self.buf_l.len().saturating_sub(1));
    }

    fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        let cap = self.buf_l.len();
        for i in 0..l.len().min(r.len()) {
            let read_idx = (self.write_idx + cap - self.delay_samples) % cap;
            let dl = self.buf_l[read_idx];
            let dr = self.buf_r[read_idx];

            self.hc_l += self.hc_coeff * (dl - self.hc_l);
            self.hc_r += self.hc_coeff * (dr - self.hc_r);

            self.bass[0]+=self.bass_coeff*(self.hc_l-self.bass[0]);
            self.bass[1]+=self.bass_coeff*(self.hc_r-self.bass[1]);
            let (wet_l,wet_r)=(self.hc_l-self.bass[0],self.hc_r-self.bass[1]);

            let (fb_l, fb_r) = if self.ping_pong {
                (wet_r * self.feedback, wet_l * self.feedback)
            } else {
                (wet_l * self.feedback, wet_r * self.feedback)
            };

            let mut next_l = l[i] + fb_l;
            let mut next_r = r[i] + fb_r;
            if self.tape_sat {
                next_l = (next_l * 1.3).tanh() * 0.85;
                next_r = (next_r * 1.3).tanh() * 0.85;
            }
            self.buf_l[self.write_idx] = next_l;
            self.buf_r[self.write_idx] = next_r;
            self.write_idx = (self.write_idx + 1) % cap;

            l[i] = l[i] * (1.0 - self.mix) + wet_l * self.mix;
            r[i] = r[i] * (1.0 - self.mix) + wet_r * self.mix;
        }
    }
}

pub struct StereoFieldProcessor {
    low_width: f32,
    mid_width: f32,
    high_width: f32,
    hp_side: DirectForm2Transposed<f32>,
    lp_side: DirectForm2Transposed<f32>,
    hs_side: DirectForm2Transposed<f32>,
}

impl StereoFieldProcessor {
    fn new(sr: f32, cfg: &PluginSlotConfig) -> Self {
        let hp_c = make_biquad("hp", sr, 125.0, 0.0, 0.7071);
        let lp_c = make_biquad("lp", sr, 2400.0, 0.0, 0.7071);
        let hs_c = make_biquad("hs", sr, 2400.0, 0.0, 0.7071);
        let mut s = Self {
            low_width: 0.0,
            mid_width: 1.06,
            high_width: 1.24,
            hp_side: new_filter(hp_c),
            lp_side: new_filter(lp_c),
            hs_side: new_filter(hs_c),
        };
        s.update(sr, cfg);
        s
    }

    fn update(&mut self, sr: f32, cfg: &PluginSlotConfig) {
        self.low_width = (cfg.param_f32("lowWidthPct", 0.0) / 100.0).clamp(0.0, 2.0);
        self.mid_width = (cfg.param_f32("midWidthPct", 106.0) / 100.0).clamp(0.0, 2.0);
        self.high_width = (cfg.param_f32("highWidthPct", 124.0) / 100.0).clamp(0.0, 2.0);
        let bass_mono = cfg.param_f32("bassMonoHz", 125.0).clamp(20.0, 400.0);
        self.hp_side.update_coefficients(make_biquad("hp", sr, bass_mono, 0.0, 0.7071));
    }

    #[inline(always)]
    fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        for i in 0..l.len().min(r.len()) {
            let mid = (l[i] + r[i]) * 0.5;
            let raw_side = (l[i] - r[i]) * 0.5;
            let hp = self.hp_side.run(raw_side);
            let sub_side = raw_side - hp;
            let mid_band = self.lp_side.run(hp);
            let high_band = hp - mid_band;
            let _ = &mut self.hs_side;
            let shaped_side = sub_side * self.low_width + mid_band * self.mid_width + high_band * self.high_width;
            l[i] = mid + shaped_side;
            r[i] = mid - shaped_side;
        }
    }
}

pub struct ClampLimiterProcessor {
    ceiling_lin: f32,
    drive_lin: f32,
    release_coeff: f32,
    gain: f32,
    bypass_lookahead: bool,
}

impl ClampLimiterProcessor {
    fn new(sr: f32, cfg: &PluginSlotConfig) -> Self {
        let mut s = Self {
            ceiling_lin: 10.0_f32.powf(-1.0 / 20.0),
            drive_lin: 1.0,
            release_coeff: (-1.0 / (0.065 * sr.max(1.0))).exp(),
            gain: 1.0,
            bypass_lookahead: false,
        };
        s.update(sr, cfg);
        s
    }

    fn update(&mut self, sr: f32, cfg: &PluginSlotConfig) {
        let ceiling_db = cfg.param_f32("ceilingDbtp", -1.0).clamp(-6.0, -0.1);
        let drive_db = cfg.param_f32("driveDb", 4.2).clamp(0.0, 18.0);
        let rel_ms = cfg.param_f32("releaseMs", 65.0).clamp(10.0, 400.0);
        self.ceiling_lin = 10.0_f32.powf(ceiling_db * 0.05);
        self.drive_lin = 10.0_f32.powf(drive_db * 0.05);
        self.release_coeff = (-1.0 / ((rel_ms * 0.001) * sr.max(1.0))).exp();
    }

    #[inline(always)]
    fn process(&mut self, l: &mut [f32], r: &mut [f32]) -> f32 {
        let mut worst_gr = 0.0_f32;
        for i in 0..l.len().min(r.len()) {
            let dl = l[i] * self.drive_lin;
            let dr = r[i] * self.drive_lin;
            let peak = dl.abs().max(dr.abs());
            let target = if peak > self.ceiling_lin {
                self.ceiling_lin / peak.max(1e-9)
            } else {
                1.0
            };
            if target < self.gain {
                self.gain = target;
            } else {
                self.gain = self.release_coeff * self.gain + (1.0 - self.release_coeff) * target;
            }
            l[i] = (dl * self.gain).clamp(-self.ceiling_lin, self.ceiling_lin);
            r[i] = (dr * self.gain).clamp(-self.ceiling_lin, self.ceiling_lin);
            if self.gain < 0.999 {
                worst_gr = worst_gr.min(20.0 * self.gain.log10());
            }
        }
        let _ = self.bypass_lookahead;
        worst_gr
    }
}

pub struct Chorus {
    left: Vec<f32>, right: Vec<f32>, pos: usize, phase: f32, rate: f32, depth: f32, mix: f32
}
impl Chorus {
    fn new(sr:f32, cfg:&PluginSlotConfig)->Self {
        let cap=(sr*0.04).ceil() as usize+2;
        let mut p=Self {left:vec![0.0;cap],right:vec![0.0;cap],pos:0,phase:0.0,rate:0.6,depth:3.0,mix:0.38};
        p.update(cfg); p
    }
    fn update(&mut self,cfg:&PluginSlotConfig) {
        self.rate=cfg.param_f32("rateHz",0.6).clamp(0.1,5.0);
        self.depth=cfg.param_f32("depthMs",3.0).clamp(0.0,9.0);
        self.mix=cfg.param_f32("mixPct",38.0).clamp(0.0,100.0)*0.01;
    }
    fn process(&mut self,sr:f32,l:&mut [f32],r:&mut [f32]) {
        for (a,b) in l.iter_mut().zip(r.iter_mut()) {
            self.left[self.pos]=*a; self.right[self.pos]=*b;
            let angle=self.phase*std::f32::consts::TAU;
            let pos=self.pos as f32;
            let wet_l=VocalTuneProcessor::read_frac(&self.left,pos-sr*0.001*(16.0+self.depth*angle.sin()));
            let wet_r=VocalTuneProcessor::read_frac(&self.right,pos-sr*0.001*(16.0+self.depth*angle.cos()));
            *a+=self.mix*(wet_l-*a); *b+=self.mix*(wet_r-*b);
            self.pos=(self.pos+1)%self.left.len();
            self.phase=(self.phase+self.rate/sr).fract();
        }
    }
}

pub struct VocalTuneProcessor {
    ring_l: Vec<f32>,
    ring_r: Vec<f32>,
    write_idx: usize,
    grain_phase: f32,
    analysis: [f32; 512],
    analysis_pos: usize,
    analysis_count: usize,
    decim: usize,
    decim_count: usize,
    decim_sum: f32,
    target: f32,
    fixed_ratio: Option<f32>,
    amount: f32,
    detected_hz: f32,
    smoothed_ratio: f32,

    scale_mask: [bool; 12],
    retune_speed_ms: f32,
    humanize: f32,
    mix: f32,
}

impl VocalTuneProcessor {
    fn new(sr: f32, cfg: &PluginSlotConfig) -> Self {
        let cap = (sr.max(8000.0) * 0.12) as usize;
        let mut s = Self {
            ring_l: vec![0.0; cap.max(2048)],
            ring_r: vec![0.0; cap.max(2048)],
            write_idx: 0,
            grain_phase: 0.0,
            analysis: [0.0;512], analysis_pos:0, analysis_count:0,
            decim: (sr/8000.0).round().max(1.0) as usize, decim_count:0, decim_sum:0.0,
            target:1.0, fixed_ratio:None, amount:1.0,
            detected_hz: 220.0,
            smoothed_ratio: 1.0,

            scale_mask: [true; 12],
            retune_speed_ms: 14.0,
            humanize: 0.32,
            mix: 1.0,
        };
        s.update(cfg);
        s
    }

    fn update(&mut self, cfg: &PluginSlotConfig) {
        self.fixed_ratio = if matches!(cfg.kind, StockPluginKind::PitchShift | StockPluginKind::VoiceTransform) {
            let semitones = cfg.param_f32("semitones",0.0).clamp(-12.0,12.0)
                + cfg.param_f32("cents",0.0).clamp(-100.0,100.0)/100.0;
            Some(2.0_f32.powf(semitones/12.0))
        } else { None };
        self.amount = cfg.param_f32("amountPct",100.0).clamp(0.0,100.0)/100.0;
        let root_idx = match cfg.param_str("root", "F") {
            "C" => 0, "C#" => 1, "D" => 2, "D#" => 3, "E" => 4, "F" => 5,
            "F#" => 6, "G" => 7, "G#" => 8, "A" => 9, "A#" => 10, "B" => 11,
            _ => 5,
        };
        let intervals: &[usize] = match cfg.param_str("scale", "Minor") {
            "Chromatic" => &[0,1,2,3,4,5,6,7,8,9,10,11],
            "Major" => &[0, 2, 4, 5, 7, 9, 11],
            "Dorian" => &[0, 2, 3, 5, 7, 9, 10],
            "Phrygian" => &[0, 1, 3, 5, 7, 8, 10],
            "Harmonic Minor" => &[0, 2, 3, 5, 7, 8, 11],
            _ => &[0, 2, 3, 5, 7, 8, 10], // Minor
        };
        self.scale_mask = [false; 12];
        for &iv in intervals {
            self.scale_mask[(root_idx + iv) % 12] = true;
        }
        self.retune_speed_ms = cfg.param_f32("retuneSpeedMs", 14.0).clamp(0.0, 200.0);
        self.humanize = (cfg.param_f32("humanizePct", 32.0) / 100.0).clamp(0.0, 1.0);
        self.mix = (cfg.param_f32("mixPct", 100.0) / 100.0).clamp(0.0, 1.0);
    }

    // Normalized difference over a decimated, fixed-size window. Taking the
    // first credible trough avoids locking onto an integer multiple of the period.
    fn estimate(&self, sr: f32) -> Option<f32> {
        let rate = sr/self.decim as f32;
        let min = (rate/1200.0).floor().max(2.0) as usize;
        let max = ((rate/60.0).ceil() as usize).min(200);
        let mut scores = [1.0_f32; 201];
        let mut sum = 0.0;
        for lag in 1..=max {
            let mut diff = 0.0;
            for n in 0..192 {
                let pos = (self.analysis_pos+512-1-n)&511;
                let delta = self.analysis[pos]-self.analysis[(pos+512-lag)&511];
                diff += delta*delta;
            }
            sum += diff;
            scores[lag] = if sum>1e-8 {diff*lag as f32/sum} else {1.0};
            if lag>min && scores[lag-1]<0.12 && scores[lag]>=scores[lag-1] {
                let (a,b,c)=(scores[lag-2],scores[lag-1],scores[lag]);
                let shift=0.5*(a-c)/(a+c-2.0*b).max(1e-8);
                return Some(rate/((lag-1) as f32+shift.clamp(-0.5,0.5)));
            }
        }
        None
    }

    fn nearest_scale_ratio(&self, hz: f32) -> f32 {
        if hz < 60.0 || hz > 1200.0 {
            return 1.0;
        }
        let midi_float = 69.0 + 12.0 * (hz / 440.0).log2();
        let base_note = midi_float.round() as i32;
        let mut best_note = base_note;
        let mut best_dist = 999.0_f32;
        for offset in -6..=6 {
            let cand = base_note + offset;
            let pc = ((cand % 12) + 12) as usize % 12;
            if self.scale_mask[pc] {
                let d = (cand as f32 - midi_float).abs();
                if d < best_dist {
                    best_dist = d;
                    best_note = cand;
                }
            }
        }
        let corrected_midi = midi_float + (best_note as f32 - midi_float) * self.amount * (1.0 - self.humanize * 0.45);
        2.0_f32.powf((corrected_midi - midi_float) / 12.0).clamp(0.75, 1.33)
    }

    fn read_frac(buf: &[f32], pos: f32) -> f32 {
        let len = buf.len() as f32;
        let wrapped = ((pos % len) + len) % len;
        let idx0 = wrapped.floor() as usize;
        let idx1 = (idx0 + 1) % buf.len();
        let frac = wrapped - idx0 as f32;
        buf[idx0] * (1.0 - frac) + buf[idx1] * frac
    }

    fn process(&mut self, sr: f32, l: &mut [f32], r: &mut [f32]) {
        if self.mix == 0.0 || self.fixed_ratio == Some(1.0) {
            return;
        }
        let cap = self.ring_l.len();

        let smooth_coeff = (-1.0 / ((self.retune_speed_ms.max(4.0) * 0.001) * sr)).exp();

        for i in 0..l.len().min(r.len()) {
            let mono = (l[i] + r[i]) * 0.5;
            self.ring_l[self.write_idx] = l[i];
            self.ring_r[self.write_idx] = r[i];

            if self.fixed_ratio.is_none() {
                self.decim_sum += mono;
                self.decim_count += 1;
                if self.decim_count == self.decim {
                    self.analysis[self.analysis_pos]=self.decim_sum/self.decim as f32;
                    self.analysis_pos=(self.analysis_pos+1)&511;
                    self.analysis_count=self.analysis_count.saturating_add(1);
                    self.decim_sum=0.0;
                    self.decim_count=0;
                    if self.analysis_count >= 512 && self.analysis_pos%96==0 {
                        if let Some(hz)=self.estimate(sr) {
                            self.detected_hz=hz;
                            self.target=self.nearest_scale_ratio(hz);
                        } else { self.target=1.0; }
                    }
                }
            }
            let target_ratio = self.fixed_ratio.unwrap_or(self.target);
            self.smoothed_ratio = smooth_coeff * self.smoothed_ratio + (1.0 - smooth_coeff) * target_ratio;

            let win = if self.fixed_ratio.is_some() {(sr*0.04).min((cap/2) as f32)}
                else {(4.0*sr/self.detected_hz.max(60.0)).clamp(128.0,(cap/2) as f32)};
            let speed = 1.0 - self.smoothed_ratio;
            self.grain_phase = (self.grain_phase + speed / win).rem_euclid(1.0);
            let p1 = self.grain_phase;
            let p2 = (p1 + 0.5).rem_euclid(1.0);

            let d1 = p1 * win + 32.0;
            let d2 = p2 * win + 32.0;
            let w1 = 0.5 * (1.0 - (p1 * std::f32::consts::TAU).cos());
            let w2 = 1.0 - w1;

            let wf = self.write_idx as f32;
            let wet_l = Self::read_frac(&self.ring_l, wf - d1) * w1 + Self::read_frac(&self.ring_l, wf - d2) * w2;
            let wet_r = Self::read_frac(&self.ring_r, wf - d1) * w1 + Self::read_frac(&self.ring_r, wf - d2) * w2;

            l[i] = l[i] * (1.0 - self.mix) + wet_l * self.mix;
            r[i] = r[i] * (1.0 - self.mix) + wet_r * self.mix;
            self.write_idx = (self.write_idx + 1) % cap;
        }
    }
}

pub struct ExternalSlotProcessor {
    instance: Option<Arc<HostedExternalPlugin>>,
    uid: String,
    path: String,
    mix: f32,
    output_gain: f32,
    dry_l: Vec<f32>,
    dry_r: Vec<f32>,
    bpm: f64,
    offline: bool,
    offline_error: Option<String>,
}

impl ExternalSlotProcessor {
    fn new(sr: f32, cfg: &PluginSlotConfig, bpm: f64, offline: bool) -> Self {
        let mut proc = Self {
            instance: None,
            uid: String::new(),
            path: String::new(),
            mix: (cfg.param_f32("mixPct", 100.0) / 100.0).clamp(0.0, 1.0),
            output_gain: 10.0_f32.powf(cfg.param_f32("outputDb", 0.0).clamp(-24.0, 24.0) / 20.0),
            dry_l: vec![0.0; 1024],
            dry_r: vec![0.0; 1024],
            bpm: bpm.clamp(30.0, 300.0),
            offline,
            offline_error: None,
        };
        proc.ensure_instance(sr, cfg);
        proc
    }

    fn ensure_instance(&mut self, sr: f32, cfg: &PluginSlotConfig) {
        let Some(spec) = cfg.external.as_ref() else {
            return;
        };
        if self.offline && self.instance.is_some() && self.uid == spec.uid && self.path == spec.path {
            return;
        }
        self.uid = spec.uid.clone();
        self.path = spec.path.clone();
        self.instance = if self.offline {
            self.offline_error = None;
            match HostedExternalPlugin::instantiate(spec.clone(), sr as f64, true) {
                Ok(instance) => Some(Arc::new(instance)),
                Err(error) => {
                    self.offline_error = Some(error);
                    None
                }
            }
        } else {
            get_live_slot_instance(&cfg.id).filter(|instance| instance.spec.same_plugin(spec))
        };
    }

    fn update(&mut self, sr: f32, cfg: &PluginSlotConfig, bpm: f64) {
        self.mix = (cfg.param_f32("mixPct", 100.0) / 100.0).clamp(0.0, 1.0);
        self.output_gain = 10.0_f32.powf(cfg.param_f32("outputDb", 0.0).clamp(-24.0, 24.0) / 20.0);
        self.bpm = bpm.clamp(30.0, 300.0);
        self.ensure_instance(sr, cfg);
    }

    fn process(&mut self, l: &mut [f32], r: &mut [f32], mode: ProcessingMode) {
        let Some(ref inst) = self.instance else {
            return;
        };
        let n = l.len().min(r.len());
        if n == 0 {
            return;
        }
        if self.dry_l.len() < n {
            self.dry_l.resize(n, 0.0);
            self.dry_r.resize(n, 0.0);
        }
        self.dry_l[..n].copy_from_slice(&l[..n]);
        self.dry_r[..n].copy_from_slice(&r[..n]);

        if mode == ProcessingMode::MidSide {
            const INV_SQRT2: f32 = std::f32::consts::FRAC_1_SQRT_2;
            for i in 0..n {
                let m = (l[i] + r[i]) * INV_SQRT2;
                let s = (l[i] - r[i]) * INV_SQRT2;
                l[i] = m;
                r[i] = s;
            }
        }

        if self.offline {
            if !inst.process_audio_blocking(&mut l[..n], &mut r[..n], self.bpm) {
                self.offline_error = Some("The effect stopped responding or rejected an audio block.".into());
                l[..n].copy_from_slice(&self.dry_l[..n]);
                r[..n].copy_from_slice(&self.dry_r[..n]);
                return;
            }
        } else {
            inst.process_audio_rt(&mut l[..n], &mut r[..n], self.bpm);
        }

        if mode == ProcessingMode::MidSide {
            const INV_SQRT2: f32 = std::f32::consts::FRAC_1_SQRT_2;
            for i in 0..n {
                let m = l[i];
                let s = r[i];
                l[i] = (m + s) * INV_SQRT2;
                r[i] = (m - s) * INV_SQRT2;
            }
        }

        let wet = self.mix;
        let dry = 1.0 - wet;
        let out_g = self.output_gain;
        for i in 0..n {
            let mut wl = l[i];
            let mut wr = r[i];
            if !wl.is_finite() {
                wl = 0.0;
            }
            if !wr.is_finite() {
                wr = 0.0;
            }
            l[i] = (self.dry_l[i] * dry + wl * wet * out_g).clamp(-8.0, 8.0);
            r[i] = (self.dry_r[i] * dry + wr * wet * out_g).clamp(-8.0, 8.0);
        }
    }
}

pub enum PluginEngine {
    Meter,
    Click(studio::Click),
    Dynamics(studio::Dynamics),
    Color(studio::Color),
    StereoDelay(studio::Delay),
    Voice(Box<studio::Voice>),
    Gain(f32),
    Eq(EqProcessor),
    GlueComp(GlueCompProcessor),
    MultiBand(MultiBandProcessor),
    Warmth(WarmthProcessor),
    DeEsser(DeEsserProcessor),
    Reverb(HorizonReverbProcessor),
    Delay(EchoCraftDelayProcessor),
    StereoField(StereoFieldProcessor),
    Limiter(ClampLimiterProcessor),
    VocalTune(VocalTuneProcessor),
    Tremolo { phase: f32, rate: f32, depth: f32, offset: f32 },
    Bitcrusher { levels: f32, period: usize, remaining: usize, held: [f32; 2], mix: f32 },
    SampleDelay { line: Vec<[f32; 2]>, head: usize, delays: [usize; 2] },
    Chorus(Chorus),
    External(ExternalSlotProcessor),
}

pub struct PluginSlotRuntime {
    pub id: String,
    pub kind: StockPluginKind,
    pub bypass: bool,
    pub mode: ProcessingMode,
    pub sidechain_track_index: Option<usize>,
    pub engine: PluginEngine,
}

impl PluginSlotRuntime {
    pub fn from_config(sr: f32, cfg: &PluginSlotConfig, bpm: f64, offline: bool) -> Self {
        let engine = match cfg.kind {
            StockPluginKind::Gain => PluginEngine::Gain(10.0_f32.powf(cfg.param_f32("gainDb", 0.0).clamp(-96.0, 24.0) / 20.0)),
            StockPluginKind::BpmCounter => PluginEngine::Meter,
            StockPluginKind::ClickSynth => PluginEngine::Click(studio::Click::new(cfg)),
            StockPluginKind::VoiceTransform => PluginEngine::Voice(Box::new(studio::Voice::new(sr,cfg))),
            StockPluginKind::TwinDelay | StockPluginKind::Pedalboard | StockPluginKind::DoubleTrack =>
                PluginEngine::StereoDelay(studio::Delay::new(sr,cfg)),
            StockPluginKind::NoiseGate | StockPluginKind::VoxLevel => PluginEngine::Dynamics(studio::Dynamics::new(sr,cfg)),
            StockPluginKind::Distortion | StockPluginKind::Overdrive | StockPluginKind::AirExciter =>
                PluginEngine::Color(studio::Color::new(sr,cfg)),
            StockPluginKind::PrismEq | StockPluginKind::SculptEq | StockPluginKind::LinearEq => PluginEngine::Eq(EqProcessor::new(sr, cfg)),
            StockPluginKind::LevelComp | StockPluginKind::GlueComp => PluginEngine::GlueComp(GlueCompProcessor::new(sr, cfg)),
            StockPluginKind::MultibandComp => PluginEngine::MultiBand(MultiBandProcessor::new(sr, cfg)),
            StockPluginKind::Warmth => PluginEngine::Warmth(WarmthProcessor::new(cfg)),
            StockPluginKind::DeEsser => PluginEngine::DeEsser(DeEsserProcessor::new(sr, cfg)),
            StockPluginKind::PlatinumRoom | StockPluginKind::HorizonReverb => PluginEngine::Reverb(HorizonReverbProcessor::new(sr, cfg)),
            StockPluginKind::EchocraftDelay => PluginEngine::Delay(EchoCraftDelayProcessor::new(sr, cfg, bpm)),
            StockPluginKind::Stereofield => PluginEngine::StereoField(StereoFieldProcessor::new(sr, cfg)),
            StockPluginKind::ClampLimiter => PluginEngine::Limiter(ClampLimiterProcessor::new(sr, cfg)),
            StockPluginKind::Tremolo => PluginEngine::Tremolo { phase: 0.0, rate: 0.0, depth: 0.0, offset: 0.0 },
            StockPluginKind::Bitcrusher => PluginEngine::Bitcrusher { levels: 1.0, period: 1, remaining: 0, held: [0.0;2], mix: 1.0 },
            StockPluginKind::SampleDelay => PluginEngine::SampleDelay { line: vec![[0.0;2];8193], head: 0, delays: [0;2] },
            StockPluginKind::Chorus => PluginEngine::Chorus(Chorus::new(sr,cfg)),
            StockPluginKind::PitchShift | StockPluginKind::VocalTune => PluginEngine::VocalTune(VocalTuneProcessor::new(sr, cfg)),
            StockPluginKind::External => {
                PluginEngine::External(ExternalSlotProcessor::new(sr, cfg, bpm, offline))
            }
        };
        let mut slot = Self {
            id: cfg.id.clone(),
            kind: cfg.kind,
            bypass: cfg.bypass,
            mode: cfg.mode,
            sidechain_track_index: cfg.sidechain_track_index,
            engine,
        };
        if matches!(cfg.kind, StockPluginKind::Tremolo | StockPluginKind::Bitcrusher | StockPluginKind::SampleDelay) {
            slot.update_from_config(sr, cfg, bpm);
        }
        slot
    }

    pub fn update_from_config(&mut self, sr: f32, cfg: &PluginSlotConfig, bpm: f64) {
        self.bypass = cfg.bypass;
        self.mode = cfg.mode;
        self.sidechain_track_index = cfg.sidechain_track_index;
        match &mut self.engine {
            PluginEngine::Gain(scale) => *scale = 10.0_f32.powf(cfg.param_f32("gainDb", 0.0).clamp(-96.0, 24.0) / 20.0),
            PluginEngine::Meter => {},
            PluginEngine::Click(p) => *p=studio::Click::new(cfg),
            PluginEngine::Dynamics(p) => p.update(sr,cfg),
            PluginEngine::Color(p) => p.update(sr,cfg),
            PluginEngine::StereoDelay(p) => p.update(sr,cfg),
            PluginEngine::Voice(p) => p.update(sr,cfg),
            PluginEngine::Eq(p) => p.update(sr, cfg),
            PluginEngine::GlueComp(p) => p.update(sr, cfg),
            PluginEngine::MultiBand(p) => p.update(sr, cfg),
            PluginEngine::Warmth(p) => p.update(cfg),
            PluginEngine::DeEsser(p) => p.update(sr, cfg),
            PluginEngine::Reverb(p) => p.update(sr, cfg),
            PluginEngine::Delay(p) => p.update(sr, cfg, bpm),
            PluginEngine::StereoField(p) => p.update(sr, cfg),
            PluginEngine::Limiter(p) => p.update(sr, cfg),
            PluginEngine::Tremolo { rate, depth, offset, .. } => {
                *rate = cfg.param_f32("rateHz", 4.0).clamp(0.1,20.0);
                *depth = cfg.param_f32("depthPct",70.0).clamp(0.0,100.0) * 0.01;
                *offset = cfg.param_f32("phaseDeg",0.0).clamp(0.0,180.0).to_radians();
            }
            PluginEngine::Bitcrusher { levels, period, mix, .. } => {
                *levels = 2.0_f32.powi(cfg.param_f32("bits",8.0).round().clamp(1.0,24.0) as i32) - 1.0;
                *period = cfg.param_f32("hold",4.0).round().clamp(1.0,64.0) as usize;
                *mix = cfg.param_f32("mixPct",100.0).clamp(0.0,100.0) * 0.01;
            }
            PluginEngine::SampleDelay { delays, .. } => {
                *delays = [cfg.param_f32("leftSamples",0.0),cfg.param_f32("rightSamples",16.0)]
                    .map(|n| n.round().clamp(0.0,8192.0) as usize);
            }
            PluginEngine::Chorus(p) => p.update(cfg),
            PluginEngine::VocalTune(p) => p.update(cfg),
            PluginEngine::External(p) => p.update(sr, cfg, bpm),
        }
    }

    pub fn sync_bpm(&mut self, sr: f32, bpm: f64) {
        match &mut self.engine {
            PluginEngine::Delay(p) => p.sync_bpm(sr, bpm),
            PluginEngine::External(p) => p.bpm = bpm.clamp(30.0, 300.0),
            _ => {}
        }
    }

    pub fn set_bypass_lookahead(&mut self, bypass: bool) {
        if let PluginEngine::Limiter(p) = &mut self.engine {
            p.bypass_lookahead = bypass;
        }
    }

    pub fn process(
        &mut self,
        sr: f32,
        l: &mut [f32],
        r: &mut [f32],
        sidechain_bus: Option<&[f32]>,
    ) -> f32 {
        if self.bypass {
            return 0.0;
        }
        match &mut self.engine {
            PluginEngine::Meter | PluginEngine::Click(_) => 0.0,
            PluginEngine::Dynamics(p) => p.process(l,r,sidechain_bus),
            PluginEngine::Color(p) => {p.process(l,r); 0.0}
            PluginEngine::StereoDelay(p) => {p.process(l,r); 0.0}
            PluginEngine::Voice(p) => {p.process(sr,l,r); 0.0}
            PluginEngine::Gain(scale) => {
                for sample in l.iter_mut().chain(r.iter_mut()) { *sample *= *scale; }
                0.0
            }
            PluginEngine::Eq(p) => {
                p.process(l, r, self.mode);
                0.0
            }
            PluginEngine::GlueComp(p) => p.process(sr, l, r, sidechain_bus, self.mode),
            PluginEngine::MultiBand(p) => p.process(sr, l, r),
            PluginEngine::Warmth(p) => {
                p.process(l, r, self.mode);
                0.0
            }
            PluginEngine::DeEsser(p) => p.process(sr, l, r),
            PluginEngine::Reverb(p) => {
                p.process(l, r);
                0.0
            }
            PluginEngine::Delay(p) => {
                p.process(l, r);
                0.0
            }
            PluginEngine::StereoField(p) => {
                p.process(l, r);
                0.0
            }
            PluginEngine::Limiter(p) => p.process(l, r),
            PluginEngine::Tremolo {phase, rate, depth, offset} => {
                let step = std::f32::consts::TAU * *rate / sr.max(1.0);
                for (a,b) in l.iter_mut().zip(r.iter_mut()) {
                    *a *= 1.0 - *depth * (1.0 - phase.cos()) * 0.5;
                    *b *= 1.0 - *depth * (1.0 - (*phase + *offset).cos()) * 0.5;
                    *phase = (*phase + step) % std::f32::consts::TAU;
                }
                0.0
            }
            PluginEngine::Bitcrusher {levels,period,remaining,held,mix} => {
                for (a,b) in l.iter_mut().zip(r.iter_mut()) {
                    if *remaining == 0 {
                        *held = [*a,*b].map(|x| if x == 0.0 {0.0} else {
                            ((x.clamp(-1.0,1.0) + 1.0) * 0.5 * *levels).round() * 2.0 / *levels - 1.0
                        });
                        *remaining = *period;
                    }
                    *remaining -= 1;
                    *a += (held[0] - *a) * *mix;
                    *b += (held[1] - *b) * *mix;
                }
                0.0
            }
            PluginEngine::SampleDelay {line,head,delays} => {
                let n = line.len();
                for (a,b) in l.iter_mut().zip(r.iter_mut()) {
                    line[*head] = [*a,*b];
                    *a = line[(*head + n - delays[0]) % n][0];
                    *b = line[(*head + n - delays[1]) % n][1];
                    *head = (*head + 1) % n;
                }
                0.0
            }
            PluginEngine::Chorus(p) => { p.process(sr,l,r); 0.0 },
            PluginEngine::VocalTune(p) => {
                p.process(sr, l, r);
                0.0
            }
            PluginEngine::External(p) => {
                p.process(l, r, self.mode);
                0.0
            }
        }
    }
}

/// Capture the pre-insert key before processing any destination track. A hard-panned
/// or opposite-polarity stereo key must still trigger the compressor.
pub fn capture_sidechain_keys(left: &[Vec<f32>], right: &[Vec<f32>], keys: &mut [Vec<f32>], frames: usize) {
    for ((l, r), key) in left.iter().zip(right).zip(keys) {
        capture_sidechain_key(&l[..frames], &r[..frames], &mut key[..frames]);
    }
}

pub fn capture_sidechain_key(left: &[f32], right: &[f32], key: &mut [f32]) {
    for ((&l, &r), key) in left.iter().zip(right).zip(key) {
        *key = if l.abs() >= r.abs() { l } else { r };
    }
}


pub struct TrackDspRack {
    pub sample_rate: f32,
    pub offline: bool,
    pub slots: Vec<PluginSlotRuntime>,
}

impl TrackDspRack {
    pub fn new(sample_rate: f32) -> Self {
        Self {
            sample_rate,
            offline: false,
            slots: Vec::new(),
        }
    }

    pub fn new_offline(sample_rate: f32) -> Self {
        Self {
            sample_rate,
            offline: true,
            slots: Vec::new(),
        }
    }

    pub fn sync_from_configs(&mut self, configs: &[PluginSlotConfig], bpm: f64) {
        let sr = self.sample_rate;
        let same_shape = self.slots.len() == configs.len()
            && self
                .slots
                .iter()
                .zip(configs.iter())
                .all(|(rt, cfg)| rt.id == cfg.id && rt.kind == cfg.kind);

        if same_shape {
            for (rt, cfg) in self.slots.iter_mut().zip(configs.iter()) {
                rt.update_from_config(sr, cfg, bpm);
            }
        } else {
            self.slots.clear();
            for cfg in configs.iter().take(MAX_INSERTS_PER_TRACK) {
                self.slots
                    .push(PluginSlotRuntime::from_config(sr, cfg, bpm, self.offline));
            }
        }
    }

    pub fn unavailable_external_insert(&self) -> Option<(&str, Option<&str>)> {
        self.slots.iter().find_map(|slot| match &slot.engine {
            PluginEngine::External(external)
                if !slot.bypass && (external.instance.is_none() || external.offline_error.is_some()) => {
                Some((slot.id.as_str(), external.offline_error.as_deref()))
            }
            _ => None,
        })
    }

    pub fn sync_bpm(&mut self, bpm: f64) {
        for slot in &mut self.slots {
            slot.sync_bpm(self.sample_rate, bpm);
        }
    }

    pub fn set_low_latency(&mut self, low_latency: bool) {
        for slot in &mut self.slots {
            slot.set_bypass_lookahead(low_latency);
        }
    }

    pub fn process_block(
        &mut self,
        l: &mut [f32],
        r: &mut [f32],
        transport: Option<(f64,f64)>,
        sidechain_lookup: &[Vec<f32>],
    ) -> f32 {
        let mut worst_gr = 0.0_f32;
        for slot in &mut self.slots {
            if let (PluginEngine::Click(click),Some((start,spb)))=(&slot.engine,transport) {
                if !slot.bypass {click.render(start,spb,self.sample_rate,l,r);}
            }
            let sc = slot
                .sidechain_track_index
                .and_then(|idx| sidechain_lookup.get(idx))
                .map(|v| v.as_slice());
            let gr = slot.process(self.sample_rate, l, r, sc);
            worst_gr = worst_gr.min(gr);
        }
        worst_gr
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn process_fixture(kind: StockPluginKind, params: serde_json::Value, input: &[f32], offline: bool) -> Vec<f32> {
        let cfg = PluginSlotConfig {id:"fixture".into(), kind, bypass:false, mode:ProcessingMode::Stereo,
            sidechain_track_index:None, external:None, eq_bands:vec![], params:serde_json::from_value(params).unwrap()};
        let mut slot=PluginSlotRuntime::from_config(48000.0,&cfg,120.0,offline);
        let mut l=input.to_vec(); let mut r=l.clone();
        for (a,b) in l.chunks_mut(256).zip(r.chunks_mut(256)) {slot.process(48000.0,a,b,None);}
        l
    }

    #[test]
    fn studio_inserts_process_audio_in_live_and_offline_racks() {
        use StockPluginKind::*;
        let source: Vec<f32> = (0..24000).map(|n| (n as f32 * 0.08).sin() * 0.6).collect();
        for kind in [VoiceTransform, TwinDelay, PlatinumRoom, LevelComp, NoiseGate, Pedalboard,
                     Distortion, Overdrive, VoxLevel, DoubleTrack, AirExciter] {
            let params = serde_json::json!({"formant":4.0,"thresholdDb":-18.0,"mixPct":40.0,"driveDb":12.0});
            let live = process_fixture(kind,params.clone(),&source,false);
            let offline = process_fixture(kind,params,&source,true);
            assert_eq!(live,offline,"{kind:?}");
            assert!(live.iter().all(|x|x.is_finite()),"{kind:?}");
            assert!(live.iter().zip(&source).any(|(x,y)|(x-y).abs()>0.001),"{kind:?}");
        }
        assert_eq!(process_fixture(BpmCounter,serde_json::json!({}),&source,false),source);
    }

    #[test]
    fn click_obeys_transport_and_bypass() {
        let mut rack = TrackDspRack::new_offline(48000.0);
        let cfg = PluginSlotConfig {id:"tick".into(), kind:StockPluginKind::ClickSynth, bypass:false,
            mode:ProcessingMode::Stereo, sidechain_track_index:None, external:None, eq_bands:vec![], params:HashMap::new()};
        rack.sync_from_configs(&[cfg],120.0);
        let mut left = [0.0;256];
        let mut right = left;
        rack.process_block(&mut left,&mut right,None,&[]);
        assert_eq!(left,[0.0;256]);
        rack.process_block(&mut left,&mut right,Some((0.0,24000.0)),&[]);
        assert!(left.iter().any(|v|v.abs()>0.05));
        rack.slots[0].bypass=true;
        left.fill(0.0);
        rack.process_block(&mut left,&mut right,Some((0.0,24000.0)),&[]);
        assert_eq!(left,[0.0;256]);
    }

    #[test]
    fn pitch_and_tuning_move_audio_to_target() {
        for (kind,freq,settings,target) in [
            (StockPluginKind::PitchShift,200.0,serde_json::json!({"semitones":12}),400.0),
            (StockPluginKind::VocalTune,432.0,serde_json::json!({"scale":"Chromatic","retuneSpeedMs":4,"humanizePct":0}),440.0)] {
            let tone:Vec<_>=(0..96000).map(|i|0.3*(std::f32::consts::TAU*freq*i as f32/48000.0).sin()).collect();
            for offline in [false,true] {
                let out=process_fixture(kind,settings.clone(),&tone,offline);
                let hz=out[48000..].windows(2).filter(|w|w[0]<0.0 && w[1]>=0.0).count() as f32;
                assert!((hz-target).abs()<3.0,"{:?}: expected {}, measured {}",kind,target,hz);
            }
        }
    }

    #[test]
    fn studio_effects_keep_timing_across_blocks_in_live_and_offline_racks() {
        for offline in [false, true] {
            let mut pulse = vec![0.0; 600];
            pulse[0] = 1.0;
            let delay = process_fixture(StockPluginKind::SampleDelay, serde_json::json!({"leftSamples":300}), &pulse, offline);
            assert_eq!(delay[300], 1.0);
            assert_eq!(delay.iter().filter(|s| **s != 0.0).count(), 1);
            let crush = process_fixture(StockPluginKind::Bitcrusher, serde_json::json!({"bits":2,"hold":3}), &[1.0,0.1,0.2,-1.0], offline);
            assert_eq!(crush, vec![1.0,1.0,1.0,-1.0]);
            let trem = process_fixture(StockPluginKind::Tremolo, serde_json::json!({"rateHz":10,"depthPct":100}), &vec![1.0;4801], offline);
            assert!(trem[0] > 0.999 && trem[2400] < 0.001 && trem[4800] > 0.999);
        }
    }

    #[test]
    fn spatial_inserts_emit_delayed_audio_in_both_racks() {
        let mut pulse=vec![0.0;24000]; pulse[0]=1.0;
        for offline in [false,true] {
            let echo=process_fixture(StockPluginKind::EchocraftDelay,serde_json::json!({"mixPct":100,"syncDiv":"Free","timeMs":100}),&pulse,offline);
            assert!(echo[..4799].iter().all(|x|*x==0.0) && echo[4799..4802].iter().any(|x|x.abs()>0.01));
            for kind in [StockPluginKind::HorizonReverb,StockPluginKind::Chorus] {
                let wet=process_fixture(kind,serde_json::json!({"mixPct":100}),&pulse,offline);
                assert_eq!(wet[0],0.0);
                assert!(wet.iter().all(|x|x.is_finite()) && wet[100..].iter().any(|x|x.abs()>0.001));
            }
        }
    }

    #[test]
    fn gain_edit_only_changes_the_target_rack() {
        let mut cfg = PluginSlotConfig {
            id: "lead".into(), kind: StockPluginKind::Gain, bypass: false,
            mode: ProcessingMode::Stereo, sidechain_track_index: None, external: None,
            eq_bands: vec![], params: HashMap::new(),
        };
        let mut lead = TrackDspRack::new(48000.0);
        let mut backing = TrackDspRack::new(48000.0);
        lead.sync_from_configs(std::slice::from_ref(&cfg), 120.0);
        cfg.id = "backing".into();
        backing.sync_from_configs(std::slice::from_ref(&cfg), 120.0);
        cfg.params.insert("gainDb".into(), serde_json::json!(-6.0206));
        backing.sync_from_configs(std::slice::from_ref(&cfg), 120.0);
        let render = |rack: &mut TrackDspRack| {
            let (mut l, mut r) = ([0.25], [-0.125]);
            rack.process_block(&mut l, &mut r, None, &[]);
            (l[0], r[0])
        };
        assert_eq!(render(&mut lead), (0.25, -0.125));
        let (l, r) = render(&mut backing);
        assert!((l - 0.125).abs() < 0.0001 && (r + 0.0625).abs() < 0.0001);
        cfg.bypass = true;
        backing.sync_from_configs(&[cfg], 120.0);
        assert_eq!(render(&mut backing), (0.25, -0.125));
    }

    #[test]
    fn gain_scales_both_channels_and_bypasses_in_live_and_offline_racks() {
        let cfg = PluginSlotConfig { id:"gain".into(), kind:StockPluginKind::Gain, bypass:false,
            mode:ProcessingMode::Stereo, sidechain_track_index:None, external:None, eq_bands:vec![],
            params:HashMap::from([("gainDb".into(), serde_json::json!(6.0206))]) };
        for offline in [false,true] {
            let mut slot = PluginSlotRuntime::from_config(48000.0,&cfg,120.0,offline);
            let (mut l,mut r) = ([0.25],[-0.125]);
            slot.process(48000.0,&mut l,&mut r,None);
            assert!((l[0]-0.5).abs()<0.0001 && (r[0]+0.25).abs()<0.0001);
            slot.bypass=true;
            let before=(l,r);
            slot.process(48000.0,&mut l,&mut r,None);
            assert_eq!((l,r),before);
        }
    }

    #[test]
    fn eq_and_limiter_process_finite_and_respect_ceiling() {
        let mut eq_params = HashMap::new();
        eq_params.insert("gain".to_string(), serde_json::json!(6.0));
        let eq_slot = PluginSlotConfig {
            id: "eq-1".to_string(),
            kind: StockPluginKind::SculptEq,
            bypass: false,
            mode: ProcessingMode::Stereo,
            sidechain_track_index: None,
            params: eq_params,
            external: None,
            eq_bands: vec![EqBandConfig {
                id: 1,
                enabled: true,
                band_type: "bell".to_string(),
                freq: 1000.0,
                gain: 9.0,
                q: 1.0,
                routing: "Stereo".to_string(),
            }],
        };

        let mut lim_params = HashMap::new();
        lim_params.insert("gain".to_string(), serde_json::json!(12.0));
        lim_params.insert("ceiling".to_string(), serde_json::json!(-1.0));
        lim_params.insert("lookahead".to_string(), serde_json::json!(false));
        let lim_slot = PluginSlotConfig {
            id: "lim-1".to_string(),
            kind: StockPluginKind::ClampLimiter,
            bypass: false,
            mode: ProcessingMode::Stereo,
            sidechain_track_index: None,
            params: lim_params,
            external: None,
            eq_bands: Vec::new(),
        };

        let mut rack = TrackDspRack::new(48_000.0);
        rack.sync_from_configs(&[eq_slot, lim_slot], 120.0);

        let n = 4096usize;
        let mut l = vec![0.0_f32; n];
        let mut r = vec![0.0_f32; n];
        for i in 0..n {
            let s = (2.0 * std::f32::consts::PI * 1000.0 * (i as f32 / 48_000.0)).sin() * 0.4;
            l[i] = s;
            r[i] = s;
        }
        let gr = rack.process_block(&mut l, &mut r, None, &[]);
        assert!(gr <= 0.0);
        let peak = l.iter().chain(r.iter()).fold(0.0_f32, |m, &v| m.max(v.abs()));
        assert!(peak.is_finite());
        assert!(peak <= 0.92, "limiter allowed peak {peak} above ceiling");
    }
}
