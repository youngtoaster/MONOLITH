import math
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import builtin_dsp as dsp


class BuiltinDspTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dry = [tuple(v / 32768 for v in dsp.signal(n)) for n in range(dsp.RATE * 2)]
        cls.silence = [(0.0, 0.0)] * len(cls.dry)

    def test_fixture_shape_and_capture_parser(self):
        with tempfile.TemporaryDirectory() as path:
            folder = Path(path)
            dsp.generate(folder)
            probe = folder / "monolith-dsp-probe.wav"
            self.assertEqual(self.dry, dsp.read(probe))
            self.assertEqual(self.silence, dsp.read(folder / "monolith-dsp-silence.wav"))
            probe.write_bytes(probe.read_bytes()[:-2])
            with self.assertRaisesRegex(ValueError, "Truncated"):
                dsp.read(probe)

    def test_gain_passes_only_scaled_fixture(self):
        wet = [tuple(round(x * 10**(-6 / 20) * 32768) / 32768 for x in f) for f in self.dry]
        self.assertLess(dsp.test_pair("gain", self.dry, wet)["max_minus_six_db_residual"], dsp.PCM_TOL)
        for bad in (self.dry, self.silence, wet[:-1]):
            with self.assertRaises(ValueError):
                dsp.test_pair("gain", self.dry, bad)
        with self.assertRaisesRegex(ValueError, "Bypass"):
            dsp.test_pair("gain", self.silence, self.silence)

    def test_whole_sample_channel_delay_and_continuous_signal(self):
        for offset in (300, 299, 0):
            wet = [(frame[0], self.dry[n - offset][1] if n >= offset else 0)
                   for n, frame in enumerate(self.dry)]
            if offset == 300:
                self.assertEqual(dsp.test_pair("sample-delay", self.dry, wet)["max_residual"], 0)
            else:
                with self.assertRaisesRegex(ValueError, "300 samples"):
                    dsp.test_pair("sample-delay", self.dry, wet)

    def test_analyzer_is_passthrough_but_not_a_readout_test(self):
        self.assertFalse(dsp.test_pair("bpm-counter", self.dry, self.dry)["tempo_readout_verified"])
        with self.assertRaisesRegex(ValueError, "changed the audio"):
            dsp.test_pair("bpm-counter", self.dry, self.silence)

    def test_generator_must_be_silent_when_bypassed_and_on_time_when_enabled(self):
        wet = [(0.07 * math.sin(n / 5),) * 2 if n % 24_000 < 1000 else (0.0, 0.0)
               for n in range(len(self.silence))]
        self.assertGreater(dsp.test_pair("click-synth", self.silence, wet)["minimum_beat_peak"], 0.05)
        for dry, enabled in ((wet, wet), (self.silence, self.silence),
                             (self.silence, [(0.07, 0.07)] * len(wet))):
            with self.assertRaises(ValueError):
                dsp.test_pair("click-synth", dry, enabled)

    def test_never_accesses_physical_serial(self):
        with patch("subprocess.run") as run:
            with self.assertRaisesRegex(ValueError, "disposable emulator"):
                dsp.pull_bounces(Path("/not-used"), "adb", "R34F00ABC", "com.monolith.daw", ["gain"])
            run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
