//! Plan the complete bounce without touching source media, plug-ins or files.
use super::{ExportFormat, ExportScope, MixSessionSyncPayload, TrackKindRt};

pub(super) fn channel_kind(kind: &str) -> TrackKindRt {
    match kind {
        "midi" => TrackKindRt::Midi,
        "aux" => TrackKindRt::Aux,
        "vca" => TrackKindRt::Vca,
        "master" => TrackKindRt::Master,
        _ => TrackKindRt::Audio,
    }
}

pub(super) fn prints_track(scope: &ExportScope, kind: TrackKindRt) -> bool {
    match scope {
        ExportScope::MasterMix => false,
        ExportScope::TrackStems => matches!(kind, TrackKindRt::Audio | TrackKindRt::Midi),
        ExportScope::BusStems => kind == TrackKindRt::Aux,
    }
}

#[derive(Debug)]
pub(super) struct RenderPlan {
    pub frames: usize,
    pub master: bool,
    pub buffers: usize,
    pub bytes: u64,
}

const TOO_LONG: &str =
    "This export is too long. Check the last clip or loop end, or choose a lower sample rate.";

impl RenderPlan {
    pub fn new(
        session: &MixSessionSyncPayload,
        scope: &ExportScope,
        format: &ExportFormat,
        rate: u32,
    ) -> Result<Self, String> {
        // Keep the original minimum clip length and two-beat effect tail.
        let last = session
            .regions
            .iter()
            .filter(|r| !r.muted)
            .map(|r| r.start_beat + r.duration_beats.max(0.1))
            .fold(0.0_f64, f64::max);
        let beats = if last > 0.25 {
            last + 2.0
        } else if session.loop_end_beat > session.loop_start_beat {
            session.loop_end_beat
        } else {
            16.0
        };
        let frames = ((beats * 60.0 / session.bpm.clamp(30.0, 300.0)) * rate as f64).ceil();
        Self::estimate(
            frames,
            scope,
            format,
            session.tracks.iter().map(|t| channel_kind(&t.kind)),
        )
    }

    fn estimate(
        frames: f64,
        scope: &ExportScope,
        format: &ExportFormat,
        tracks: impl Iterator<Item = TrackKindRt>,
    ) -> Result<Self, String> {
        if !frames.is_finite() || frames <= 0.0 || frames >= usize::MAX as f64 {
            return Err(TOO_LONG.into());
        }
        let frames = frames as usize;
        let mut master = matches!(scope, ExportScope::MasterMix);
        let mut buffers: usize = 0;
        for kind in tracks {
            if matches!(scope, ExportScope::BusStems) && kind == TrackKindRt::Master {
                master = true;
            }
            buffers += usize::from(prints_track(scope, kind));
        }
        buffers += usize::from(master);
        if buffers == 0 {
            return Err("No matching tracks to export. Choose a different bounce scope.".into());
        }

        // Fixed-width WAV includes the RIFF size, not just samples. MP3
        // goes through a 24-bit WAV; FLAC has its own 36-bit sample count.
        let max_frames = match format {
            ExportFormat::Flac => (1u64 << 36) - 1,
            ExportFormat::Wav16 => (u32::MAX as u64 - 36) / 4,
            ExportFormat::Wav24 | ExportFormat::Mp3320 => (u32::MAX as u64 - 60) / 6,
            ExportFormat::Wav32Float => (u32::MAX as u64 - 60) / 8,
        };
        if frames as u64 > max_frames {
            return Err(if matches!(format, ExportFormat::Flac) {
                TOO_LONG.into()
            } else {
                "This bounce would exceed the 4 GiB WAV limit. Use FLAC, lower the sample rate, or check the last clip or loop end.".into()
            });
        }
        let bytes = (frames as u64)
            .checked_mul(8)
            .and_then(|size| size.checked_mul(buffers as u64))
            .ok_or(TOO_LONG)?;
        Ok(Self {
            frames,
            master,
            buffers,
            bytes,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use TrackKindRt::*;

    #[test]
    fn output_estimate_counts_only_applicable_stereo_buffers() {
        let tracks = [Audio, Midi, Aux, Aux, Vca, Master];
        let estimate = |scope| {
            RenderPlan::estimate(72000., &scope, &ExportFormat::Wav24, tracks.into_iter()).unwrap()
        };
        let stems = estimate(ExportScope::TrackStems);
        assert_eq!(
            (stems.master, stems.buffers, stems.bytes),
            (false, 2, 1_152_000)
        );
        let buses = estimate(ExportScope::BusStems);
        assert_eq!(
            (buses.master, buses.buffers, buses.bytes),
            (true, 3, 1_728_000)
        );
        let master = estimate(ExportScope::MasterMix);
        assert_eq!(
            (master.master, master.buffers, master.bytes),
            (true, 1, 576_000)
        );
        let without_master = RenderPlan::estimate(
            10.,
            &ExportScope::BusStems,
            &ExportFormat::Flac,
            [Aux, Vca].into_iter(),
        )
        .unwrap();
        assert_eq!((without_master.master, without_master.bytes), (false, 80));
        assert!(RenderPlan::estimate(
            10.,
            &ExportScope::TrackStems,
            &ExportFormat::Flac,
            [Aux, Vca].into_iter()
        )
        .is_err());
    }

    #[test]
    fn checks_large_exports_and_container_limits_without_allocating_audio() {
        let estimate = |n, format| {
            RenderPlan::estimate(
                n,
                &ExportScope::TrackStems,
                &format,
                std::iter::repeat(TrackKindRt::Audio).take(100),
            )
        };
        assert_eq!(
            estimate(96_000. * 240., ExportFormat::Wav32Float)
                .unwrap()
                .bytes,
            18_432_000_000
        );
        let master = |frames| {
            RenderPlan::estimate(
                frames,
                &ExportScope::MasterMix,
                &ExportFormat::Wav24,
                std::iter::empty(),
            )
            .unwrap()
        };
        let limit = super::super::storage::MEMORY_LIMIT;
        assert_eq!(master(33_554_432.).bytes, limit);
        assert_eq!(master(33_554_433.).bytes, limit + 8);
        for n in [f64::INFINITY, f64::NAN, 0.0, -1.0, f64::MAX] {
            assert!(estimate(n, ExportFormat::Flac).is_err());
        }
        for (format, limit) in [
            (ExportFormat::Wav16, (u32::MAX as u64 - 36) / 4),
            (ExportFormat::Wav24, (u32::MAX as u64 - 60) / 6),
            (ExportFormat::Mp3320, (u32::MAX as u64 - 60) / 6),
            (ExportFormat::Wav32Float, (u32::MAX as u64 - 60) / 8),
            (ExportFormat::Flac, (1u64 << 36) - 1),
        ] {
            if limit < usize::MAX as u64 {
                assert!(estimate(limit as f64, format.clone()).is_ok());
                assert!(estimate((limit + 1) as f64, format).is_err());
            }
        }
    }
}
