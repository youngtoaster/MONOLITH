//! Use the same fixed frames and STREAMINFO as flacenc's whole-stream path,
//! retaining only the current frame. Patch the header after the final MD5.
use super::{ExportJob, Gain, Pcm};
use flacenc::bitsink::ByteSink;
use flacenc::component::{BitRepr, Stream};
use flacenc::error::Verify;
use flacenc::source::{Context, Fill, FrameBuf};
use std::io::{BufWriter, Seek, SeekFrom, Write};
use std::path::Path;

fn failed(error: impl std::fmt::Debug) -> String {
    format!("Could not encode FLAC: {error:?}")
}

pub(super) fn write_flac_24(
    path: &Path,
    pcm: &mut Pcm,
    sample_rate: u32,
    gain: Gain,
    job: &ExportJob,
) -> Result<(), String> {
    let config = flacenc::config::Encoder::default()
        .into_verified()
        .map_err(failed)?;
    let mut stream = Stream::new(sample_rate as usize, 2, 24).map_err(failed)?;
    let block = config.block_size;
    stream
        .stream_info_mut()
        .set_block_sizes(block, block)
        .map_err(failed)?;
    let mut context = Context::new(24, 2);
    let mut source = FrameBuf::with_size(2, block).map_err(failed)?;
    let mut samples = Vec::with_capacity(block * 2);
    let mut sink = ByteSink::new();
    let mut out = BufWriter::new(std::fs::File::create_new(path).map_err(failed)?);
    let header_len = stream.count_bits() / 8;
    out.seek(SeekFrom::Start(header_len as u64))
        .map_err(failed)?;
    let mut frame_number = 0;
    let scale = ((1_i32 << 23) - 1) as f32;
    pcm.read_chunks(block, |data| {
        job.check()?;
        samples.clear();
        samples.extend(
            data.iter()
                .map(|&s| (gain.apply(s).clamp(-1.0, 1.0) * scale).round() as i32),
        );
        source.fill_interleaved(&samples).map_err(failed)?;
        context.fill_interleaved(&samples).map_err(failed)?;
        let frame =
            flacenc::encode_fixed_size_frame(&config, &source, frame_number, stream.stream_info())
                .map_err(failed)?;
        stream.stream_info_mut().update_frame_info(&frame);
        sink.clear();
        frame.write(&mut sink).map_err(failed)?;
        out.write_all(sink.as_slice()).map_err(failed)?;
        frame_number += 1;
        Ok(())
    })?;
    stream
        .stream_info_mut()
        .set_md5_digest(&context.md5_digest());
    stream
        .stream_info_mut()
        .set_total_samples(context.total_samples());
    sink.clear();
    stream.write(&mut sink).map_err(failed)?;
    if sink.as_slice().len() != header_len {
        return Err("FLAC header size changed during export.".into());
    }
    out.rewind().map_err(failed)?;
    out.write_all(sink.as_slice()).map_err(failed)?;
    out.flush().map_err(failed)
}
