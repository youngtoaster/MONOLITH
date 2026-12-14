use super::{
    make_biquad, new_filter, PluginSlotConfig, StockPluginKind as Kind, VocalTuneProcessor,
};
use biquad::{Biquad, DirectForm2Transposed};
use std::f32::consts::TAU;

fn lin(db: f32) -> f32 {
    10.0_f32.powf(db / 20.0)
}

pub struct Dynamics {
    vocal: bool,
    threshold: f32,
    gate: f32,
    close: f32,
    floor: f32,
    attack: f32,
    release: f32,
    hold: usize,
    remaining: usize,
    gain: f32,
    peak: f32,
    output: f32,
}
impl Dynamics {
    pub fn new(sr: f32, cfg: &PluginSlotConfig) -> Self {
        let vocal = cfg.kind == Kind::VoxLevel;
        let threshold = cfg.param_f32("thresholdDb", -12.0).clamp(-90.0, 0.0);
        let gate = lin(if vocal {
            cfg.param_f32("gateDb", -60.0)
        } else {
            threshold
        });
        let smooth = |ms: f32| 1.0 - (-1000.0 / (sr * ms.max(0.1))).exp();
        Self {
            vocal,
            threshold,
            gate,
            close: gate * lin(-cfg.param_f32("hysteresisDb", 4.0)),
            floor: lin(cfg.param_f32("reductionDb", -80.0)),
            attack: smooth(cfg.param_f32("attackMs", 3.0)),
            release: smooth(cfg.param_f32("releaseMs", 120.0)),
            hold: (cfg.param_f32("holdMs", 50.0) * sr / 1000.0) as usize,
            remaining: 0,
            gain: 0.0,
            peak: 0.0,
            output: lin(cfg.param_f32("outputDb", 0.0)),
        }
    }
    pub fn update(&mut self, sr: f32, cfg: &PluginSlotConfig) {
        *self = Self {
            remaining: self.remaining,
            gain: self.gain,
            peak: self.peak,
            ..Self::new(sr, cfg)
        };
    }
    pub fn process(&mut self, l: &mut [f32], r: &mut [f32], key: Option<&[f32]>) -> f32 {
        let mut reduction = 0.0_f32;
        for (i, (a, b)) in l.iter_mut().zip(r).enumerate() {
            let peak = key
                .and_then(|k| k.get(i))
                .map_or(a.abs().max(b.abs()), |v| v.abs());
            self.peak = peak.max(self.peak * (1.0 - self.release));
            let boundary = if self.remaining > 0 {
                self.close
            } else {
                self.gate
            };
            let open = peak >= boundary || self.remaining > 0;
            self.remaining = if peak >= boundary {
                self.hold
            } else {
                self.remaining.saturating_sub(1)
            };
            let mut target = if open { 1.0 } else { self.floor };
            if self.vocal {
                let above = (20.0 * self.peak.max(1e-6).log10() - self.threshold).max(0.0);
                reduction = reduction.min(-0.8 * above);
                target *= lin(-0.8 * above - 0.5 * self.threshold);
            }
            self.gain += (target - self.gain)
                * if target > self.gain {
                    self.attack
                } else {
                    self.release
                };
            for sample in [a, b] {
                *sample *= self.gain * self.output;
                if self.vocal {
                    *sample = sample.tanh();
                }
            }
        }
        reduction
    }
}

pub struct Color {
    kind: Kind,
    drive: f32,
    output: f32,
    mix: f32,
    alpha: f32,
    low: [f32; 2],
}
impl Color {
    pub fn new(sr: f32, cfg: &PluginSlotConfig) -> Self {
        let hz = cfg.param_f32("toneHz", 5500.0).clamp(20.0, sr * 0.46);
        Self {
            kind: cfg.kind,
            drive: lin(cfg.param_f32("driveDb", 12.0)),
            output: lin(cfg.param_f32("outputDb", 0.0)),
            mix: cfg.param_f32("mixPct", 100.0) / 100.0,
            alpha: 1.0 - (-TAU * hz / sr).exp(),
            low: [0.0; 2],
        }
    }
    pub fn update(&mut self, sr: f32, cfg: &PluginSlotConfig) {
        *self = Self {
            low: self.low,
            ..Self::new(sr, cfg)
        };
    }
    pub fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        for (buffer, low) in [l, r].into_iter().zip(&mut self.low) {
            for x in buffer {
                let wet = if self.kind == Kind::AirExciter {
                    *low += self.alpha * (*x - *low);
                    let high = *x - *low;
                    *x + (high * self.drive).tanh() - high
                } else {
                    let driven = *x * self.drive;
                    let clipped = if self.kind == Kind::Distortion {
                        driven.clamp(-1.0, 1.0)
                    } else {
                        (driven + 0.15).tanh() - 0.15_f32.tanh()
                    };
                    *low += self.alpha * (clipped - *low);
                    *low
                };
                *x = (*x + self.mix * (wet - *x)) * self.output;
            }
        }
    }
}

