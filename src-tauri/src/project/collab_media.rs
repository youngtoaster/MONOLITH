//! Quarantine one explicitly accepted, pathless Studio Session WAV.
//! No network-provided path is passed to this module.
use super::{
    bundle::{file_identity, project_writer, Folder},
    publication::move_exclusive,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fmt::Write as _,
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU32, Ordering},
};

type Result<T> = std::result::Result<T, String>;
pub(crate) const MAX_ASSET_BYTES: u64 = 32 * 1024 * 1024;
pub(crate) const MAX_CHUNK_BYTES: usize = 16 * 1024;
const WAV_HEADER_BYTES: u64 = 44;
const FRAME_BYTES: u64 = 6; // stereo, signed PCM, little-endian 24-bit

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StudioWavProof {
    pub(crate) sha256: String,
    pub(crate) byte_length: u64,
    pub(crate) frame_count: u64,
    pub(crate) sample_rate: u32,
    pub(crate) channels: u16,
    pub(crate) bits_per_sample: u16,
}

impl StudioWavProof {
    fn validate(&self) -> Result<()> {
        if self.sha256.len() != 64
            || !self.sha256.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || self.byte_length > MAX_ASSET_BYTES
            || self.frame_count == 0
            || self.frame_count.checked_mul(FRAME_BYTES).and_then(|n| n.checked_add(WAV_HEADER_BYTES)) != Some(self.byte_length)
            || !matches!(self.sample_rate, 44_100 | 48_000 | 96_000)
            || self.channels != 2
            || self.bits_per_sample != 24
        {
            return Err("Invalid Studio Session audio descriptor.".into());
        }
        Ok(())
    }

    fn relative(&self) -> String { format!("audio/studio-{}.wav", self.sha256) }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StudioWavReceipt {
    #[serde(flatten)]
    pub(crate) proof: StudioWavProof,
    pub(crate) wav_relative_path: String,
}

/// Local source preparation happens only for an explicitly chosen clip.
pub(crate) struct StudioWavSend {
    pub(crate) proof: StudioWavProof,
    content: Vec<u8>,
}

impl StudioWavSend {
    pub(crate) fn prepare(bundle: &Path, document: &str, local_audio: &str) -> Result<Self> {
        // Only an explicit local relative asset, never an external path, URL,
        // an NTFS stream, a device, or a browser-supplied source descriptor.
        let name = local_audio.strip_prefix("audio/").ok_or("Select a managed WAV in the current draft.")?;
        if name.is_empty() || name.len() > 220 || !name.to_ascii_lowercase().ends_with(".wav")
            || name.contains(['/', '\\', ':', '\0']) || name.ends_with(['.', ' '])
        {
            return Err("Select a managed WAV in the current draft.".into());
        }
        let bundle = bundle.canonicalize().map_err(|_| "The Studio Session draft is unavailable.")?;
        let writer = project_writer(&bundle)?;
        let original = Folder::source(Some(&bundle), Some(document))?.ok_or("No Studio Session draft.")?;
        let audio = local_audio_folder(&bundle)?;
        let source = audio.join(name);
        if !fs::symlink_metadata(&source).is_ok_and(|meta| meta.is_file())
            || source.canonicalize().ok().as_ref() != Some(&source)
        {
            return Err("Only a managed local WAV can be shared.".into());
        }
        let identity = file_identity(&source).map_err(|_| "Cannot verify the selected WAV.")?;
        let file = File::open(&source).map_err(|_| "Cannot read the selected WAV.")?;
        let initial = file.metadata().map_err(|_| "Cannot verify the selected WAV.")?;
        let initial_len = initial.len();
        let initial_modified = initial.modified().ok();
        if initial_len < WAV_HEADER_BYTES || initial_len > MAX_ASSET_BYTES + 2 * 1024 * 1024 {
            return Err("The selected Studio Session WAV is too large.".into());
        }
        let mut reader = hound::WavReader::new(&file).map_err(|_| "The selected audio is not a supported WAV.")?;
        let spec = reader.spec();
        let frames = reader.duration() as u64;
        let length = frames.checked_mul(FRAME_BYTES).and_then(|n| n.checked_add(WAV_HEADER_BYTES))
            .filter(|n| *n <= MAX_ASSET_BYTES).ok_or("The selected Studio Session WAV is too large.")?;
        if frames == 0 || spec.channels != 2 || spec.bits_per_sample != 24
            || spec.sample_format != hound::SampleFormat::Int
            || !matches!(spec.sample_rate, 44_100 | 48_000 | 96_000)
        {
            return Err("Share a stereo 24-bit PCM WAV at 44.1, 48, or 96 kHz.".into());
        }

        let mut content = Vec::with_capacity(length as usize);
        let payload = (length - WAV_HEADER_BYTES) as u32;
        content.extend(b"RIFF");
        content.extend((payload + 36).to_le_bytes());
        content.extend(b"WAVEfmt ");
        content.extend(16u32.to_le_bytes());
        content.extend(1u16.to_le_bytes());
        content.extend(2u16.to_le_bytes());
        content.extend(spec.sample_rate.to_le_bytes());
        content.extend((spec.sample_rate * FRAME_BYTES as u32).to_le_bytes());
        content.extend((FRAME_BYTES as u16).to_le_bytes());
        content.extend(24u16.to_le_bytes());
        content.extend(b"data");
        content.extend(payload.to_le_bytes());
        for sample in reader.samples::<i32>() {
            let value = sample.map_err(|_| "The selected WAV is truncated or unreadable.")?;
            if content.len() + 3 > length as usize || !(-8_388_608..=8_388_607).contains(&value) {
                return Err("The selected WAV has inconsistent sample data.".into());
            }
            content.extend(&value.to_le_bytes()[..3]);
        }
        drop(reader);
        let current = file.metadata().map_err(|_| "Cannot verify the selected WAV after reading.")?;
        if content.len() != length as usize || current.len() != initial_len
            || current.modified().ok() != initial_modified || !same_owned_file(&source, &identity)
        {
            return Err("The selected WAV changed while preparing the transfer.".into());
        }
        original.verify()?;
        writer.folder.verify()?;
        let sha256 = Sha256::digest(&content).iter().map(|b| format!("{b:02x}")).collect();
        let proof = StudioWavProof { sha256, byte_length: length, frame_count: frames,
            sample_rate: spec.sample_rate, channels: 2, bits_per_sample: 24 };
        Ok(Self { proof, content })
    }

