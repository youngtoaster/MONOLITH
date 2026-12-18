//! Unified offline audio decoding (`hound` for WAV + `symphonia` for MP3/FLAC/OGG/AAC),
//! sample-rate conversion (`rubato`), EBU R128 LUFS measurement, and waveform peak/transient extraction.

use ebur128::{EbuR128, Mode};
use hound::{SampleFormat, WavSpec, WavWriter};
use rubato::{FftFixedInOut, Resampler};
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use symphonia::core::audio::{Channels, SampleBuffer};
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_FLAC, CODEC_TYPE_VORBIS};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::meta::{MetadataOptions, Tag, Value};
use symphonia::core::probe::Hint;

use crate::audio::bpm::analyze_pcm_bpm;
use crate::project::bundle::write_peak_cache;

#[derive(Clone, Debug)]
pub struct DecodedAudio {
    pub sample_rate: u32,
    pub left: Vec<f32>,
    pub right: Vec<f32>,
    pub duration_seconds: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WaveformDetail {
    pub min_peaks: Vec<f32>,
    pub max_peaks: Vec<f32>,
    pub rms_peaks: Vec<f32>,
    pub sample_rate: u32,
    pub duration_seconds: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ImportedAudioAsset {
    pub title: String,
    pub wav_relative_path: String,
    pub peak_relative_path: String,
    pub sample_rate: u32,
    pub bit_depth: u16,
    pub duration_seconds: f64,
    pub detected_bpm: f64,
    pub half_time_bpm: f64,
    pub double_time_bpm: f64,
    pub confidence: f64,
    pub detected_key_root: String,
    pub detected_key_scale: String,
    pub key_confidence: f64,
    pub alt_key_root: String,
    pub alt_key_scale: String,
    pub integrated_lufs: f64,
    pub peaks: Vec<f32>,
    pub transients: Vec<f64>,
}

/// Decodes supported audio files (including Logic PCM CAF) into stereo `f32`
/// PCM and resamples to `target_sr` if non-zero. Supported WAV, FLAC,
/// 5.1 Vorbis and labelled PCM CAF beds are folded into stereo, not stored
/// as a surround bus.
pub fn decode_audio_file(path: &Path, target_sr: u32) -> Result<DecodedAudio, String> {
    let mut decoded = decode_source(path, false)?;

    if target_sr > 0 && decoded.sample_rate != target_sr && !decoded.left.is_empty() {
        let (rl, rr) = resample_stereo(&decoded.left, &decoded.right, decoded.sample_rate, target_sr)?;
        decoded.left = rl;
        decoded.right = rr;
        decoded.sample_rate = target_sr;
        decoded.duration_seconds = decoded.left.len() as f64 / target_sr as f64;
    }

    Ok(decoded)
}

/// Check a staged recording using the same codecs as playback, without
/// retaining an entire song in memory. This checks the first frame only.
pub(crate) fn check_audio_start(path: &Path) -> Result<(), String> {
    decode_source(path, true).map(|_| ())
}

fn decode_source(path: &Path, probe: bool) -> Result<DecodedAudio, String> {
    let has_extension = |name| path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case(name));
    let mut file = File::open(path).map_err(|e| format!("Failed to open {}: {e}", path.display()))?;
    let mut header = [0; 12];
    let is_wave = file.read_exact(&mut header).is_ok() && &header[..4] == b"RIFF" && &header[8..] == b"WAVE";
    let expected_frames = if is_wave { inspect_wave_bounds(&mut file, &header)? } else { None };
    file.rewind().map_err(|e| format!("Could not read audio header: {e}"))?;

    if is_wave && has_extension("wav") {
        if let Ok(audio) = decode_wav_fast(&mut file, probe) {
            // Do not silently fall back to another decoder after a short read.
            check_wave_frames(&audio, expected_frames, probe)?;
            return Ok(audio);
        }
        file.rewind().map_err(|e| format!("Could not read WAV header: {e}"))?;
    }
    decode_with_symphonia(path, file, header, is_wave, probe).and_then(|audio| {
        check_wave_frames(&audio, expected_frames, probe)?;
        Ok(audio)
    }).map_err(|error| {
        if has_extension("caf") && error != SURROUND_LAYOUT_ERROR {
            format!(
                "Could not decode CAF audio {:?}: {reason}. Export it as stereo WAV and try again.",
                path.file_name().unwrap_or(path.as_os_str()),
                reason = error.trim_end().trim_end_matches('.'),
            )
        } else {
            error
        }
    })
}

fn decode_wav_fast(file: &mut File, probe: bool) -> Result<DecodedAudio, String> {
    let mut reader = hound::WavReader::new(std::io::BufReader::new(file)).map_err(|e| format!("WAV open error: {e}"))?;
    let spec = reader.spec();
    if spec.channels > 2 {
        // Hound drops the speaker mask. Let the layout-aware decoder read
        // surround files rather than clipping them down to the first pair.
        return Err("Surround WAV requires its declared speaker layout".into());
    }
    let channels = spec.channels.max(1) as usize;
    let sr = spec.sample_rate.max(1);

    let limit = if probe { channels } else { usize::MAX };
    let interleaved: Vec<f32> = match (spec.sample_format, spec.bits_per_sample) {
        (SampleFormat::Float, 32) => reader.samples::<f32>().take(limit).collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("WAV sample read error: {e}"))?,
        (SampleFormat::Float, _) => {
            return Err(format!("Unsupported float WAV bit depth {} — trying Symphonia", spec.bits_per_sample));
        }
        (SampleFormat::Int, _) => {
            let bits = spec.bits_per_sample.clamp(8, 32);
            let scale = 1.0_f32 / ((1_i64 << (bits - 1)) as f32);
            reader
                .samples::<i32>()
                .take(limit)
                .map(|s| s.map(|s| s as f32 * scale))
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("WAV sample read error: {e}"))?
        }
    };

    let frames = interleaved.len() / channels;
    if frames == 0 {
        return Err("WAV fast-path decoded zero frames — trying Symphonia".to_string());
    }
    let mut left = Vec::with_capacity(frames);
    let mut right = Vec::with_capacity(frames);

    for f in 0..frames {
        let base = f * channels;
        let l = interleaved[base];
        let r = if channels >= 2 { interleaved[base + 1] } else { l };
        left.push(l);
        right.push(r);
    }

    let duration_seconds = frames as f64 / sr as f64;
    Ok(DecodedAudio {
        sample_rate: sr,
        left,
        right,
        duration_seconds,
    })
}

const SURROUND_LAYOUT_ERROR: &str =
    "This surround audio has an unknown or unsupported speaker layout. Export it as stereo WAV and try again.";

const INCOMPLETE_WAV: &str = "WAV audio is incomplete or truncated. Restore the complete recording or re-export the source WAV and try again";

fn check_wave_frames(audio: &DecodedAudio, expected: Option<u64>, probe: bool) -> Result<(), String> {
    if !probe && expected.is_some_and(|frames| frames != audio.left.len() as u64) {
        return Err(INCOMPLETE_WAV.into());
    }
    Ok(())
}

fn inspect_wave_bounds(file: &mut File, header: &[u8; 12]) -> Result<Option<u64>, String> {
    let inspect = || INCOMPLETE_WAV.to_owned();
    let physical_end = file.metadata().map_err(|_| inspect())?.len();
    let end = 8 + u64::from(u32::from_le_bytes(header[4..8].try_into().unwrap()));
    if end > physical_end || end < 12 { return Err(inspect()); }
    let mut pos = 12;
    let mut sample_block = None;
    let mut frames = None;
    let mut have_data = false;
    // Seek over payloads; never read PCM just to check its declared bounds.
    while pos < end {
        if end - pos < 8 { return Err(inspect()); }
        let mut chunk = [0; 8];
        file.read_exact(&mut chunk).map_err(|_| inspect())?;
        let size = u64::from(u32::from_le_bytes(chunk[4..].try_into().unwrap()));
        let data_end = pos + 8 + size;
        if data_end > end { return Err(inspect()); }
        match &chunk[..4] {
            b"fmt " if !have_data && size >= 16 => {
                let mut fmt = [0; 40];
                let count = size.min(40) as usize;
                file.read_exact(&mut fmt[..count]).map_err(|_| inspect())?;
                let kind = u16::from_le_bytes([fmt[0], fmt[1]]);
                let sub = u32::from_le_bytes(fmt[24..28].try_into().unwrap());
                let is_pcm = matches!(kind, 1 | 3) || (kind == 0xfffe && count >= 40 && matches!(sub, 1 | 3));
                if is_pcm {
                    let channels = u64::from(u16::from_le_bytes([fmt[2], fmt[3]]));
                    let align = u64::from(u16::from_le_bytes([fmt[12], fmt[13]]));
                    let bits = u64::from(u16::from_le_bytes([fmt[14], fmt[15]]));
                    if align == 0 || channels == 0 || bits == 0 || channels * bits.div_ceil(8) != align {
                        return Err(inspect());
                    }
                    sample_block = Some(align);
                }
            }
            b"data" => {
                if have_data { return Err("A WAV with separate audio data chunks is not supported. Export it as a single WAV and try again".into()); }
                have_data = true;
                if let Some(block) = sample_block {
                    if size % block != 0 { return Err(inspect()); }
                    frames = Some(size / block);
                }
            }
            _ => {}
        }
        // Some legacy writers omit a final odd pad. No audio is missing
        // if the complete final payload ends exactly at the declared end.
        pos = if data_end == end { end } else { data_end + (size & 1) };
        file.seek(SeekFrom::Start(pos)).map_err(|_| inspect())?;
    }
    if !have_data { return Err(inspect()); }
    Ok(frames)
}