pub struct Voice {
    pitch: VocalTuneProcessor,
    resonances: [[DirectForm2Transposed<f32>; 2]; 2],
}
impl Voice {
    fn filters(sr: f32, cfg: &PluginSlotConfig) -> [[DirectForm2Transposed<f32>; 2]; 2] {
        let shift = cfg.param_f32("formant", 0.0).clamp(-12.0, 12.0);
        std::array::from_fn(|_| {
            [750.0, 2300.0].map(|freq| {
                new_filter(make_biquad(
                    "bell",
                    sr,
                    freq * 2.0_f32.powf(shift / 12.0),
                    shift.abs() * 0.65,
                    2.4,
                ))
            })
        })
    }
    pub fn new(sr: f32, cfg: &PluginSlotConfig) -> Self {
        Self {
            pitch: VocalTuneProcessor::new(sr, cfg),
            resonances: Self::filters(sr, cfg),
        }
    }
    pub fn update(&mut self, sr: f32, cfg: &PluginSlotConfig) {
        self.pitch.update(cfg);
        self.resonances = Self::filters(sr, cfg);
    }
    pub fn process(&mut self, sr: f32, l: &mut [f32], r: &mut [f32]) {
        let mix = self.pitch.mix;
        self.pitch.mix = 1.0;
        for (left, right) in l.chunks_mut(256).zip(r.chunks_mut(256)) {
            let mut dry = [[0.0; 256]; 2];
            dry[0][..left.len()].copy_from_slice(left);
            dry[1][..right.len()].copy_from_slice(right);
            self.pitch.process(sr, left, right);
            for ((buf, filters), source) in
                [left, right].into_iter().zip(&mut self.resonances).zip(dry)
            {
                for (x, original) in buf.iter_mut().zip(source) {
                    let first = filters[0].run(*x);
                    *x = original + mix * (filters[1].run(first) - original);
                }
            }
        }
        self.pitch.mix = mix;
    }
}

