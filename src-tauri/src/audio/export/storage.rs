//! Capture only outputs that will be published. Large bounces spill lossless
//! stereo f32 blocks into app-owned scratch, then meter/encode one file at a
//! time without loading a whole stem. No destination exists until DSP passes.
use super::plan::{prints_track, RenderPlan};
use super::{ExportScope, PreparedTrack};
use crate::project::publication::BundleStage;
use std::fs::{File, OpenOptions};
use std::io::{BufWriter, Read, Seek, Write};
use std::path::Path;

pub(super) const MEMORY_LIMIT: u64 = 256 * 1024 * 1024;
pub(super) const BLOCK: usize = 512;
const WRITE_BUFFER_BUDGET: usize = 8 * 1024 * 1024;

fn disk_error(error: impl std::fmt::Display) -> String {
    format!("Could not use temporary export storage. Check free space and access to your temporary folder, or choose a lower sample rate. No export published. {error}")
}

pub(super) struct RenderTargets {
    pub tracks: Vec<Pcm>,
    pub master: Pcm,
    // Fields drop in declaration order. Close every handle before removing
    // only this operation's private directory (important on Windows).
    _scratch: Option<BundleStage>,
}

impl RenderTargets {
    pub fn new(
        plan: &RenderPlan,
        scope: &ExportScope,
        tracks: &[PreparedTrack],
        limit: u64,
        temp: &Path,
    ) -> Result<Self, String> {
        let scratch = if plan.bytes > limit {
            Some(BundleStage::new(temp).map_err(disk_error)?)
        } else {
            None
        };
        let target = |needed: bool, index: usize| {
            if !needed {
                return Ok(Pcm::Skip);
            }
            if let Some(stage) = &scratch {
                let mut options = OpenOptions::new();
                options.read(true).write(true).create_new(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    options.mode(0o600);
                }
                #[cfg(windows)]
                {
                    use std::os::windows::fs::OpenOptionsExt;
                    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_DELETE_ON_CLOSE;
                    options
                        .share_mode(0)
                        .custom_flags(FILE_FLAG_DELETE_ON_CLOSE);
                }
                // Keep the same handle for both passes. Do not leave raw
                // recordings in the temp folder if the app unexpectedly exits.
                let path = stage.path().join(format!("part{index}.pcm"));
                let file = options.open(&path).map_err(disk_error)?;
                #[cfg(unix)]
                std::fs::remove_file(&path).map_err(disk_error)?;
                let size = (WRITE_BUFFER_BUDGET / plan.buffers).min(64 * 1024);
                Ok(Pcm::Disk {
                    writer: BufWriter::with_capacity(size, file),
                    expected: plan.frames as u64 * 8,
                })
            } else {
                let mut samples = Vec::new();
                let len = plan
                    .frames
                    .checked_mul(2)
                    .ok_or("The stereo export is too long.")?;
                samples.try_reserve_exact(len).map_err(|_| {
                    "Not enough memory for the export. Close other applications or choose a lower sample rate and retry.".to_string()
                })?;
                Ok(Pcm::Memory(samples))
            }
        };
        let channels = tracks
            .iter()
            .enumerate()
            .map(|(i, t)| target(prints_track(scope, t.kind), i))
            .collect::<Result<Vec<_>, String>>()?;
        let master = target(plan.master, tracks.len())?;
        Ok(Self {
            tracks: channels,
            master,
            _scratch: scratch,
        })
    }

    /// Flush and check all outputs before starting even the first encoder.
    pub fn finish(&mut self, frames: usize) -> Result<(), String> {
        for target in self
            .tracks
            .iter_mut()
            .chain(std::iter::once(&mut self.master))
        {
            let bytes = match target {
                Pcm::Skip => continue,
                Pcm::Memory(data) => data.len() as u64 * 4,
                Pcm::Disk { writer: out, .. } => {
                    out.flush().map_err(disk_error)?;
                    out.get_ref().metadata().map_err(disk_error)?.len()
                }
            };
            if bytes != frames as u64 * 8 {
                return Err(disk_error("The rendered audio is incomplete."));
            }
        }
        Ok(())
    }
}