fn inspect_wave_layout(file: &mut File) -> Option<(u16, Option<Channels>)> {
    file.rewind().ok()?;
    let end = hound::read_wave_header(file).ok()?.min(file.metadata().ok()?.len());
    let mut pos = 12;
    // Only read the format header, skipping unrelated chunks and their
    // RIFF padding. Do not use Symphonia's inferred/padded WAV channel mask.
    while pos + 8 <= end {
        let mut chunk = [0; 8];
        file.read_exact(&mut chunk).ok()?;
        let size = u32::from_le_bytes(chunk[4..].try_into().ok()?) as u64;
        pos += 8 + size + (size & 1);
        if pos > end { return None; }
        match &chunk[..4] {
            b"fmt " if size >= 4 => {
                let mut fmt = [0; 40];
                file.read_exact(&mut fmt[..4]).ok()?;
                let count = u16::from_le_bytes([fmt[2], fmt[3]]);
                if count <= 2 || size < 40 { return Some((count, None)); }
                file.read_exact(&mut fmt[4..]).ok()?;
                // WAVEFORMATEXTENSIBLE with standard speaker-slot subformats,
                // not an ambisonic B-format GUID.
                const SUBTYPE_SUFFIX: [u8; 12] = [0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71];
                if fmt[..2] != [0xfe, 0xff] || fmt[16..18] != [22, 0] || fmt[28..] != SUBTYPE_SUFFIX {
                    return Some((count, None));
                }
                let bits = u32::from_le_bytes(fmt[20..24].try_into().ok()?);
                let layout = Channels::from_bits(bits).filter(|channels| channels.count() == usize::from(count));
                return Some((count, layout));
            }
            b"fmt " | b"data" => return None,
            _ => { file.seek(SeekFrom::Start(pos)).ok()?; }
        }
    }
    None
}

// Validate the channel count without applying the surround speaker allowlist
// to mono/stereo. Those inputs keep Symphonia's existing speaker handling;
// we only need to prove their packet width before supplying an EOF size.
fn check_caf_mono_stereo_chan(
    file: &mut File,
    size: u64,
    tag: u32,
    bitmap: u32,
    descriptions: u32,
    channels: u32,
) -> Option<()> {
    if size != 12 + 20 * u64::from(descriptions) { return None; }
    match tag {
        0 if bitmap == 0 && descriptions == channels => {
            let mut first = None;
            for _ in 0..descriptions {
                let mut description = [0; 20];
                file.read_exact(&mut description).ok()?;
                let label = u32::from_be_bytes(description[..4].try_into().ok()?);
                if first == Some(label) { return None; }
                first = Some(label);
            }
        }
        0x0001_0000 if descriptions == 0 && bitmap.count_ones() == channels => {}
        tag if tag > 0x0001_0000 && descriptions == 0 && bitmap == 0 && tag & 0xffff == channels => {}
        _ => return None,
    }
    Some(())
}

// Only CAF PCM with an explicit bitmap or MPEG 5.1 A tag before its data
// is supported for surround. Seek over finite audio, but continue inspecting
// chunk headers: the demuxer can apply a later channel layout.
fn inspect_caf_pcm_layout(
    file: &mut File,
    declared_count: &mut Option<u32>,
) -> Option<(Option<Channels>, Option<(u64, u64)>)> {
    file.seek(SeekFrom::Start(8)).ok()?;
    let end = file.metadata().ok()?.len();
    let mut frame_bytes = None;
    let mut layout = None;
    let mut seen_chan = false;
    let mut seen_data = false;
    while file.stream_position().ok()? < end {
        let mut header = [0; 12];
        file.read_exact(&mut header).ok()?;
        let pos = file.stream_position().ok()?;
        let raw_size = i64::from_be_bytes(header[4..].try_into().ok()?);
        let to_eof = &header[..4] == b"data" && raw_size == -1;
        let size = if to_eof { end.checked_sub(pos)? } else { u64::try_from(raw_size).ok()? };
        let next = pos.checked_add(size)?;
        if next > end { return None; }
        match &header[..4] {
            b"desc" if size == 32 && frame_bytes.is_none() && !seen_chan && !seen_data => {
                let mut desc = [0; 32];
                file.read_exact(&mut desc).ok()?;
                let field = |offset| u32::from_be_bytes(desc[offset..offset+4].try_into().unwrap());
                let channels = field(24);
                *declared_count = Some(channels);
                if &desc[8..12] != b"lpcm" { return None; }
                let bytes = field(16);
                let bits = field(28);
                if field(20) != 1 || channels == 0 ||
                    !matches!(bits, 8 | 16 | 24 | 32 | 64) ||
                    bits.checked_div(8)?.checked_mul(channels)? != bytes {
                    return None;
                }
                frame_bytes = Some(u64::from(bytes));
            }
            b"chan" if size >= 12 && frame_bytes.is_some() && !seen_chan && !seen_data => {
                let mut chan = [0; 12];
                file.read_exact(&mut chan).ok()?;
                let tag = u32::from_be_bytes(chan[..4].try_into().ok()?);
                let bitmap = u32::from_be_bytes(chan[4..8].try_into().ok()?);
                let descriptions = u32::from_be_bytes(chan[8..].try_into().ok()?);
                let channels = (*declared_count)?;
                seen_chan = true;
                if channels <= 2 {
                    check_caf_mono_stereo_chan(file, size, tag, bitmap, descriptions, channels)?;
                } else {
                    if size != 12 || descriptions != 0 { return None; }
                    let bits = match tag {
                        0x0001_0000 => bitmap,
                        // kAudioChannelLayoutTag_MPEG_5_1_A: L, R, C, LFE, Ls, Rs.
                        0x0079_0006 if bitmap == 0 => 0x3f,
                        _ => return None,
                    };
                    let mask = Channels::from_bits(bits)?;
                    if mask.count() as u32 != channels { return None; }
                    layout = Some(mask);
                }
            }
            b"data" if !seen_data => {
                let payload = size.checked_sub(4)?; // CAF edit count
                if payload == 0 || payload % frame_bytes? != 0 { return None; }
                seen_data = true;
                if to_eof {
                    // There are no further chunks by definition. Symphonia
                    // needs a finite size to locate and read the final packet.
                    return Some((layout, Some((pos.checked_sub(8)?, size))));
                }
            }
            b"desc" | b"chan" | b"data" => return None,
            _ => {}
        }
        file.seek(SeekFrom::Start(next)).ok()?;
    }
    seen_data.then_some((layout, None))
}

// Supply only the known length field to the demuxer, without buffering PCM
// or modifying the source. Reads can split the header at any byte boundary.
struct SizedCafData {
    file: File,
    offset: u64,
    size: [u8; 8],
}

impl Read for SizedCafData {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let pos = self.file.stream_position()?;
        let n = self.file.read(buf)?;
        let start = pos.max(self.offset);
        let end = pos.saturating_add(n as u64).min(self.offset + 8);
        if start < end {
            buf[(start-pos) as usize..(end-pos) as usize]
                .copy_from_slice(&self.size[(start-self.offset) as usize..(end-self.offset) as usize]);
        }
        Ok(n)
    }
}

impl Seek for SizedCafData {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> { self.file.seek(pos) }
}

impl MediaSource for SizedCafData {
    fn is_seekable(&self) -> bool { true }
    fn byte_len(&self) -> Option<u64> { self.file.metadata().ok().map(|m| m.len()) }
}

