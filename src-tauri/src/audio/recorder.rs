//! Dedicated disk-streaming thread writing recorded audio from the lock-free
//! SPSC ring buffer into 16/24-bit integer or 32-bit float WAV files using `hound`.

use hound::{SampleFormat, WavSpec, WavWriter};
use ringbuf::traits::Consumer;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

pub struct DiskRecorder {
    active: Arc<AtomicBool>,
    handle: Option<JoinHandle<Result<PathBuf, String>>>,
}

impl DiskRecorder {
    pub fn start(
        output_path: PathBuf,
        sample_rate: u32,
        channels: u16,
        bit_depth: u16,
        mut consumer: ringbuf::HeapCons<f32>,
    ) -> Self {
        let active = Arc::new(AtomicBool::new(true));
        let flag = Arc::clone(&active);

        let handle = thread::spawn(move || {
            let is_float = bit_depth == 32;
            let spec = WavSpec {
                channels,
                sample_rate,
                bits_per_sample: if is_float { 32 } else { bit_depth.clamp(16, 24) },
                sample_format: if is_float {
                    SampleFormat::Float
                } else {
                    SampleFormat::Int
                },
            };

            let mut writer = WavWriter::create(&output_path, spec)
                .map_err(|e| format!("Could not create recording WAV: {e}"))?;
            let scale_24 = ((1_i32 << 23) - 1) as f32;
            let scale_16 = i16::MAX as f32;

            let mut write_sample = |sample: f32| -> Result<(), String> {
                let clamped = sample.clamp(-1.0, 1.0);
                if is_float {
                    writer.write_sample(clamped).map_err(|e| e.to_string())
                } else if bit_depth == 24 {
                    writer.write_sample((clamped * scale_24) as i32).map_err(|e| e.to_string())
                } else {
                    writer.write_sample((clamped * scale_16) as i16).map_err(|e| e.to_string())
                }
            };

            while flag.load(Ordering::Relaxed) {
                let mut drained = false;
                while let Some(sample) = consumer.try_pop() {
                    drained = true;
                    write_sample(sample)?;
                }
                if !drained {
                    thread::sleep(Duration::from_millis(4));
                }
            }

            // Flush any tail samples pushed right before stop
            while let Some(sample) = consumer.try_pop() {
                write_sample(sample)?;
            }

            writer.finalize().map_err(|e| e.to_string())?;
            Ok(output_path)
        });

        Self {
            active,
            handle: Some(handle),
        }
    }

    pub fn stop(mut self) -> Result<PathBuf, String> {
        self.active.store(false, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            h.join().map_err(|_| "Recorder thread panicked".to_string())?
        } else {
            Err("Recorder was not running".to_string())
        }
    }
}