pub(super) enum Pcm {
    Skip,
    Memory(Vec<f32>),
    Disk {
        writer: BufWriter<File>,
        expected: u64,
    },
}

impl Pcm {
    pub fn enabled(&self) -> bool {
        !matches!(self, Self::Skip)
    }

    pub fn append(&mut self, interleaved: &[f32]) -> Result<(), String> {
        if interleaved.len() > BLOCK * 2 || interleaved.len() % 2 != 0 {
            return Err("Invalid stereo export block.".into());
        }
        match self {
            Self::Skip => (),
            Self::Memory(data) => {
                if interleaved.len() > data.capacity() - data.len() {
                    return Err("Export exceeded the planned frame count.".into());
                }
                data.extend_from_slice(interleaved);
            }
            Self::Disk { writer: out, .. } => {
                let mut bytes = [0u8; BLOCK * 8];
                for (slot, sample) in bytes.chunks_exact_mut(4).zip(interleaved) {
                    slot.copy_from_slice(&sample.to_le_bytes());
                }
                out.write_all(&bytes[..interleaved.len() * 4])
                    .map_err(disk_error)?;
            }
        }
        Ok(())
    }

    /// Replay the same immutable samples for measurement and encoding.
    /// Codec-sized chunks keep the last partial frame exact.
    pub fn read_chunks(
        &mut self,
        frames: usize,
        mut visit: impl FnMut(&[f32]) -> Result<(), String>,
    ) -> Result<(), String> {
        match self {
            Self::Skip => return Err("Cannot encode an unrendered output.".into()),
            Self::Memory(data) => {
                for block in data.chunks(frames * 2) {
                    visit(block)?;
                }
            }
            Self::Disk {
                writer: out,
                expected,
            } => {
                out.flush().map_err(disk_error)?;
                let file = out.get_mut();
                file.rewind().map_err(disk_error)?;
                let mut remaining = file.metadata().map_err(disk_error)?.len();
                if remaining != *expected {
                    return Err(disk_error("The rendered audio changed before encoding."));
                }
                let mut bytes = vec![0u8; frames * 8];
                let mut samples = vec![0.0; frames * 2];
                while remaining > 0 {
                    let n = remaining.min(bytes.len() as u64) as usize;
                    file.read_exact(&mut bytes[..n]).map_err(disk_error)?;
                    for (sample, data) in samples.iter_mut().zip(bytes[..n].chunks_exact(4)) {
                        *sample = f32::from_le_bytes([data[0], data[1], data[2], data[3]]);
                    }
                    visit(&samples[..n / 4])?;
                    remaining -= n as u64;
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::export::{write_exported_file, DitherMode, ExportFormat, ExportJob};
    use std::fs;

    fn sandbox(label: &str) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!(
            "mono-spill-{label}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap()
        ));
        fs::create_dir(&path).unwrap();
        path
    }

    #[test]
    fn bounded_chunks_match_memory_through_gain_dither_and_partial_flac_frames() {
        let root = sandbox("codecs");
        let temp = root.join("scratch");
        let frames = 32_771;
        let plan = RenderPlan {
            frames,
            master: true,
            bytes: frames as u64 * 8,
            buffers: 1,
        };
        let memory =
            |limit| RenderTargets::new(&plan, &ExportScope::MasterMix, &[], limit, &temp).unwrap();
        let job = ExportJob::default();
        let mut ram = memory(plan.bytes);
        assert!(matches!(ram.master, Pcm::Memory(_)) && !temp.exists());
        let mut spill = memory(plan.bytes - 1);
        assert!(matches!(spill.master, Pcm::Disk { .. }));
        let signal: Vec<f32> = (0..frames)
            .flat_map(|n| {
                let x = 0.125 * (n as f32 * 0.057).sin();
                [x, if n == 4097 { 0.97 } else { -x * 0.75 }]
            })
            .collect();
        for pcm in signal.chunks(BLOCK * 2) {
            ram.master.append(pcm).unwrap();
            spill.master.append(pcm).unwrap();
        }
        ram.finish(frames).unwrap();
        spill.finish(frames).unwrap();
        for (format, dither) in [
            (ExportFormat::Wav16, DitherMode::Tpdf),
            (ExportFormat::Wav16, DitherMode::NoiseShaped),
            (ExportFormat::Wav24, DitherMode::None),
            (ExportFormat::Wav32Float, DitherMode::None),
            (ExportFormat::Flac, DitherMode::None),
        ] {
            for norm in [None, Some((-14.0, -1.0))] {
                let raw = root.join("ram");
                let disk = root.join("disk");
                let a = write_exported_file(
                    &raw,
                    &mut ram.master,
                    48_000,
                    &format,
                    &dither,
                    norm,
                    &job,
                )
                .unwrap();
                let b = write_exported_file(
                    &disk,
                    &mut spill.master,
                    48_000,
                    &format,
                    &dither,
                    norm,
                    &job,
                )
                .unwrap();
                assert_eq!(a, b);
                assert!(
                    fs::read(&raw).unwrap() == fs::read(&disk).unwrap(),
                    "{format:?} / {norm:?}"
                );
                fs::remove_file(raw).unwrap();
                fs::remove_file(disk).unwrap();
            }
        }
        drop(spill);
        assert_eq!(fs::read_dir(&temp).unwrap().count(), 0);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn streamed_flac_including_final_md5_matches_whole_stream_encoder() {
        use flacenc::{bitsink::ByteSink, component::BitRepr, error::Verify, source::MemSource};
        let root = sandbox("flac");
        let config = flacenc::config::Encoder::default().into_verified().unwrap();
        let block = config.block_size;
        for frames in [31, block, block + 1, 2 * block + 3] {
            let samples: Vec<f32> = (0..frames * 2)
                .map(|i| ((i % 251) as f32 - 125.) / 512.)
                .collect();
            let values: Vec<i32> = samples
                .iter()
                .map(|&s| (s * ((1_i32 << 23) - 1) as f32).round() as i32)
                .collect();
            let reference = flacenc::encode_with_fixed_block_size(
                &config,
                MemSource::from_samples(&values, 2, 24, 48_000),
                block,
            )
            .unwrap();
            let mut bytes = ByteSink::new();
            reference.write(&mut bytes).unwrap();
            let file = root.join(format!("{frames}.flac"));
            super::super::flac::write_flac_24(
                &file,
                &mut Pcm::Memory(samples),
                48_000,
                Default::default(),
                &ExportJob::default(),
            )
            .unwrap();
            assert!(
                fs::read(file).unwrap() == bytes.as_slice(),
                "{frames} frames"
            );
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn incomplete_or_shortened_scratch_cannot_be_encoded() {
        let root = sandbox("short");
        let plan = RenderPlan {
            frames: 2,
            master: true,
            bytes: 16,
            buffers: 1,
        };
        let mut spill = RenderTargets::new(&plan, &ExportScope::MasterMix, &[], 0, &root).unwrap();
        spill.master.append(&[0.1, 0.2]).unwrap();
        assert!(spill.finish(2).unwrap_err().contains("incomplete"));
        spill.master.append(&[0.3, 0.4]).unwrap();
        spill.finish(2).unwrap();
        let Pcm::Disk { writer, .. } = &spill.master else {
            panic!("not using disk");
        };
        writer.get_ref().set_len(8).unwrap();
        assert!(spill
            .master
            .read_chunks(4096, |_| panic!("short read was accepted"))
            .unwrap_err()
            .contains("changed"));
        drop(spill);
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn full_device_is_an_actionable_error_not_a_partial_output() {
        // /dev/full always reports ENOSPC without filling any disk.
        let file = OpenOptions::new().write(true).open("/dev/full").unwrap();
        let mut pcm = Pcm::Disk {
            writer: BufWriter::with_capacity(4, file),
            expected: 8,
        };
        let error = pcm.append(&[0.0, 0.0]).unwrap_err();
        assert!(error.contains("free space") && error.contains("No export published"));
    }
}