fn flac_speaker_mask(tags: &[Tag]) -> Result<Option<Channels>, &'static str> {
    let mut mask = None;
    // RFC 9639 §8.6.2: non-default FLAC layouts declare ascending WAVE
    // speaker bits in a Vorbis comment. Symphonia returns the default mask.
    for tag in tags.iter().filter(|t| t.key.eq_ignore_ascii_case("WAVEFORMATEXTENSIBLE_CHANNEL_MASK")) {
        let Value::String(text) = &tag.value else { return Err(SURROUND_LAYOUT_ERROR); };
        if !text.get(..2).is_some_and(|prefix| prefix.eq_ignore_ascii_case("0x")) {
            return Err(SURROUND_LAYOUT_ERROR);
        }
        let declared = u32::from_str_radix(&text[2..], 16).ok().and_then(Channels::from_bits)
            .ok_or(SURROUND_LAYOUT_ERROR)?;
        if mask.is_some_and(|previous| previous != declared) { return Err(SURROUND_LAYOUT_ERROR); }
        mask = Some(declared);
    }
    Ok(mask)
}

struct StereoFold(Vec<(f32, f32)>);

impl StereoFold {
    fn new(layout: Channels) -> Result<Self, &'static str> {
        use Channels as C;
        let side = std::f32::consts::FRAC_1_SQRT_2;
        // The ITU-R BS.775 front/center/surround balance, applied to named
        // bed channels. Effects-only LFE is not included in a stereo fold.
        let mut weights = layout.iter().map(|speaker| match speaker {
            C::FRONT_LEFT => Ok((1., 0.)),
            C::FRONT_RIGHT => Ok((0., 1.)),
            C::FRONT_CENTRE | C::REAR_CENTRE => Ok((side, side)),
            C::REAR_LEFT | C::SIDE_LEFT => Ok((side, 0.)),
            C::REAR_RIGHT | C::SIDE_RIGHT => Ok((0., side)),
            C::LFE1 => Ok((0., 0.)),
            _ => Err(SURROUND_LAYOUT_ERROR),
        }).collect::<Result<Vec<_>, _>>()?;
        let (left, right) = weights.iter().fold((0_f32, 0_f32), |(l, r), &(a, b)| (l + a, r + b));
        // Constant, shared headroom prevents clipping for correlated
        // full-scale channels and preserves the stereo balance. The gain
        // depends only on the layout, never on the music or its duration.
        let headroom = left.max(right).max(1.);
        for (left, right) in &mut weights {
            *left /= headroom;
            *right /= headroom;
        }
        Ok(Self(weights))
    }

    fn frame(&self, frame: &[f32]) -> (f32, f32) {
        let (left, right) = frame.iter().zip(&self.0).fold((0_f64, 0_f64), |(l, r), (&v, &(a, b))| {
            let v = if v.is_finite() { f64::from(v) } else { 0. };
            (l + f64::from(a) * v, r + f64::from(b) * v)
        });
        (left.clamp(-1., 1.) as f32, right.clamp(-1., 1.) as f32)
    }
}

fn decode_with_symphonia(path: &Path, mut file: File, header: [u8; 12], is_wave: bool, probe: bool) -> Result<DecodedAudio, String> {
    let wave_layout = if is_wave {
        let (count, mask) = inspect_wave_layout(&mut file).ok_or("Could not read WAV format metadata")?;
        // Validate the original count and mask before Symphonia can infer or
        // repair them. Keep its existing decode for mono/stereo encodings.
        if count > 2 { Some(mask.ok_or(SURROUND_LAYOUT_ERROR)?) } else { None }
    } else { None };
    let mut caf_layout = None;
    let mut eof_caf_size = None;
    if &header[..4] == b"caff" {
        let mut count = None;
        let inspected = inspect_caf_pcm_layout(&mut file, &mut count);
        if count.is_some_and(|n| n > 2) {
            caf_layout = Some(inspected.and_then(|(mask, _)| mask).ok_or(SURROUND_LAYOUT_ERROR)?);
        }
        eof_caf_size = inspected.and_then(|(_, size)| size);
    }
    file.rewind().map_err(|e| format!("Could not read audio header: {e}"))?;
    let media: Box<dyn MediaSource> = if let Some((offset, size)) = eof_caf_size {
        Box::new(SizedCafData { file, offset, size: size.to_be_bytes() })
    } else {
        Box::new(file)
    };
    let mss = MediaSourceStream::new(media, Default::default());

    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }

    let probed = symphonia::default::get_probe()
        .format(&hint, mss, &FormatOptions::default(), &MetadataOptions::default())
        .map_err(|e| format!("Unsupported or invalid audio file: {e}"))?;

    let mut format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != symphonia::core::codecs::CODEC_TYPE_NULL)
        .ok_or_else(|| "No decodable audio stream found in file".to_string())?;

    let track_id = track.id;
    let codec_params = track.codec_params.clone();
    let sample_rate = codec_params.sample_rate.unwrap_or(48_000);

    let mut decoder = symphonia::default::get_codecs()
        .make(&codec_params, &DecoderOptions::default())
        .map_err(|e| format!("Codec init error: {e}"))?;

    let mut left = Vec::new();
    let mut right = Vec::new();
    let mut sample_buf: Option<SampleBuffer<f32>> = None;
    let mut layout = None;
    let mut stereo_fold = None;

    loop {
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(SymphoniaError::IoError(ref e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => {
                break;
            }
            Err(SymphoniaError::ResetRequired) => {
                decoder.reset();
                continue;
            }
            Err(_) => break,
        };

        if packet.track_id() != track_id {
            continue;
        }

        match decoder.decode(&packet) {
            Ok(decoded) => {
                let spec = *decoded.spec();
                let ch = spec.channels.count();
                if ch == 0 || layout.is_some_and(|previous: Channels| {
                    previous != spec.channels && (previous.count() > 2 || ch > 2)
                }) {
                    return Err(SURROUND_LAYOUT_ERROR.into());
                }
                if ch > 2 && stereo_fold.is_none() {
                    let mask = if is_wave {
                        wave_layout.filter(|mask| *mask == spec.channels).ok_or(SURROUND_LAYOUT_ERROR)?
                    } else if codec_params.codec == CODEC_TYPE_FLAC {
                        let metadata = format.metadata();
                        let tags = metadata.current().map_or(&[][..], |revision| revision.tags());
                        flac_speaker_mask(tags)?.unwrap_or(spec.channels)
                    } else if codec_params.codec == CODEC_TYPE_VORBIS && ch == 6 {
                        // Symphonia's Vorbis decoder explicitly reorders 5.1
                        // from Vorbis order to ascending speaker bits.
                        let standard = Channels::from_bits(0x3f).ok_or(SURROUND_LAYOUT_ERROR)?;
                        if spec.channels != standard { return Err(SURROUND_LAYOUT_ERROR.into()); }
                        standard
                    } else if let Some(mask) = caf_layout.filter(|mask| *mask == spec.channels) {
                        mask
                    } else {
                        // Some container readers infer a nominal layout by
                        // count. Don't reinterpret unidentified channels.
                        return Err(SURROUND_LAYOUT_ERROR.into());
                    };
                    if mask.count() != ch { return Err(SURROUND_LAYOUT_ERROR.into()); }
                    stereo_fold = Some(StereoFold::new(mask)?);
                }
                layout = Some(spec.channels);
                let frames = if probe { decoded.frames().min(1) } else { decoded.frames() };
                let buf = sample_buf.get_or_insert_with(|| SampleBuffer::<f32>::new(decoded.capacity() as u64, spec));
                if buf.capacity() < decoded.frames() * ch {
                    *buf = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
                }
                buf.copy_interleaved_ref(decoded);
                for frame in buf.samples().chunks_exact(ch).take(frames) {
                    let (l, r) = if let Some(fold) = &stereo_fold { fold.frame(frame) }
                        else { (frame[0], frame.get(1).copied().unwrap_or(frame[0])) };
                    left.push(l);
                    right.push(r);
                }
                if probe && frames > 0 { break; }
            }
            Err(SymphoniaError::DecodeError(_)) => continue,
            Err(_) => break,
        }
    }

    if left.is_empty() {
        return Err("Audio stream contained zero decoded frames".to_string());
    }

    let duration_seconds = left.len() as f64 / sample_rate as f64;
    Ok(DecodedAudio {
        sample_rate,
        left,
        right,
        duration_seconds,
    })
}