    pub(crate) fn read(&self, offset: usize, length: usize) -> Result<&[u8]> {
        if length == 0 || length > MAX_CHUNK_BYTES { return Err("Invalid Studio Session audio read length.".into()); }
        let end = offset.checked_add(length).ok_or("Invalid Studio Session audio read offset.")?;
        self.content.get(offset..end).ok_or_else(|| "Studio Session audio read exceeds the prepared file.".into())
    }
}

pub(crate) struct StudioWavReceive {
    stage: PathBuf,
    identity: String,
    bundle: PathBuf,
    document: String,
    proof: StudioWavProof,
    file: Option<File>,
    cursor: u64,
}

fn local_audio_folder(bundle: &Path) -> Result<PathBuf> {
    let root = bundle.canonicalize().map_err(|_| "The original Studio Session draft is unavailable.")?;
    let audio = root.join("audio");
    let found = fs::symlink_metadata(&audio).map_err(|_| "The draft's managed audio folder is unavailable.")?;
    if !found.is_dir() || audio.canonicalize().ok().as_ref() != Some(&audio) {
        return Err("The draft's managed audio folder cannot be used.".into());
    }
    Ok(audio)
}

impl StudioWavReceive {
    pub(crate) fn begin(bundle: &Path, document: &str, proof: StudioWavProof) -> Result<Self> {
        proof.validate()?;
        let bundle = bundle.canonicalize().map_err(|_| "The Studio Session draft is unavailable.")?;
        let writer = project_writer(&bundle)?;
        let folder = Folder::source(Some(&bundle), Some(document))?.ok_or("No Studio Session draft.")?;
        let audio = local_audio_folder(&bundle)?;
        folder.verify()?;
        writer.folder.verify()?;
        static TOKEN: AtomicU32 = AtomicU32::new(0);
        let stage = audio.join(format!(
            ".studio-receive-{:016x}-{:08x}-{:08x}.part",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default(),
            std::process::id(), TOKEN.fetch_add(1, Ordering::Relaxed)
        ));
        let file = OpenOptions::new().create_new(true).read(true).write(true).open(&stage)
            .map_err(|_| "Could not stage the incoming Studio Session audio.")?;
        let identity = match file_identity(&stage) {
            Ok(id) => id,
            Err(_) => {
                drop(file);
                let _ = fs::remove_file(&stage);
                return Err("Could not verify the staged Studio Session audio.".into());
            }
        };
        drop(writer);
        Ok(Self { stage, identity, bundle, document: document.into(), proof, file: Some(file), cursor: 0 })
    }

