//! Packed little-endian binary telemetry frame sent at 60Hz over a Tauri v2
//! `Channel<InvokeResponseBody>` using `InvokeResponseBody::Raw`.
//!
//! Layout (exact byte offsets, decoded via `DataView` on the frontend):
//! - [0..4]    u32  magic ("MNLT" = 0x544C4E4D)
//! - [4..8]    u32  version (2)
//! - [8..16]   f64  playhead_beats
//! - [16..24]  f64  playhead_seconds
//! - [24..28]  u32  flags (bit0=playing, bit1=recording, bit2=loop, bit3=mono, bit4=ref_b, bit5=low_latency, bit6=counting_in)
//! - [28..32]  f32  dsp_cpu_percent
//! - [32..36]  f32  master_peak_l (dBFS)
//! - [36..40]  f32  master_peak_r (dBFS)
//! - [40..44]  f32  master_rms_l (dBFS)
//! - [44..48]  f32  master_rms_r (dBFS)
//! - [48..52]  f32  master_gr_db (gain reduction <= 0)
//! - [52..56]  f32  phase_correlation (-1.0..+1.0)
//! - [56..60]  f32  lufs_momentary
//! - [60..64]  f32  lufs_short_term
//! - [64..68]  f32  lufs_integrated
//! - [68..72]  f32  lra_lu
//! - [72..76]  f32  true_peak_dbtp (interval maximum, NaN when unavailable)
//! - [76..80]  u32  track_count (MAX_TELEMETRY_TRACKS = 32)
//! - [80..80 + track_count * 20]: per-track (peak_l, peak_r, rms_l, rms_r, gr_db) as 5 x f32
//! - [720..976]: 64 x f32 FFT spectrum bins (dBFS, -96..0)
//! - [976..1232]: 32 x (f32 l, f32 r) goniometer vectorscope pairs
//! - [1232..1248]: count_in_beats_left, count_in_total_beats, input_peak, recorded_seconds (4 x f32)

pub const TELEMETRY_MAGIC: u32 = 0x544C_4E4D;
pub const TELEMETRY_VERSION: u32 = 2;
pub const MAX_TELEMETRY_TRACKS: usize = 32;
pub const FFT_BIN_COUNT: usize = 64;
pub const GONIOMETER_POINTS: usize = 32;
pub const FRAME_BYTE_SIZE: usize =
    80 + MAX_TELEMETRY_TRACKS * 20 + FFT_BIN_COUNT * 4 + GONIOMETER_POINTS * 8 + 16;

#[derive(Clone, Copy, Debug)]
#[repr(C)]
pub struct TrackMeterSample {
    pub peak_l: f32,
    pub peak_r: f32,
    pub rms_l: f32,
    pub rms_r: f32,
    pub gr_db: f32,
}