pub fn resample_stereo(
    left: &[f32],
    right: &[f32],
    src_sr: u32,
    dst_sr: u32,
) -> Result<(Vec<f32>, Vec<f32>), String> {
    if left.len() != right.len() || src_sr == 0 || dst_sr == 0 {
        return Err("Stereo conversion requires equal channel lengths and nonzero sample rates.".into());
    }
    if src_sr == dst_sr || left.is_empty() {
        return Ok((left.to_vec(), right.to_vec()));
    }
    if left.len() < 2048 {
        return Ok(linear_resample_stereo(left, right, src_sr, dst_sr));
    }

    // Keep the same 512-frame FFT target, but process whole FFT units. This
    // makes the final zero-padding and the filter's output delay explicit.
    let mut resampler = FftFixedInOut::<f32>::new(src_sr as usize, dst_sr as usize, 512, 2)
        .map_err(|e| format!("Resampler init error: {e}"))?;
    let expected_len = (left.len() as u64 * u64::from(dst_sr)).div_ceil(u64::from(src_sr)) as usize;
    let input_frames = resampler.input_frames_next();
    let output_frames = resampler.output_frames_next();
    let delay = resampler.output_delay();
    let mut scratch = resampler.output_buffer_allocate(true);
    let mut out_l = Vec::with_capacity(expected_len);
    let mut out_r = Vec::with_capacity(expected_len);

    // Include the delayed tail even when the file ends on a full input block.
    for block in 0..(expected_len + delay).div_ceil(output_frames) {
        let start = (block * input_frames).min(left.len());
        let end = (start + input_frames).min(left.len());
        let channels = [&left[start..end], &right[start..end]];
        if end - start == input_frames {
            resampler.process_into_buffer(&channels, &mut scratch, None)
        } else {
            let partial = (start < end).then_some(&channels[..]);
            resampler.process_partial_into_buffer(partial, &mut scratch, None)
        }
        .map_err(|e| format!("Resampler process error: {e}"))?;

        let skip = if block == 0 { delay } else { 0 };
        let limit = output_frames.min(skip + expected_len - out_l.len());
        out_l.extend_from_slice(&scratch[0][skip..limit]);
        out_r.extend_from_slice(&scratch[1][skip..limit]);
    }
    Ok((out_l, out_r))
}

fn linear_resample_stereo(left: &[f32], right: &[f32], src_sr: u32, dst_sr: u32) -> (Vec<f32>, Vec<f32>) {
    let ratio = src_sr as f64 / dst_sr as f64;
    let out_len = ((left.len() as f64) / ratio).round().max(1.0) as usize;
    let mut out_l = Vec::with_capacity(out_len);
    let mut out_r = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let src_pos = i as f64 * ratio;
        let idx = src_pos.floor() as usize;
        let frac = (src_pos - idx as f64) as f32;
        let idx_next = (idx + 1).min(left.len().saturating_sub(1));
        let idx_clamped = idx.min(left.len().saturating_sub(1));
        out_l.push(left[idx_clamped] * (1.0 - frac) + left[idx_next] * frac);
        out_r.push(right[idx_clamped] * (1.0 - frac) + right[idx_next] * frac);
    }
    (out_l, out_r)
}

/// Computes normalized waveform peaks `[0.01..=1.0]` and normalized onset transient positions `[0.0..=1.0]`.
pub fn compute_peaks_and_transients(
    left: &[f32],
    right: &[f32],
    bucket_count: usize,
) -> (Vec<f32>, Vec<f64>) {
    let len = left.len().min(right.len());
    if len == 0 || bucket_count == 0 {
        return (vec![0.02; bucket_count.max(1)], Vec::new());
    }

    let count = bucket_count.min(len).max(16);
    let mut peaks = Vec::with_capacity(count);
    let step = len as f64 / count as f64;

    for i in 0..count {
        let s = (i as f64 * step) as usize;
        let e = (((i + 1) as f64 * step) as usize).max(s + 1).min(len);
        let mut max_amp = 0.0_f32;
        for idx in s..e {
            let amp = left[idx].abs().max(right[idx].abs());
            if amp > max_amp {
                max_amp = amp;
            }
        }
        peaks.push(max_amp.clamp(0.008, 1.0));
    }

    let mut transients = Vec::new();
    let mean: f32 = peaks.iter().sum::<f32>() / peaks.len().max(1) as f32;
    let mut last_t = -1.0_f64;
    for i in 1..peaks.len().saturating_sub(1) {
        let diff = peaks[i] - peaks[i - 1];
        let t = i as f64 / peaks.len() as f64;
        if diff > (mean * 0.42).max(0.08)
            && peaks[i] >= peaks[i + 1]
            && peaks[i] > 0.14
            && (last_t < 0.0 || t - last_t > 0.035)
        {
            transients.push((t * 1000.0).round() / 1000.0);
            last_t = t;
        }
    }

    (peaks, transients)
}

/// Extracts signed `(min, max)` envelope + stereo RMS energy across a frame slice `[start_idx..end_idx]`.
/// When zoomed deeper than `len` samples, samples individual audio frames so sub-millisecond cycles stay continuous.
pub fn extract_waveform_detail(
    left: &[f32],
    right: &[f32],
    start_idx: usize,
    end_idx: usize,
    sample_rate: u32,
    buckets: usize,
) -> WaveformDetail {
    let total = left.len().min(right.len());
    let s_bound = start_idx.min(total);
    let e_bound = end_idx.min(total);
    let slice_len = e_bound.saturating_sub(s_bound);
    let count = buckets.clamp(32, 4096);
    let sr = sample_rate.max(8000);

    if slice_len == 0 {
        return WaveformDetail {
            min_peaks: vec![0.0; count],
            max_peaks: vec![0.0; count],
            rms_peaks: vec![0.0; count],
            sample_rate: sr,
            duration_seconds: 0.0,
        };
    }

    let mut min_peaks = Vec::with_capacity(count);
    let mut max_peaks = Vec::with_capacity(count);
    let mut rms_peaks = Vec::with_capacity(count);
    let l_slice = &left[s_bound..e_bound];
    let r_slice = &right[s_bound..e_bound];

    if slice_len <= count {
        // Sub-sample oscilloscope interpolation when zoomed inside short hits
        let max_f = (slice_len.saturating_sub(1)) as f64;
        let denom = (count.saturating_sub(1)).max(1) as f64;
        for i in 0..count {
            let pos = (i as f64 / denom) * max_f;
            let idx0 = (pos.floor() as usize).min(slice_len - 1);
            let idx1 = (idx0 + 1).min(slice_len - 1);
            let frac = (pos - idx0 as f64) as f32;
            let l_val = l_slice[idx0] * (1.0 - frac) + l_slice[idx1] * frac;
            let r_val = r_slice[idx0] * (1.0 - frac) + r_slice[idx1] * frac;
            let dom = if l_val.abs() >= r_val.abs() { l_val } else { r_val }.clamp(-1.0, 1.0);
            let rms = ((l_val * l_val + r_val * r_val) * 0.5).sqrt().clamp(0.0, 1.0);
            min_peaks.push(dom.min(0.0));
            max_peaks.push(dom.max(0.0));
            rms_peaks.push(rms);
        }
    } else {
        let step = slice_len as f64 / count as f64;
        for i in 0..count {
            let s = (i as f64 * step) as usize;
            let e = (((i + 1) as f64 * step) as usize).max(s + 1).min(slice_len);
            let mut min_v = 0.0_f32;
            let mut max_v = 0.0_f32;
            let mut sum_sq = 0.0_f64;
            for idx in s..e {
                let l = l_slice[idx];
                let r = r_slice[idx];
                let dom = if l.abs() >= r.abs() { l } else { r };
                if dom < min_v {
                    min_v = dom;
                }
                if dom > max_v {
                    max_v = dom;
                }
                sum_sq += ((l * l + r * r) * 0.5) as f64;
            }
            let n = (e - s).max(1) as f64;
            let rms = (sum_sq / n).sqrt() as f32;
            min_peaks.push(min_v.clamp(-1.0, 0.0));
            max_peaks.push(max_v.clamp(0.0, 1.0));
            rms_peaks.push(rms.clamp(0.0, 1.0));
        }
    }

    WaveformDetail {
        min_peaks,
        max_peaks,
        rms_peaks,
        sample_rate: sr,
        duration_seconds: slice_len as f64 / sr as f64,
    }
}

pub fn measure_audio_lufs(left: &[f32], right: &[f32], sample_rate: u32) -> f64 {
    let len = left.len().min(right.len());
    if len < 256 {
        return -24.0;
    }
    let Ok(mut meter) = EbuR128::new(2, sample_rate.max(8000), Mode::I) else {
        return -18.0;
    };
    let mut interleaved = Vec::with_capacity(len * 2);
    for i in 0..len {
        interleaved.push(left[i]);
        interleaved.push(right[i]);
    }
    let _ = meter.add_frames_f32(&interleaved);
    let lufs = meter.loudness_global().unwrap_or(-18.0);
    if lufs.is_finite() && lufs > -70.0 {
        (lufs * 10.0).round() / 10.0
    } else {
        -24.0
    }
}