    pub(crate) fn write(&mut self, offset: u64, bytes: &[u8]) -> Result<u64> {
        let next = offset.checked_add(bytes.len() as u64).ok_or("Invalid Studio Session audio chunk.")?;
        if offset != self.cursor || bytes.is_empty() || bytes.len() > MAX_CHUNK_BYTES || next > self.proof.byte_length {
            return Err("Invalid or out-of-order Studio Session audio chunk.".into());
        }
        self.file.as_mut().ok_or("Studio Session transfer already finished.")?
            .write_all(bytes).map_err(|_| "Could not store Studio Session audio.")?;
        self.cursor = next;
        Ok(next)
    }

    pub(crate) fn finish(mut self) -> Result<StudioWavReceipt> {
        if self.cursor != self.proof.byte_length {
            return Err("Studio Session audio transfer is incomplete.".into());
        }
        let mut file = self.file.take().ok_or("Studio Session transfer already finished.")?;
        file.sync_all().map_err(|_| "Could not finish writing Studio Session audio.")?;
        validate_exact_wav(&mut file, &self.proof)?;
        drop(file);
        let writer = project_writer(&self.bundle)?;
        let folder = Folder::source(Some(&self.bundle), Some(&self.document))?.ok_or("No current Studio Session draft.")?;
        folder.verify()?;
        writer.folder.verify()?;
        let audio = local_audio_folder(&self.bundle)?;
        if self.stage.parent() != Some(audio.as_path()) || !same_owned_file(&self.stage, &self.identity) {
            return Err("The staged Studio Session audio moved or changed.".into());
        }

        let relative = self.proof.relative();
        let destination = self.bundle.join(&relative);
        if move_exclusive(&self.stage, &destination).is_err() {
            // A concurrent transfer can reuse the exact previously verified
            // content. Never overwrite a different or externally linked file.
            let metadata = fs::symlink_metadata(&destination)
                .map_err(|_| "Could not publish the Studio Session audio.")?;
            if !metadata.is_file() || destination.canonicalize().ok().as_ref() != Some(&destination) {
                return Err("A different file occupied the Studio Session audio destination.".into());
            }
            let identity = file_identity(&destination).map_err(|_| "Could not verify the existing Studio Session audio.")?;
            let mut existing = File::open(&destination).map_err(|_| "Could not verify the existing Studio Session audio.")?;
            validate_exact_wav(&mut existing, &self.proof)?;
            if !same_owned_file(&destination, &identity) {
                return Err("Existing Studio Session audio changed before reuse.".into());
            }
        }
        folder.verify()?;
        Ok(StudioWavReceipt { proof: self.proof.clone(), wav_relative_path: relative })
    }
}

fn same_owned_file(path: &Path, identity: &str) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_file())
        && file_identity(path).is_ok_and(|id| id == identity)
}

impl Drop for StudioWavReceive {
    fn drop(&mut self) {
        self.file.take();
        if same_owned_file(&self.stage, &self.identity) {
            let _ = fs::remove_file(&self.stage);
        }
    }
}

