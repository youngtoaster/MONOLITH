//! Monitor-only crossfade. Linear weights keep correlated, level-matched
//! sources at unity, unlike an equal-power fade that can add 3 dB.
const ONLY_A: [f32; 2] = [1.0, 0.0];

#[derive(Default)]
pub(super) struct ReferenceMonitor {
    start: [f32; 2],
    target: Option<[f32; 2]>,
    remaining: u32,
    frame_scale: f32,
}

impl ReferenceMonitor {
    pub(super) fn select(&mut self, active_b: bool, gain: f32, rate: f64) {
        let next = if active_b { [0.0, gain] } else { ONLY_A };
        if self.target == Some(next) {
            return;
        }
        // Play starts on the selected source immediately. During playback
        // retarget from the last rendered weights, including mid-ramp taps.
        if self.target.is_some() {
            self.start = self.current();
            self.remaining = (rate * 0.005).round().max(1.0) as u32;
            self.frame_scale = 1.0 / self.remaining as f32;
        }
        self.target = Some(next);
    }

    pub(super) fn only_a(&self) -> bool {
        self.remaining == 0 && self.target == Some(ONLY_A)
    }

    pub(super) fn mixing_a(&self) -> bool {
        self.current()[0] > 0.0
    }

    fn current(&self) -> [f32; 2] {
        let end = self.target.unwrap_or(ONLY_A);
        if self.remaining == 0 {
            return end;
        }
        let old = self.remaining as f32 * self.frame_scale;
        [
            end[0] + old * (self.start[0] - end[0]),
            end[1] + old * (self.start[1] - end[1]),
        ]
    }

    pub(super) fn next_frame(&mut self) -> [f32; 2] {
        self.remaining = self.remaining.saturating_sub(1);
        self.current()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn correlated_signals_stay_at_unity_and_the_ramp_lasts_five_ms() {
        for rate in [44_100.0_f64, 48_000.0, 96_000.0, 192_000.0] {
            let mut fade = ReferenceMonitor::default();
            fade.select(false, 1.0, rate);
            assert!(fade.only_a());
            let frames = (rate * 0.005).round() as usize;
            for i in 1..=frames {
                // Identical graph resyncs do not restart an in-flight fade.
                fade.select(true, 1.0, rate);
                let [a, b] = fade.next_frame();
                assert!((a + b - 1.0).abs() <= 1e-6);
                assert!((b - i as f32 / frames as f32).abs() <= 1e-6);
            }
            assert_eq!(fade.next_frame(), [0.0, 1.0]);
            fade.select(false, 2.0, rate);
            for _ in 0..frames {
                fade.next_frame();
            }
            assert!(fade.only_a());
            assert_eq!(fade.next_frame(), [1.0, 0.0]);
        }
    }

    #[test]
    fn matching_gain_slews_without_first_play_or_bypass_leaking_the_other_mix() {
        let mut fade = ReferenceMonitor::default();
        fade.select(true, 0.1, 48_000.0);
        assert_eq!(fade.next_frame(), [0.0, 0.1]);
        let mut last = 0.1;
        for gain in [1.0, 1.995, 0.0, 1.0] {
            fade.select(true, gain, 48_000.0);
            let step = (gain - last).abs() / 240.0;
            for _ in 0..240 {
                let [a, b] = fade.next_frame();
                assert_eq!(a, 0.0);
                assert!((last - b).abs() <= step + 1e-6);
                last = b;
            }
            assert_eq!(last, gain);
        }
    }
}