pub fn write_stereo_wav_24(path: &Path, left: &[f32], right: &[f32], sample_rate: u32) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Cannot create WAV dir: {e}"))?;
    }
    let file = File::create(path)
        .map_err(|e| format!("Failed to create WAV {}: {e}", path.display()))?;
    write_stereo_wav_24_to(file, left, right, sample_rate)
}

pub(super) fn write_stereo_wav_24_to(
    file: File,
    left: &[f32],
    right: &[f32],
    sample_rate: u32,
) -> Result<(), String> {
    let mut writer = WavWriter::new(
        std::io::BufWriter::new(file),
        WavSpec {
            channels: 2,
            sample_rate,
            bits_per_sample: 24,
            sample_format: SampleFormat::Int,
        },
    )
    .map_err(|e| format!("Failed to write WAV header: {e}"))?;

    let scale = ((1_i32 << 23) - 1) as f32;
    for (&l, &r) in left.iter().zip(right.iter()) {
        writer
            .write_sample((l.clamp(-1.0, 1.0) * scale).round() as i32)
            .map_err(|e| e.to_string())?;
        writer
            .write_sample((r.clamp(-1.0, 1.0) * scale).round() as i32)
            .map_err(|e| e.to_string())?;
    }
    writer.finalize().map_err(|e| e.to_string())
}

fn sanitize_stem(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('_');
    if trimmed.is_empty() {
        "imported_audio".to_string()
    } else {
        trimmed.chars().take(56).collect()
    }
}

/// Imports a local audio file into `<bundle_dir>/audio/` as 24-bit WAV, writes `.peak`, and analyzes BPM & LUFS.
pub fn import_audio_to_bundle(
    src_path: &Path,
    bundle_dir: &Path,
    target_sr: u32,
) -> Result<ImportedAudioAsset, String> {
    import_audio_to_bundle_with_pcm(src_path, bundle_dir, target_sr).map(|(asset, _)| asset)
}