fn validate_exact_wav(file: &mut File, proof: &StudioWavProof) -> Result<()> {
    file.seek(SeekFrom::Start(0)).map_err(|_| "Cannot read staged Studio Session audio.")?;
    let mut header = [0; WAV_HEADER_BYTES as usize];
    file.read_exact(&mut header).map_err(|_| "The Studio Session WAV header is incomplete.")?;
    let le32 = |i| u32::from_le_bytes(header[i..i+4].try_into().expect("fixed WAV field"));
    let le16 = |i| u16::from_le_bytes(header[i..i+2].try_into().expect("fixed WAV field"));
    if &header[..4] != b"RIFF" || &header[8..16] != b"WAVEfmt "
        || &header[36..40] != b"data" || le32(16) != 16 || le16(20) != 1
        || le16(22) != proof.channels || le16(34) != proof.bits_per_sample
        || le16(32) as u64 != FRAME_BYTES || le32(24) != proof.sample_rate
        || le32(28) != proof.sample_rate * FRAME_BYTES as u32
        || le32(4) as u64 + 8 != proof.byte_length
        || le32(40) as u64 + WAV_HEADER_BYTES != proof.byte_length
    {
        return Err("The Studio Session WAV format does not match its descriptor.".into());
    }
    let mut hasher = Sha256::new();
    hasher.update(header);
    let mut limit = proof.byte_length - WAV_HEADER_BYTES;
    let mut block = [0; 16 * 1024];
    while limit != 0 {
        let size = limit.min(block.len() as u64) as usize;
        file.read_exact(&mut block[..size]).map_err(|_| "The Studio Session WAV is truncated.")?;
        hasher.update(&block[..size]);
        limit -= size as u64;
    }
    if file.read(&mut block[..1]).map_err(|_| "Cannot verify Studio Session WAV length.")? != 0 {
        return Err("The Studio Session WAV contains extra bytes.".into());
    }
    let mut digest = String::with_capacity(64);
    for b in hasher.finalize() { let _ = write!(digest, "{b:02x}"); }
    if digest != proof.sha256 { return Err("The Studio Session WAV checksum did not match.".into()); }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fixture { root: PathBuf, receipt: String }
    impl Fixture {
        fn new() -> Self {
            static N: AtomicU32 = AtomicU32::new(0);
            let root = std::env::temp_dir().join(format!("monolith-studio-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
            fs::create_dir(&root).unwrap();
            fs::create_dir(root.join("audio")).unwrap();
            let receipt = crate::project::bundle::project_revision(&root, "Fixture").unwrap();
            Self { root, receipt }
        }
        fn receive(&self, proof: StudioWavProof) -> StudioWavReceive { StudioWavReceive::begin(&self.root, &self.receipt, proof).unwrap() }
        fn parts(&self) -> usize { fs::read_dir(self.root.join("audio")).unwrap().filter(|e| e.as_ref().unwrap().path().extension().is_some_and(|x| x == "part")).count() }
    }
    impl Drop for Fixture { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.root); } }

    fn material() -> (Vec<u8>, StudioWavProof) {
        let frames: u32 = 200;
        let data_bytes = frames * 6;
        let rate: u32 = 48_000;
        let mut bytes = b"RIFF".to_vec();
        bytes.extend((data_bytes + 36).to_le_bytes());
        bytes.extend(b"WAVEfmt ");
        bytes.extend(16u32.to_le_bytes());
        bytes.extend(1u16.to_le_bytes());
        bytes.extend(2u16.to_le_bytes());
        bytes.extend(rate.to_le_bytes());
        bytes.extend((rate*6).to_le_bytes());
        bytes.extend(6u16.to_le_bytes());
        bytes.extend(24u16.to_le_bytes());
        bytes.extend(b"data");
        bytes.extend(data_bytes.to_le_bytes());
        for n in 0..frames as i32 {
            let sample = (n * 1551 - 210_000).to_le_bytes();
            bytes.extend(&sample[..3]);
            bytes.extend(&sample[..3]);
        }
        let sha256 = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();
        let proof = StudioWavProof { sha256, byte_length: bytes.len() as u64, frame_count: frames as u64,
            sample_rate: rate, channels: 2, bits_per_sample: 24 };
        (bytes, proof)
    }

    #[test] fn publishes_exact_verified_pcm_and_deduplicates() {
        let fx = Fixture::new();
        let (bytes, proof) = material();
        for _ in 0..2 {
            let mut stage = fx.receive(proof.clone());
            assert_eq!(stage.write(0, &bytes[..77]).unwrap(), 77);
            assert_eq!(stage.write(77, &bytes[77..]).unwrap(), bytes.len() as u64);
            let complete = stage.finish().unwrap();
            assert_eq!(complete.proof, proof);
            assert_eq!(fs::read(fx.root.join(complete.wav_relative_path)).unwrap(), bytes);
        }
        assert_eq!(fx.parts(), 0);
    }

    #[test] fn rejects_wrong_offsets_truncation_and_bad_hash_without_publishing() {
        let fx = Fixture::new();
        let (mut bytes, proof) = material();
        let mut stage = fx.receive(proof.clone());
        assert!(stage.write(3, &bytes).is_err());
        stage.write(0, &bytes[..47]).unwrap();
        assert!(stage.write(0, &bytes[..47]).is_err());
        assert!(stage.finish().is_err());
        let end = bytes.len()-1;
        bytes[end] ^= 7;
        let mut stage = fx.receive(proof.clone());
        stage.write(0, &bytes).unwrap();
        assert!(stage.finish().unwrap_err().contains("checksum"));
        assert!(!fx.root.join(proof.relative()).exists());
        assert_eq!(fx.parts(), 0);
    }

    #[test] fn missing_frames_wrong_header_bad_size_and_collision_do_not_replace() {
        let fx = Fixture::new();
        let (bytes, proof) = material();
        let mut bad = proof.clone();
        bad.frame_count += 1;
        assert!(StudioWavReceive::begin(&fx.root, &fx.receipt, bad).is_err());
        let mut bad = proof.clone();
        bad.sample_rate = 44_100;
        let mut stage = fx.receive(bad);
        stage.write(0, &bytes).unwrap();
        assert!(stage.finish().unwrap_err().contains("format"));
        let path = fx.root.join(proof.relative());
        fs::write(&path, b"unrelated local data").unwrap();
        let mut stage = fx.receive(proof);
        stage.write(0, &bytes).unwrap();
        assert!(stage.finish().is_err());
        assert_eq!(fs::read(path).unwrap(), b"unrelated local data");
        assert_eq!(fx.parts(), 0);
    }

    #[test] fn local_sender_strips_unshared_metadata_and_preserves_exact_pcm() {
        let fx = Fixture::new();
        let (bytes, proof) = material();
        let mut extended = bytes[..36].to_vec();
        extended.extend(b"JUNK");
        extended.extend(6u32.to_le_bytes());
        extended.extend(b"SECRET");
        extended.extend(&bytes[36..]);
        let riff_len = (extended.len() - 8) as u32;
        extended[4..8].copy_from_slice(&riff_len.to_le_bytes());
        fs::write(fx.root.join("audio/original.wav"), &extended).unwrap();
        let send = StudioWavSend::prepare(&fx.root, &fx.receipt, "audio/original.wav").unwrap();
        assert_eq!(send.proof, proof);
        assert_eq!(send.read(0, bytes.len()).unwrap(), bytes);
        assert!(send.read(usize::MAX, 1).is_err());
        assert!(StudioWavSend::prepare(&fx.root, &fx.receipt, "audio/../original.wav").is_err());
        assert!(StudioWavSend::prepare(&fx.root, &fx.receipt, "https://invalid.test/original.wav").is_err());
        assert_eq!(fs::read(fx.root.join("audio/original.wav")).unwrap(), extended);
    }

    #[test] fn native_capabilities_are_distinct_one_use_and_expire_cleanly() {
        use crate::project::studio_wav_leases::StudioWavLeases;
        use std::time::{Duration, Instant};
        let fx = Fixture::new();
        let (bytes, proof) = material();
        let mut leases = StudioWavLeases::default();
        fs::write(fx.root.join("audio/source.wav"), &bytes).unwrap();
        let send = leases.prepare(&fx.root, &fx.receipt, "audio/source.wav").unwrap();
        let receive = leases.reserve(&fx.root, &fx.receipt, proof.clone()).unwrap();
        assert_eq!(send.token.len(), 32);
        assert_eq!(receive.len(), 32);
        assert_ne!(send.token, receive);
        assert!(leases.reserve(&fx.root, &fx.receipt, proof.clone()).is_err());
        assert!(leases.prepare(&fx.root, &fx.receipt, "audio/source.wav").is_err());
        assert_eq!(leases.read(&send.token, 0, bytes.len()).unwrap(), bytes);
        assert!(leases.write(&send.token, 0, &bytes).is_err());
        assert!(leases.finish(&send.token).is_err());
        leases.write(&receive, 0, &bytes).unwrap();
        assert_eq!(leases.finish(&receive).unwrap().proof, proof);
        assert!(leases.finish(&receive).is_err());
        let subsequent = leases.reserve(&fx.root, &fx.receipt, proof.clone()).unwrap();
        assert_ne!(subsequent, receive);
        assert_eq!(fx.parts(), 1);
        leases.retire(&receive);
        assert_eq!(fx.parts(), 1);
        leases.reap(Instant::now() + Duration::from_secs(61));
        assert_eq!(fx.parts(), 0);
        assert!(leases.read(&send.token, 0, 32).is_err());
        assert_eq!(fs::read(fx.root.join(proof.relative())).unwrap(), bytes);
    }

    #[test] fn stale_receipt_and_cancel_do_not_touch_another_file() {
        let fx = Fixture::new();
        let other = Fixture::new();
        let (bytes, proof) = material();
        assert!(StudioWavReceive::begin(&fx.root, &other.receipt, proof.clone()).is_err());
        let other_file = fx.root.join("audio").join("unrelated.part");
        fs::write(&other_file, b"untouched").unwrap();
        {
            let mut stage = fx.receive(proof.clone());
            stage.write(0, &bytes[..60]).unwrap();
            assert_eq!(fx.parts(), 2);
        }
        assert_eq!(fx.parts(), 1);
        assert_eq!(fs::read(other_file).unwrap(), b"untouched");
    }
}