impl Default for TrackMeterSample {
    fn default() -> Self {
        Self {
            peak_l: -96.0,
            peak_r: -96.0,
            rms_l: -96.0,
            rms_r: -96.0,
            gr_db: 0.0,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct TelemetrySnapshot {
    // Internal queue boundary only; not written to the telemetry protocol.
    pub meter_epoch: u32,
    pub playhead_beats: f64,
    pub playhead_seconds: f64,
    pub flags: u32,
    pub dsp_cpu_percent: f32,
    pub master_peak_l: f32,
    pub master_peak_r: f32,
    pub master_rms_l: f32,
    pub master_rms_r: f32,
    pub master_gr_db: f32,
    pub phase_correlation: f32,
    pub lufs_momentary: f32,
    pub lufs_short_term: f32,
    pub lufs_integrated: f32,
    pub lra_lu: f32,
    pub true_peak_dbtp: f32,
    pub track_count: u32,
    pub tracks: [TrackMeterSample; MAX_TELEMETRY_TRACKS],
    pub fft_bins: [f32; FFT_BIN_COUNT],
    pub goniometer: [(f32, f32); GONIOMETER_POINTS],
    pub count_in_beats_left: f32,
    pub count_in_total_beats: f32,
    pub input_peak: f32,
    pub recorded_seconds: f32,
}

impl Default for TelemetrySnapshot {
    fn default() -> Self {
        Self {
            meter_epoch: 0,
            playhead_beats: 0.0,
            playhead_seconds: 0.0,
            flags: 0,
            dsp_cpu_percent: 0.0,
            master_peak_l: -96.0,
            master_peak_r: -96.0,
            master_rms_l: -96.0,
            master_rms_r: -96.0,
            master_gr_db: 0.0,
            phase_correlation: 1.0,
            lufs_momentary: -70.0,
            lufs_short_term: -70.0,
            lufs_integrated: -70.0,
            lra_lu: 0.0,
            true_peak_dbtp: -96.0,
            track_count: 0,
            tracks: [TrackMeterSample::default(); MAX_TELEMETRY_TRACKS],
            fft_bins: [-96.0; FFT_BIN_COUNT],
            goniometer: [(0.0, 0.0); GONIOMETER_POINTS],
            count_in_beats_left: 0.0,
            count_in_total_beats: 0.0,
            input_peak: 0.0,
            recorded_seconds: 0.0,
        }
    }
}

impl TelemetrySnapshot {
    /// Multiple callbacks may be ready at one UI tick. Keep the newest
    /// position and meters, but do not discard a brief true-peak overload.
    pub fn include_earlier_peak(&mut self, earlier: &Self) {
        const PLAYBACK_SOURCE: u32 = 1 | (1 << 4) | (1 << 6);
        if self.meter_epoch == earlier.meter_epoch &&
            self.flags & PLAYBACK_SOURCE == earlier.flags & PLAYBACK_SOURCE {
            self.true_peak_dbtp = self.true_peak_dbtp.max(earlier.true_peak_dbtp);
        }
    }

    /// Serializes into a pre-allocated byte slice with zero allocations.
    pub fn write_into(&self, out: &mut [u8]) {
        debug_assert!(out.len() >= FRAME_BYTE_SIZE);
        let mut cursor = 0usize;

        macro_rules! put_u32 {
            ($v:expr) => {
                out[cursor..cursor + 4].copy_from_slice(&($v as u32).to_le_bytes());
                cursor += 4;
            };
        }
        macro_rules! put_f32 {
            ($v:expr) => {
                out[cursor..cursor + 4].copy_from_slice(&($v as f32).to_le_bytes());
                cursor += 4;
            };
        }
        macro_rules! put_f64 {
            ($v:expr) => {
                out[cursor..cursor + 8].copy_from_slice(&($v as f64).to_le_bytes());
                cursor += 8;
            };
        }

        put_u32!(TELEMETRY_MAGIC);
        put_u32!(TELEMETRY_VERSION);
        put_f64!(self.playhead_beats);
        put_f64!(self.playhead_seconds);
        put_u32!(self.flags);
        put_f32!(self.dsp_cpu_percent);
        put_f32!(self.master_peak_l);
        put_f32!(self.master_peak_r);
        put_f32!(self.master_rms_l);
        put_f32!(self.master_rms_r);
        put_f32!(self.master_gr_db);
        put_f32!(self.phase_correlation);
        put_f32!(self.lufs_momentary);
        put_f32!(self.lufs_short_term);
        put_f32!(self.lufs_integrated);
        put_f32!(self.lra_lu);
        put_f32!(self.true_peak_dbtp);
        put_u32!(self.track_count.min(MAX_TELEMETRY_TRACKS as u32));

        for track in &self.tracks {
            put_f32!(track.peak_l);
            put_f32!(track.peak_r);
            put_f32!(track.rms_l);
            put_f32!(track.rms_r);
            put_f32!(track.gr_db);
        }

        for bin in &self.fft_bins {
            put_f32!(*bin);
        }

        for (l, r) in &self.goniometer {
            put_f32!(*l);
            put_f32!(*r);
        }

        put_f32!(self.count_in_beats_left);
        put_f32!(self.count_in_total_beats);
        put_f32!(self.input_peak);
        out[cursor..cursor + 4].copy_from_slice(&self.recorded_seconds.to_le_bytes());
    }
}