pub struct Delay {
    kind: Kind,
    line: Vec<[f32; 2]>,
    head: usize,
    phase: f32,
    time: [f32; 2],
    feedback: [f32; 2],
    cross: [f32; 2],
    mix: [f32; 2],
    width: f32,
    phase_step: f32,
    drive: f32,
    depth: f32,
    echo: usize,
    echo_on: bool,
    pedal_line: Vec<[f32; 2]>,
}
impl Delay {
    pub fn new(sr: f32, cfg: &PluginSlotConfig) -> Self {
        let capacity = match cfg.kind {
            Kind::TwinDelay => 2.01,
            Kind::Pedalboard => 1.0,
            _ => 0.16,
        };
        let mut delay = Self {
            kind: cfg.kind,
            line: vec![[0.0; 2]; (sr * capacity) as usize],
            head: 0,
            phase: 0.0,
            time: [0.0; 2],
            feedback: [0.0; 2],
            cross: [0.0; 2],
            mix: [0.0; 2],
            width: 0.0,
            phase_step: 0.0,
            drive: 0.0,
            depth: 0.0,
            echo: 0,
            echo_on: false,
            pedal_line: vec![
                [0.0; 2];
                if cfg.kind == Kind::Pedalboard {
                    (sr * capacity) as usize
                } else {
                    0
                }
            ],
        };
        delay.update(sr, cfg);
        delay
    }
    pub fn update(&mut self, sr: f32, cfg: &PluginSlotConfig) {
        let ms = sr / 1000.0;
        self.time = [
            cfg.param_f32("lMs", 14.0) * ms,
            cfg.param_f32("rMs", 22.0) * ms,
        ];
        self.feedback = [
            cfg.param_f32("lFeedback", 32.0),
            cfg.param_f32("rFeedback", 32.0),
        ];
        self.cross = [cfg.param_f32("lCross", 10.0), cfg.param_f32("rCross", 10.0)];
        for c in 0..2 {
            let norm = (self.feedback[c] + self.cross[1 - c]).max(98.0) / 0.98;
            self.feedback[c] /= norm;
            self.cross[1 - c] /= norm;
        }
        self.mix = [cfg.param_f32("lMix", 30.0), cfg.param_f32("rMix", 30.0)].map(|v| v / 100.0);
        self.width = cfg.param_f32("widthPct", 95.0) / 100.0;
        self.depth = ms * 40.0;
        self.phase_step = (2.0_f32.powf(cfg.param_f32("detune", 8.0) / 1200.0) - 1.0) / self.depth;
        if self.kind == Kind::DoubleTrack {
            self.mix = [cfg.param_f32("mixPct", 40.0) / 100.0; 2];
        }
        if self.kind == Kind::Pedalboard {
            self.drive = if cfg.param_f32("driveOn", 1.0) > 0.5 {
                lin(cfg.param_f32("driveDb", 12.0))
            } else {
                0.0
            };
            self.depth = if cfg.param_f32("chorusOn", 1.0) > 0.5 {
                ms * cfg.param_f32("depthMs", 3.0)
            } else {
                0.0
            };
            self.echo = (ms * cfg.param_f32("echoMs", 340.0).clamp(30.0, 900.0)) as usize;
            self.echo_on = cfg.param_f32("echoOn", 1.0) > 0.5;
            self.phase_step = 0.65 / sr;
        }
    }
    fn read(&self, c: usize, offset: f32) -> f32 {
        let size = self.line.len();
        let delay = offset.clamp(1.0, (size - 2) as f32);
        let i = (self.head + size - delay as usize) % size;
        let a = self.line[i][c];
        a + (self.line[(i + size - 1) % size][c] - a) * delay.fract()
    }
    pub fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        let size = self.line.len();
        for (a, b) in l.iter_mut().zip(r) {
            let input = [*a, *b];
            let mut output = input;
            for c in 0..2 {
                if self.kind == Kind::TwinDelay {
                    let delayed = self.read(c, self.time[c]);
                    let other = self.read(1 - c, self.time[1 - c]);
                    self.line[self.head][c] =
                        input[c] + delayed * self.feedback[c] + other * self.cross[1 - c];
                    output[c] += self.mix[c] * (delayed - input[c]);
                } else if self.kind == Kind::DoubleTrack {
                    self.line[self.head][c] = (input[0] + input[1]) * 0.5;
                    let voice = |phase: f32| {
                        let pos = if c == 0 { phase } else { 1.0 - phase };
                        self.read(c, self.time[c] + self.depth * pos)
                    };
                    let weight = (0.5 * self.phase * TAU).sin().powi(2);
                    output[c] = weight * voice(self.phase)
                        + (1.0 - weight) * voice((self.phase + 0.5).fract());
                } else {
                    let mut x = if self.drive > 0.0 {
                        (input[c] * self.drive).tanh() * 0.65
                    } else {
                        input[c]
                    };
                    self.line[self.head][c] = x;
                    if self.depth > 0.0 {
                        let offset =
                            self.depth * (2.0 + (TAU * (self.phase + c as f32 * 0.25)).sin());
                        x = 0.65 * x + 0.35 * self.read(c, offset);
                    }
                    let echo = self.pedal_line[(self.head + size - self.echo) % size][c];
                    self.pedal_line[self.head][c] =
                        if self.echo_on { x + echo * 0.36 } else { 0.0 };
                    output[c] = if self.echo_on { x + echo * 0.32 } else { x };
                }
            }
            if self.kind == Kind::DoubleTrack {
                let mid = (output[0] + output[1]) * 0.5;
                for c in 0..2 {
                    output[c] =
                        input[c] + self.mix[c] * (mid + self.width * (output[c] - mid) - input[c]);
                }
            }
            *a = output[0];
            *b = output[1];
            self.phase = (self.phase + self.phase_step).fract();
            self.head = (self.head + 1) % size;
        }
    }
}

pub struct Click {
    pitch: f32,
    decay: f32,
    accent: f32,
    bar: usize,
    level: f32,
}
impl Click {
    pub fn new(cfg: &PluginSlotConfig) -> Self {
        Self {
            pitch: cfg.param_f32("pitchHz", 1100.0),
            decay: cfg.param_f32("decayMs", 35.0) * 0.001,
            accent: lin(cfg.param_f32("accent", 5.0)),
            bar: cfg.param_f32("bar", 4.0).max(1.0) as usize,
            level: lin(cfg.param_f32("levelDb", -24.0)),
        }
    }
    pub fn render(&self, start: f64, spb: f64, sr: f32, l: &mut [f32], r: &mut [f32]) {
        for (i, (a, b)) in l.iter_mut().zip(r).enumerate() {
            let beat = start + i as f64 / spb;
            let t = (beat.fract() * spb) as f32 / sr;
            if t > self.decay * 6.0 {
                continue;
            }
            let down = beat as usize % self.bar == 0;
            let freq = if down { self.pitch * 1.5 } else { self.pitch };
            let sample = (TAU * t * freq).sin()
                * (-t / self.decay).exp()
                * self.level
                * if down { self.accent } else { 1.0 };
            *a += sample;
            *b += sample;
        }
    }
}
