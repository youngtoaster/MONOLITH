//! Dedicated disk-streaming thread writing recorded audio from the lock-free
//! SPSC ring buffer into 16/24-bit integer or 32-bit float WAV files using `hound`.

use hound::{SampleFormat, WavSpec, WavWriter};
use ringbuf::traits::Consumer;
use std::fs::OpenOptions;
use std::io::BufWriter;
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
    ) -> Result<Self, String> {
        let samples_per_second = u64::from(sample_rate) * u64::from(channels);
        if samples_per_second == 0 {
            return Err("Recording requires a nonzero sample rate and channel count.".into());
        }
        let active = Arc::new(AtomicBool::new(true));
        let flag = Arc::clone(&active);
        let is_float = bit_depth == 32;
        let spec = WavSpec {
            channels,
            sample_rate,
            bits_per_sample: if is_float { 32 } else { bit_depth.clamp(16, 24) },
            sample_format: if is_float { SampleFormat::Float } else { SampleFormat::Int },
        };

        // Check the destination before the transport can light up. Never truncate
        // an earlier take if two timestamps collide or the system clock changes.
        let file = OpenOptions::new().write(true).create_new(true).open(&output_path)
            .map_err(|e| format!("Could not create recording WAV: {e}"))?;
        let mut writer = WavWriter::new(BufWriter::new(file), spec)
            .and_then(|mut writer| {
                writer.flush()?;
                Ok(writer)
            })
            .map_err(|e| {
                let _ = std::fs::remove_file(&output_path);
                format!("Could not write the recording WAV header: {e}")
            })?;

        let written_path = output_path.clone();
        let handle = thread::Builder::new().name("monolith-wav".into()).spawn(move || {
            let scale_24 = ((1_i32 << 23) - 1) as f32;
            let scale_16 = i16::MAX as f32;
            let mut until_checkpoint = samples_per_second;

            let mut write_sample = |sample: f32| -> Result<(), String> {
                let clamped = sample.clamp(-1.0, 1.0);
                if is_float {
                    writer.write_sample(clamped)
                } else if bit_depth == 24 {
                    writer.write_sample((clamped * scale_24) as i32)
                } else {
                    writer.write_sample((clamped * scale_16) as i16)
                }.map_err(|e| e.to_string())?;

                // Keep a readable WAV through the last complete second even if
                // the app exits without Stop. Never seek on the audio callback.
                until_checkpoint -= 1;
                if until_checkpoint == 0 {
                    writer.flush().map_err(|e| format!("Could not checkpoint the recording: {e}"))?;
                    until_checkpoint = samples_per_second;
                }
                Ok(())
            };

            while flag.load(Ordering::Acquire) {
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
            Ok(written_path)
        }).map_err(|e| {
            let _ = std::fs::remove_file(&output_path);
            format!("Could not start the recording writer: {e}")
        })?;

        Ok(Self {
            active,
            handle: Some(handle),
        })
    }

    pub fn stop(mut self) -> Result<PathBuf, String> {
        // Callers close the producer's write fence before Stop. Publish
        // that completed tail before the disk thread enters its final drain.
        self.active.store(false, Ordering::Release);
        if let Some(h) = self.handle.take() {
            h.join().map_err(|_| "Recorder thread panicked".to_string())?
        } else {
            Err("Recorder was not running".to_string())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ringbuf::traits::{Observer, Producer, Split};

    fn temp_path(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "monolith_recorder_{}_{}_{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0),
            name,
        ))
    }

    #[test]
    fn rejects_missing_destination_before_capture() {
        let (_, consumer) = ringbuf::HeapRb::<f32>::new(32).split();
        let path = temp_path("missing").join("take.wav");
        let result = DiskRecorder::start(path, 48_000, 2, 24, consumer);
        assert!(matches!(result, Err(message) if message.contains("create recording WAV")));
    }

    #[test]
    fn refuses_to_truncate_an_existing_take() {
        let (_, consumer) = ringbuf::HeapRb::<f32>::new(32).split();
        let path = temp_path("existing.wav");
        std::fs::write(&path, b"earlier take").unwrap();
        assert!(DiskRecorder::start(path.clone(), 48_000, 2, 24, consumer).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"earlier take");
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn live_wav_exposes_complete_seconds_and_stop_keeps_the_partial_tail() {
        const SR: usize = 48_000;
        let (mut producer, consumer) = ringbuf::HeapRb::<f32>::new((SR + 1) * 2).split();
        let path = temp_path("live.wav");
        let capture = DiskRecorder::start(path.clone(), SR as u32, 2, 24, consumer).unwrap();
        let mut live_durations = Vec::new();
        for _ in 0..2 {
            // The extra frame ensures the worker has crossed the boundary
            // before we open the still-recording WAV in a second reader.
            for _ in 0..=SR {
                producer.try_push(0.25).unwrap();
                producer.try_push(-0.5).unwrap();
            }
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            while producer.occupied_len() > 0 {
                assert!(std::time::Instant::now() < deadline, "writer did not drain");
                thread::sleep(Duration::from_millis(1));
            }
            live_durations.push(hound::WavReader::open(&path).unwrap().duration());
        }
        capture.stop().unwrap();
        let duration = hound::WavReader::open(&path).unwrap().duration();
        std::fs::remove_file(path).unwrap();
        assert_eq!(live_durations, [48_000, 96_000]);
        assert_eq!(duration, 96_002);
    }

    #[test]
    fn start_returns_only_after_header_is_readable_and_stop_preserves_the_tail() {
        let (mut producer, consumer) = ringbuf::HeapRb::<f32>::new(32).split();
        let path = temp_path("capture.wav");
        let capture = DiskRecorder::start(path.clone(), 48_000, 2, 24, consumer).unwrap();
        let spec = hound::WavReader::open(&path).unwrap().spec();
        assert_eq!((spec.sample_rate, spec.channels, spec.bits_per_sample), (48_000, 2, 24));
        producer.try_push(1.0).unwrap();
        producer.try_push(-1.0).unwrap();
        assert_eq!(capture.stop().unwrap(), path);
        let samples = hound::WavReader::open(&path).unwrap().into_samples::<i32>()
            .collect::<Result<Vec<_>, _>>().unwrap();
        assert_eq!(samples, vec![8_388_607, -8_388_607]);
        std::fs::remove_file(path).unwrap();
    }
}