/// Same as `import_audio_to_bundle`, also returning the resampled `DecodedAudio` so callers can warm the RT cache immediately.
pub fn import_audio_to_bundle_with_pcm(
    src_path: &Path,
    bundle_dir: &Path,
    target_sr: u32,
) -> Result<(ImportedAudioAsset, DecodedAudio), String> {
    let decoded = decode_audio_file(src_path, target_sr)?;
    let raw_title = src_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Imported Audio")
        .to_string();
    static IMPORT_NUMBER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let stem = format!(
        "{}_{}_{}_{}",
        sanitize_stem(&raw_title),
        chrono::Utc::now().format("%Y%m%d%H%M%S%f"), std::process::id(),
        IMPORT_NUMBER.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    );

    let wav_rel = format!("audio/{stem}.wav");
    let peak_rel = format!("peaks/{stem}.peak");
    let wav_abs = bundle_dir.join(&wav_rel);
    let peak_abs = bundle_dir.join(&peak_rel);

    std::fs::create_dir_all(bundle_dir.join("audio"))
        .map_err(|e| format!("Failed to create audio dir: {e}"))?;
    std::fs::create_dir_all(bundle_dir.join("peaks"))
        .map_err(|e| format!("Failed to create peaks dir: {e}"))?;

    write_stereo_wav_24(&wav_abs, &decoded.left, &decoded.right, decoded.sample_rate)?;

    let (peaks, transients) = compute_peaks_and_transients(&decoded.left, &decoded.right, 512);
    let peak_pairs: Vec<(f32, f32)> = peaks.iter().map(|&p| (-p, p)).collect();
    let _ = write_peak_cache(&peak_abs, &peak_pairs);

    let mono: Vec<f32> = decoded
        .left
        .iter()
        .zip(decoded.right.iter())
        .map(|(&l, &r)| (l + r) * 0.5)
        .collect();
    let bpm_res = analyze_pcm_bpm(&mono, decoded.sample_rate as f64);
    let lufs = measure_audio_lufs(&decoded.left, &decoded.right, decoded.sample_rate);

    let asset = ImportedAudioAsset {
        title: raw_title,
        wav_relative_path: wav_rel,
        peak_relative_path: peak_rel,
        sample_rate: decoded.sample_rate,
        bit_depth: 24,
        duration_seconds: decoded.duration_seconds,
        detected_bpm: bpm_res.detected_bpm,
        half_time_bpm: bpm_res.half_time_bpm,
        double_time_bpm: bpm_res.double_time_bpm,
        confidence: bpm_res.confidence,
        detected_key_root: bpm_res.detected_key_root,
        detected_key_scale: bpm_res.detected_key_scale,
        key_confidence: bpm_res.key_confidence,
        alt_key_root: bpm_res.alt_key_root,
        alt_key_scale: bpm_res.alt_key_scale,
        integrated_lufs: lufs,
        peaks,
        transients,
    };
    Ok((asset, decoded))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incomplete_wave_cannot_publish_an_apparently_playable_prefix() {
        let dir = caf_fixture_dir("truncated-wave");
        let wav = dir.join("source.wav");
        let bundle = dir.join("bundle");
        let pcm = vec![[16_384_i16, -8_192_i16]; 4096];
        let complete = speaker_fixture_wav(None, &pcm);
        let end = complete.len();
        // Half a data chunk, and a whole number of frames minus one byte.
        for count in [end / 2, end - 1] {
            for input in [&wav, &dir.join("wrong-extension.bin")] {
                std::fs::write(input, &complete[..count]).unwrap();
                assert_eq!(check_audio_start(input).unwrap_err(), INCOMPLETE_WAV);
                assert_eq!(import_audio_to_bundle(input, &bundle, 48_000).unwrap_err(), INCOMPLETE_WAV);
                assert!(!bundle.exists());
                assert_eq!(std::fs::read(input).unwrap(), complete[..count]);
            }
        }
        // A recorder that has finished with a short take has consistent
        // lengths; it must remain fully importable and is not truncation.
        let finalized = speaker_fixture_wav(None, &pcm[..2048]);
        std::fs::write(&wav, &finalized).unwrap();
        check_audio_start(&wav).unwrap();
        let audio = decode_audio_file(&wav, 0).unwrap();
        assert_eq!(audio.left, vec![0.5;2048]);
        assert_eq!(audio.right, vec![-0.25;2048]);

        let mut misaligned = complete.clone();
        let data_bytes = u32::from_le_bytes(misaligned[40..44].try_into().unwrap());
        misaligned[40..44].copy_from_slice(&(data_bytes - 1).to_le_bytes());
        std::fs::write(&wav, misaligned).unwrap();
        assert_eq!(decode_audio_file(&wav, 0).unwrap_err(), INCOMPLETE_WAV);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn wave_boundary_check_preserves_odd_padding_and_ancillary_metadata() {
        let dir = caf_fixture_dir("wave-chunks");
        let wav = dir.join("odd.wav");
        // A legacy writer might omit the final pad after odd-sized mono
        // audio. Accept when everything declared fits and the samples align.
        let mut mono = b"RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0".to_vec();
        mono.extend(48_000_u32.to_le_bytes());
        mono.extend(48_000_u32.to_le_bytes());
        mono.extend(b"\x01\0\x08\0data\x03\0\0\0\x80\xc0@");
        for add_metadata in [false,true] {
            let mut bytes = mono.clone();
            if add_metadata {
                bytes.splice(12..12, b"JUNK\x03\0\0\0abc\0".iter().copied());
                bytes.extend(b"\0JUNK\x03\0\0\0xyz\0");
            }
            let size = bytes.len() as u32 - 8;
            bytes[4..8].copy_from_slice(&size.to_le_bytes());
            std::fs::write(&wav, bytes).unwrap();
            let audio = decode_audio_file(&wav, 0).unwrap();
            assert_eq!(audio.left, vec![0.,0.5,-0.5]);
            assert_eq!(audio.left, audio.right);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn mixed_rate_wav_preserves_transient_positions_and_the_end_of_the_clip() {
        let file = std::env::temp_dir().join(format!("monolith-src-{}.wav", std::process::id()));
        for (src, dst, frames, expected) in [
            (44_100, 48_000, 44_100, 48_000), // exact duration
            (44_100, 48_000, 4_096, 4_459),   // partial FFT block
            (48_000, 44_100, 4_096, 3_764),
            (96_000, 48_000, 4_096, 2_048),   // full FFT blocks
        ] {
            let mut left = vec![0.0; frames];
            let mut right = vec![0.0; frames];
            left[96] = 0.75;
            right[frames - 48] = -0.75;
            write_stereo_wav_24(&file, &left, &right, src).unwrap();
            let audio = decode_audio_file(&file, dst).unwrap();
            std::fs::remove_file(&file).unwrap();
            for (channel, at) in [(&audio.left, 96), (&audio.right, frames - 48)] {
                let (peak_at, peak) = channel.iter().enumerate()
                    .max_by(|(_, a), (_, b)| a.abs().total_cmp(&b.abs())).unwrap();
                let position = (at as f64 * dst as f64 / src as f64).round() as usize;
                assert!(peak.abs() > 0.2, "{src} to {dst}: transient lost at {at}");
                assert!(peak_at.abs_diff(position) <= 1,
                    "{src} to {dst}: expected peak at {position}, got {peak_at}");
                assert_eq!(channel.len(), expected, "{src} to {dst}: duration changed");
            }
        }
    }

    #[test]
    fn mixed_rate_import_and_bundle_reopen_keep_one_second_and_the_tail() {
        let dir = std::env::temp_dir().join(format!("monolith-rate-bundle-{}", std::process::id()));
        let src = dir.join("source.wav");
        let bundle = dir.join("session");
        let mut left = vec![0.0; 44_100];
        let mut right = left.clone();
        left[96] = 0.75;
        right[44_052] = -0.75;
        write_stereo_wav_24(&src, &left, &right, 44_100).unwrap();
        let (asset, cached) = import_audio_to_bundle_with_pcm(&src, &bundle, 48_000).unwrap();
        let reopened = decode_audio_file(&bundle.join(&asset.wav_relative_path), 48_000).unwrap();
        assert_eq!(asset.duration_seconds, 1.0);
        assert_eq!(cached.left.len(), 48_000);
        assert_eq!(reopened.right.len(), 48_000);
        assert!(bundle.join(&asset.peak_relative_path).is_file());
        assert!(reopened.left[103..=105].iter().any(|&v| v > 0.2));
        assert!(reopened.right[47_947..=47_949].iter().any(|&v| v < -0.2));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn proven_vorbis_and_caf_pcm_orders_do_not_guess() {
        let dir = std::env::temp_dir().join(format!("monolith-confirmed-surround-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let ogg = dir.join("markers.ogg");
        std::fs::write(&ogg, include_bytes!("../../tests/fixtures/surround-markers-5.1.ogg")).unwrap();
        let v = decode_audio_file(&ogg, 0).unwrap();
        let weights = [(1.0,0.0),(0.0,1.0),(0.70710677,0.70710677),(0.0,0.0),(0.70710677,0.0),(0.0,0.70710677)];
        for (ch, (left, right)) in weights.into_iter().enumerate() {
            let range = ch*4096+1000..ch*4096+3000;
            for (out, weight) in [(&v.left,left),(&v.right,right)] {
                let peak = out[range.clone()].iter().copied().map(f32::abs).fold(0., f32::max);
                assert!((peak - 0.5493 * weight / (1. + 2. * std::f32::consts::FRAC_1_SQRT_2)).abs() < 0.035, "channel {ch}: {peak}");
            }
        }

        // CAF channel bitmap and MPEG 5.1 A both describe this actual PCM
        // order. The identical layout-free asset must not be guessed.
        let caf = dir.join("markers.caf");
        let build = |label: Option<(u32,u32)>| {
            let mut bytes = b"caff\x00\x01\x00\x00".to_vec();
            let mut chunk = |kind: &[u8;4], data: &[u8]| {
                bytes.extend(kind);
                bytes.extend((data.len() as u64).to_be_bytes());
                bytes.extend(data);
            };
            let mut desc = 48000_f64.to_be_bytes().to_vec();
            desc.extend(b"lpcm");
            for field in [2_u32, 12, 1, 6, 16] { desc.extend(field.to_be_bytes()); }
            chunk(b"desc", &desc);
            if let Some((tag, bitmap)) = label {
                let chan = [tag, bitmap, 0].into_iter().flat_map(u32::to_be_bytes).collect::<Vec<_>>();
                chunk(b"chan", &chan);
            }
            let mut data = vec![0;4];
            for row in 0..6 {
                for ch in 0..6 {
                    data.extend(if row == ch { 16384_i16 } else { 0 }.to_le_bytes());
                }
            }
            chunk(b"data",&data);
            bytes
        };
        for label in [(0x0079_0006,0),(0x0001_0000,0x3f)] {
            std::fs::write(&caf, build(Some(label))).unwrap();
            check_audio_start(&caf).unwrap();
            let d = decode_audio_file(&caf, 0).unwrap();
            for (i,(l,r)) in weights.into_iter().enumerate() {
                let gain = 0.5 / (1. + 2. * std::f32::consts::FRAC_1_SQRT_2);
                close_stereo(&d, i, (l*gain,r*gain));
            }
        }
        let normal = build(Some((0x0001_0000, 0x3f)));
        let data = normal.windows(4).position(|w| w == b"data").unwrap();
        let mut finite = normal.clone();
        finite.extend(b"free");
        finite.extend(3_u64.to_be_bytes());
        finite.extend([0; 3]);
        let mut eof = normal.clone();
        eof[data+4..data+12].copy_from_slice(&(-1_i64).to_be_bytes());
        for bytes in [normal.clone(), finite, eof] {
            std::fs::write(&caf, bytes).unwrap();
            let decoded = decode_audio_file(&caf, 0).unwrap();
            assert_eq!(decoded.left.len(), 6);
            for (i, (l, r)) in weights.into_iter().enumerate() {
                let gain = 0.5 / (1. + 2. * std::f32::consts::FRAC_1_SQRT_2);
                close_stereo(&decoded, i, (l*gain, r*gain));
            }
        }
        let mut width = normal.clone();
        width[36..40].copy_from_slice(&8_u32.to_be_bytes());
        let mut count = width.clone();
        count[44..48].copy_from_slice(&4_u32.to_be_bytes());
        let mut incomplete = normal.clone();
        incomplete.pop();
        for tag in [0x007a_0006_u32, 0x0001_0000] {
            let mut trailing = normal.clone();
            trailing.extend(b"chan");
            trailing.extend(12_u64.to_be_bytes());
            trailing.extend(tag.to_be_bytes());
            trailing.extend(0x3f_u32.to_be_bytes());
            trailing.extend(0_u32.to_be_bytes());
            std::fs::write(&caf, trailing).unwrap();
            assert_eq!(decode_audio_file(&caf, 0).unwrap_err(), SURROUND_LAYOUT_ERROR);
        }
        for bytes in [width, count, incomplete] {
            std::fs::write(&caf, bytes).unwrap();
            assert_eq!(check_audio_start(&caf).unwrap_err(), SURROUND_LAYOUT_ERROR);
        }
        std::fs::write(&caf, build(Some((0x0001_0000, 0x03)))).unwrap();
        assert_eq!(check_audio_start(&caf).unwrap_err(), SURROUND_LAYOUT_ERROR);
        std::fs::write(&caf, build(None)).unwrap();
        assert_eq!(check_audio_start(&caf).unwrap_err(), SURROUND_LAYOUT_ERROR);
        assert_eq!(decode_audio_file(&caf, 0).unwrap_err(), SURROUND_LAYOUT_ERROR);
        std::fs::write(&caf, b"caff").unwrap();
        let error = check_audio_start(&caf).unwrap_err();
        assert!(error.starts_with("Could not decode CAF audio") &&
            error.ends_with("Export it as stereo WAV and try again.") &&
            !error.contains("..") && !error.contains("AIFF"), "{error}");
        std::fs::remove_dir_all(dir).unwrap();
    }

    const MARKERS: [usize; 6] = [31, 63, 95, 127, 159, 191];
    const SURROUND_FLAC: &[u8] = include_bytes!("../../tests/fixtures/surround-markers-5.1.flac");

    fn speaker_fixture_wav<const N: usize>(mask: Option<u32>, frames: &[[i16; N]]) -> Vec<u8> {
        let mut body = b"WAVEfmt ".to_vec();
        body.extend_from_slice(&(if mask.is_some() { 40_u32 } else { 16 }).to_le_bytes());
        let block = N as u16 * 2;
        for bytes in [&(if mask.is_some() { 0xfffe_u16 } else { 1 }).to_le_bytes(), &(N as u16).to_le_bytes()] {
            body.extend_from_slice(bytes);
        }
        body.extend_from_slice(&48_000_u32.to_le_bytes());
        body.extend_from_slice(&(48_000 * u32::from(block)).to_le_bytes());
        body.extend_from_slice(&block.to_le_bytes());
        body.extend_from_slice(&16_u16.to_le_bytes());
        if let Some(mask) = mask {
            body.extend_from_slice(&[22, 0, 16, 0]);
            body.extend_from_slice(&mask.to_le_bytes());
            body.extend_from_slice(&[1, 0, 0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71]);
        }
        body.extend_from_slice(b"data");
        body.extend_from_slice(&(frames.len() as u32 * u32::from(block)).to_le_bytes());
        for input in frames.iter().flatten() { body.extend_from_slice(&input.to_le_bytes()); }
        let mut wav = b"RIFF".to_vec();
        wav.extend_from_slice(&(body.len() as u32).to_le_bytes());
        wav.extend(body);
        wav
    }

    fn marked_frames<const N: usize>() -> Vec<[i16; N]> {
        let mut frames = vec![[0; N]; 512];
        for (channel, frame) in MARKERS.into_iter().take(N).enumerate() {
            frames[frame][channel] = if channel % 2 == 0 { 16_384 } else { -16_384 };
        }
        frames[255] = [i16::MAX; N];
        frames[319] = [i16::MIN; N];
        frames
    }

    fn with_flac_channel_tag(raw: &[u8], field: &[u8]) -> Vec<u8> {
        // The fixture consists of one STREAMINFO block followed by lossless
        // 16-bit PCM markers. Add an RFC 9639 Vorbis comment before the frames.
        let mut file = raw[..42].to_vec();
        file[4] &= 0x7f;
        let size = 12_u32 + field.len() as u32;
        file.extend_from_slice(&[0x84, (size >> 16) as u8, (size >> 8) as u8, size as u8]);
        file.extend_from_slice(&0_u32.to_le_bytes()); // Empty vendor string.
        file.extend_from_slice(&1_u32.to_le_bytes());
        file.extend_from_slice(&(field.len() as u32).to_le_bytes());
        file.extend_from_slice(field);
        file.extend_from_slice(&raw[42..]);
        file
    }

    fn close_stereo(audio: &DecodedAudio, frame: usize, expected: (f32, f32)) {
        let actual = (audio.left[frame], audio.right[frame]);
        assert!((actual.0 - expected.0).abs() < 0.000_002 && (actual.1 - expected.1).abs() < 0.000_002,
            "frame {frame}: expected {expected:?}, got {actual:?}");
    }

    #[test]
    fn imported_surround_wav_and_flac_agree_in_saved_and_cached_audio() {
        let dir = caf_fixture_dir("surround-5_1");
        let wav = speaker_fixture_wav(Some(0x3f), &marked_frames::<6>());
        for (file, input) in [("speakers.wav", wav.as_slice()), ("speakers.flac", SURROUND_FLAC)] {
            let source = dir.join(file);
            std::fs::write(&source, input).unwrap();
            check_audio_start(&source).unwrap();
            let (asset, cache) = import_audio_to_bundle_with_pcm(&source, &dir.join("bundle"), 48_000).unwrap();
            let saved = decode_audio_file(&dir.join("bundle").join(asset.wav_relative_path), 48_000).unwrap();
            let side = std::f32::consts::FRAC_1_SQRT_2;
            let front = 0.5 / (1. + 2. * side);
            let fold = front * side;
            for output in [&cache, &saved] {
                assert_eq!((output.sample_rate, output.left.len()), (48_000, 512));
                assert_eq!(output.duration_seconds, 512. / 48_000.);
                for (frame, expected) in MARKERS.into_iter().zip([
                    (front, 0.), (0., -front), (fold, fold), (0., 0.), (fold, 0.), (0., -fold),
                ]) { close_stereo(output, frame, expected); }
                close_stereo(output, 255, (32767. / 32768., 32767. / 32768.));
                close_stereo(output, 319, (-1., -1.));
                assert!(output.left.iter().chain(&output.right).all(|v| v.abs() <= 1.));
            }
            assert_eq!(std::fs::read(&source).unwrap(), input);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn labelled_surround_does_not_confuse_quad_back_left_and_lcr_center() {
        let dir = caf_fixture_dir("surround-masks");
        let quad = dir.join("quad.wav");
        let lcr = dir.join("lcr.wav");
        std::fs::write(&quad, speaker_fixture_wav(Some(0x33), &marked_frames::<4>())).unwrap();
        std::fs::write(&lcr, speaker_fixture_wav(Some(0x07), &marked_frames::<3>())).unwrap();
        let side = std::f32::consts::FRAC_1_SQRT_2;
        let level = 0.5 * side / (1. + side);
        close_stereo(&decode_audio_file(&quad, 0).unwrap(), MARKERS[2], (level, 0.));
        close_stereo(&decode_audio_file(&lcr, 0).unwrap(), MARKERS[2], (level, level));
        let flac = dir.join("custom.flac");
        let data = with_flac_channel_tag(SURROUND_FLAC, b"waveformatextensible_channel_mask=0X70B");
        std::fs::write(&flac, data).unwrap();
        let custom = decode_audio_file(&flac, 0).unwrap();
        close_stereo(&custom, MARKERS[2], (0., 0.)); // This mask puts LFE there, not front center.
        let fold = 0.5 * side / (1. + 2. * side);
        close_stereo(&custom, MARKERS[3], (-fold, -fold)); // Declared rear center.
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn unlabelled_or_unsupported_surround_leaves_no_managed_audio_and_mono_stereo_are_unchanged() {
        let dir = caf_fixture_dir("surround-unsupported");
        let wave = dir.join("source.wav");
        let target = dir.join("bundle");
        let quad = marked_frames::<4>();
        let mut ambisonic = speaker_fixture_wav(Some(0x33), &quad);
        ambisonic[48..52].copy_from_slice(&[0x21, 0x07, 0xd3, 0x11]); // B-format subformat GUID.
        for bytes in [speaker_fixture_wav(None, &quad), speaker_fixture_wav(Some(0), &quad),
            speaker_fixture_wav(Some(0x07), &quad), speaker_fixture_wav(Some(0x813), &quad), ambisonic] {
            std::fs::write(&wave, &bytes).unwrap();
            assert!(import_audio_to_bundle(&wave, &target, 48_000).unwrap_err().contains("stereo WAV"));
            assert!(!target.exists());
            assert_eq!(std::fs::read(&wave).unwrap(), bytes);
        }
        let flac = dir.join("bad-mask.flac");
        let data = with_flac_channel_tag(SURROUND_FLAC, b"WAVEFORMATEXTENSIBLE_CHANNEL_MASK=0x7");
        std::fs::write(&flac, data).unwrap();
        assert!(import_audio_to_bundle(&flac, &target, 48_000).unwrap_err().contains("stereo WAV"));
        assert!(!target.exists());
        std::fs::write(&wave, speaker_fixture_wav(None, &marked_frames::<1>())).unwrap();
        let mono = decode_audio_file(&wave, 0).unwrap();
        assert_eq!(mono.left, mono.right);
        assert_eq!(mono.left[MARKERS[0]], 0.5);
        std::fs::write(&wave, speaker_fixture_wav(None, &marked_frames::<2>())).unwrap();
        let stereo = decode_audio_file(&wave, 0).unwrap();
        assert_eq!((stereo.left[MARKERS[0]], stereo.right[MARKERS[0]]), (0.5, 0.));
        assert_eq!((stereo.left[MARKERS[1]], stereo.right[MARKERS[1]]), (0., -0.5));
        std::fs::remove_dir_all(dir).unwrap();
    }

    // CAF stores its chunk sizes and audio description in big-endian order.
    fn pcm24_caf(encoding: &[u8; 4], frames: &[(i32, i32)]) -> Vec<u8> {
        let mut file = b"caff\0\x01\0\0desc".to_vec();
        file.extend_from_slice(&32_u64.to_be_bytes());
        file.extend_from_slice(&44_100.0_f64.to_be_bytes());
        file.extend_from_slice(encoding);
        for value in [0_u32, 6, 1, 2, 24] {
            file.extend_from_slice(&value.to_be_bytes());
        }
        file.extend_from_slice(b"data");
        file.extend_from_slice(&(4 + 6 * frames.len() as u64).to_be_bytes());
        file.extend_from_slice(&[0; 4]); // No audio edits.
        for &(left, right) in frames {
            file.extend_from_slice(&left.to_be_bytes()[1..]);
            file.extend_from_slice(&right.to_be_bytes()[1..]);
        }
        file
    }

    fn caf_fixture_dir(case: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("monolith-caf-{case}-{}-{}",
            std::process::id(), chrono::Utc::now().timestamp_nanos_opt().unwrap()));
        std::fs::create_dir(&dir).unwrap();
        dir
    }

    #[test]
    fn eof_sized_stereo_caf_matches_finite_stereo_caf() {
        let dir = caf_fixture_dir("eof-stereo");
        let path = dir.join("stereo.caf");
        let finite = pcm24_caf(b"lpcm", &[(5_242_880, -2_097_152), (0, 1_048_576)]);
        std::fs::write(&path, &finite).unwrap();
        let expected = decode_audio_file(&path, 0).unwrap();
        assert_eq!(expected.left.len(), 2);
        let data = finite.windows(4).position(|w| w == b"data").unwrap();
        let layout_chunk = |tag: u32, labels: &[u32]| {
            let mut chunk = b"chan".to_vec();
            chunk.extend((12 + 20 * labels.len() as u64).to_be_bytes());
            chunk.extend(tag.to_be_bytes());
            chunk.extend(0_u32.to_be_bytes());
            chunk.extend((labels.len() as u32).to_be_bytes());
            for label in labels {
                chunk.extend(label.to_be_bytes());
                chunk.extend([0; 16]);
            }
            chunk
        };
        let stereo = layout_chunk(0x0065_0002, &[]);
        let headphones = layout_chunk(0x0066_0002, &[]);
        let descriptions = layout_chunk(0, &[1, 2]);
        let mut odd_free = stereo.clone();
        odd_free.extend(b"free");
        odd_free.extend(3_u64.to_be_bytes());
        odd_free.extend([0; 3]);
        for metadata in [vec![], stereo.clone(), headphones.clone(), descriptions, odd_free] {
            for to_eof in [false, true] {
                let mut bytes = finite.clone();
                if to_eof {
                    bytes[data+4..data+12].copy_from_slice(&(-1_i64).to_be_bytes());
                }
                bytes.splice(data..data, metadata.clone());
                std::fs::write(&path, bytes).unwrap();
                let decoded = decode_audio_file(&path, 0).unwrap();
                assert_eq!(decoded.left, expected.left);
                assert_eq!(decoded.right, expected.right);
            }
        }
        let mut duplicate = stereo;
        duplicate.extend(headphones);
        for metadata in [duplicate, layout_chunk(0, &[1, 1]), layout_chunk(0x0065_0001, &[])] {
            let mut bytes = finite.clone();
            bytes[data+4..data+12].copy_from_slice(&(-1_i64).to_be_bytes());
            bytes.splice(data..data, metadata);
            std::fs::write(&path, bytes).unwrap();
            let error = decode_audio_file(&path, 0).unwrap_err();
            assert!(error.ends_with("Export it as stereo WAV and try again."), "{error}");
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn imports_logic_pcm_caf_into_wav_without_shifting_or_swapping_channels() {
        let dir = caf_fixture_dir("pcm");
        let input = dir.join("Stereo Loops.CAF");
        let mut frames = vec![(0, 0); 4410];
        frames[96].0 = 1 << 22;
        frames[4362].1 = -(1 << 21);
        std::fs::write(&input, pcm24_caf(b"lpcm", &frames)).unwrap();
        check_audio_start(&input).unwrap();
        let bundle = dir.join("project.mono");
        let (asset, cached) = import_audio_to_bundle_with_pcm(&input, &bundle, 48_000).unwrap();
        assert_eq!((asset.sample_rate, asset.bit_depth), (48_000, 24));
        assert_eq!(asset.duration_seconds, 0.1);
        assert_eq!(cached.left.len(), 4800);
        assert!(asset.wav_relative_path.ends_with(".wav"));
        assert!(bundle.join(&asset.peak_relative_path).is_file());
        let wave = decode_audio_file(&bundle.join(&asset.wav_relative_path), 48_000).unwrap();
        assert_eq!(wave.left.len(), 4800);
        assert_eq!(wave.right.len(), 4800);
        for (channel, at, polarity) in [(&wave.left, 96, 1.0), (&wave.right, 4362, -1.0)] {
            let (peak_at, peak) = channel.iter().enumerate()
                .max_by(|(_, a), (_, b)| a.abs().total_cmp(&b.abs())).unwrap();
            let position = (at as f64 * 48_000.0 / 44_100.0).round() as usize;
            assert!(peak_at.abs_diff(position) <= 1, "expected sample {position}, got {peak_at}");
            assert!(peak * polarity > 0.15);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn decodes_logic_caf_alac_with_native_cookie_losslessly() {
        // Original 220 frames of stereo 24-bit 44.1 kHz impulse PCM, encoded
        // losslessly with an unwrapped 24-byte ALACSpecificConfig in CAF.
        let dir = caf_fixture_dir("alac");
        let input = dir.join("stereo.caf");
        std::fs::write(&input, include_bytes!("../../tests/fixtures/caf-alac-stereo.caf")).unwrap();
        check_audio_start(&input).unwrap();
        let audio = decode_audio_file(&input, 44_100).unwrap();
        assert_eq!(audio.sample_rate, 44_100);
        assert_eq!(audio.left.len(), 220);
        assert_eq!(audio.right.len(), 220);
        assert_eq!(audio.left[44], 0.5);
        assert_eq!(audio.right[176], -0.25);
        assert_eq!(audio.left.iter().filter(|&&x| x != 0.0).count(), 1);
        assert_eq!(audio.right.iter().filter(|&&x| x != 0.0).count(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn unsupported_or_truncated_caf_fails_with_a_conversion_hint() {
        let dir = caf_fixture_dir("unsupported");
        let input = dir.join("loop.caf");
        let unsupported = pcm24_caf(b"zzzz", &[(0, 0)]);
        for bytes in [unsupported.as_slice(), b"caff\0\x01\0\0desc"] {
            std::fs::write(&input, bytes).unwrap();
            let bundle = dir.join("project.mono");
            let failure = import_audio_to_bundle(&input, &bundle, 48_000).unwrap_err();
            assert!(failure.contains("CAF audio") && failure.ends_with("Export it as stereo WAV and try again.") && !failure.contains(".."), "{failure}");
            assert!(!bundle.exists());
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn decodes_logic_aiff_pcm() {
        // Mono 16-bit big-endian PCM, 44100 Hz, four signed samples.
        let file = std::env::temp_dir().join(format!("monolith-aiff-{}.aif", std::process::id()));
        let mut aiff = b"FORM\0\0\0\x36AIFFCOMM\0\0\0\x12\0\x01\0\0\0\x04\0\x10".to_vec();
        aiff.extend_from_slice(&[0x40, 0x0e, 0xac, 0x44, 0, 0, 0, 0, 0, 0]);
        aiff.extend_from_slice(b"SSND\0\0\0\x10\0\0\0\0\0\0\0\0");
        aiff.extend_from_slice(&[0, 0, 0x40, 0, 0xc0, 0, 0, 0]);
        std::fs::write(&file, aiff).unwrap();
        let pcm = decode_audio_file(&file, 44100).unwrap();
        std::fs::remove_file(file).unwrap();
        assert_eq!(pcm.sample_rate, 44100);
        assert_eq!(pcm.left.len(), 4);
        assert!(pcm.left[1] > 0.49 && pcm.left[2] < -0.49);
    }

    #[test]
    fn waveform_detail_preserves_signed_lobes_and_rms() {
        let sr = 48_000;
        let len = 4800;
        let mut left = Vec::with_capacity(len);
        let mut right = Vec::with_capacity(len);
        for i in 0..len {
            let phase = (i as f32 / sr as f32) * std::f32::consts::TAU * 220.0;
            // Asymmetric wave (+0.8 / -0.4) to verify positive and negative envelopes are distinct
            let sample = if phase.sin() >= 0.0 {
                phase.sin() * 0.8
            } else {
                phase.sin() * 0.4
            };
            left.push(sample);
            right.push(sample);
        }

        let detail = extract_waveform_detail(&left, &right, 0, len, sr, 128);
        assert_eq!(detail.min_peaks.len(), 128);
        assert_eq!(detail.max_peaks.len(), 128);
        assert_eq!(detail.rms_peaks.len(), 128);
        let peak_pos = detail.max_peaks.iter().copied().fold(0.0_f32, f32::max);
        let peak_neg = detail.min_peaks.iter().copied().fold(0.0_f32, f32::min);
        assert!(peak_pos > 0.7 && peak_neg < -0.35 && peak_neg > -0.5);
        assert!(detail.rms_peaks.iter().all(|&r| r <= peak_pos + 0.01));

        // Sub-sample zoomed slice (length < requested buckets)
        let zoomed = extract_waveform_detail(&left, &right, 100, 140, sr, 256);
        assert_eq!(zoomed.max_peaks.len(), 256);
        assert!((zoomed.duration_seconds - 40.0 / sr as f64).abs() < 1e-6);
    }
}
