//! Real offline bounce renderer supporting Master Mix, Track Stems, and Bus Stems
//! with WAV (16/24/32-bit float), TPDF & Noise-Shaped dithering, pure-Rust 24-bit FLAC
//! (`flacenc`), MP3 320kbps (via ffmpeg when present), and EBU R128 loudness normalization.

use ebur128::{EbuR128, Mode};
use flacenc::component::BitRepr;
use flacenc::error::Verify;
use hound::{SampleFormat, WavSpec, WavWriter};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;

use super::engine::{
    db_to_lin, fader_norm_to_db, AudioEngineHandle, EngineAutoPoint, MixSessionSyncPayload,
    MidiBlock, MidiTimeline, PreparedRegion, PreparedTakeSegment, PreparedTrack, TrackKindRt,
};
use super::synth::SynthBank;
use crate::dsp::plugins::{PluginSlotConfig, TrackDspRack};
use crate::plugins::instance::{checked_live_snapshot, ExternalPluginSpec};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum ExportScope {
    MasterMix,
    TrackStems,
    BusStems,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum ExportFormat {
    Wav16,
    Wav24,
    Wav32Float,
    Mp3320,
    Flac,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum DitherMode {
    None,
    Tpdf,
    NoiseShaped,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ExportRequest {
    pub scope: ExportScope,
    pub format: ExportFormat,
    pub dither: DitherMode,
    pub sample_rate: u32,
    pub normalize_loudness: bool,
    pub target_lufs: f64,
    pub ceiling_dbtp: f64,
    pub output_dir: String,
    pub base_name: String,
    pub session: Option<MixSessionSyncPayload>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ExportResult {
    pub files: Vec<String>,
    pub integrated_lufs: f64,
    pub true_peak_dbtp: f64,
    pub dither_applied: String,
}

struct XorShift32(u32);
impl XorShift32 {
    fn next_unit(&mut self) -> f32 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        self.0 = x;
        (x as f32 / u32::MAX as f32) - 0.5
    }

    fn tpdf(&mut self) -> f32 {
        self.next_unit() + self.next_unit()
    }
}

fn eval_auto_db(points: &[EngineAutoPoint], beat: f64) -> Option<f32> {
    if points.is_empty() {
        return None;
    }
    if beat <= points[0].beat {
        return Some(fader_norm_to_db(points[0].value));
    }
    for w in points.windows(2) {
        if beat >= w[0].beat && beat <= w[1].beat {
            let span = (w[1].beat - w[0].beat).max(1e-5);
            let t = ((beat - w[0].beat) / span) as f32;
            return Some(fader_norm_to_db(w[0].value + (w[1].value - w[0].value) * t));
        }
    }
    points.last().map(|p| fader_norm_to_db(p.value))
}

fn sanitize_filename(name: &str) -> String {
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
        "Monolith_Export".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Only touch the export plan. The renderer may still hold the original
/// project values even after Save captured newer settings from a live host.
fn prepare_export_inserts(
    inserts: &mut [PluginSlotConfig],
    mut capture: impl FnMut(&str, ExternalPluginSpec, bool) -> Result<Option<ExternalPluginSpec>, String>,
) -> Result<(), String> {
    for insert in inserts {
        if insert.bypass {
            // Don't launch an offline worker for a bypassed effect.
            insert.external = None;
            continue;
        }
        let Some(spec) = &mut insert.external else { continue };
        // None means no live instance (e.g. Clean mode's dormant preset).
        // A failed read from an existing host is never a safe fallback.
        if let Some(live) = capture(&insert.id, spec.clone(), false)
            .map_err(|why| format!("Cannot verify '{}' for export: {why}", spec.name))?
        {
            *spec = live;
        }
    }
    Ok(())
}

fn verify_export_racks(
    track_racks: &[TrackDspRack],
    tracks: &[PreparedTrack],
    sr: u32,
    action: &str,
) -> Result<(), String> {
    for (rack, track) in track_racks.iter().zip(tracks) {
        if let Some((id, reason)) = rack.unavailable_external_insert() {
            let name = track.inserts.iter()
                .find(|insert| insert.id == id)
                .and_then(|insert| insert.external.as_ref())
                .map_or(id, |spec| spec.name.as_str());
            let detail = reason.map_or_else(String::new, |why| format!(" {why}"));
            return Err(format!("Could not {action} '{name}' for export at {sr} Hz.{detail} Check the insert or bypass it before exporting."));
        }
    }
    Ok(())
}

pub fn render_and_export(engine: &AudioEngineHandle, req: ExportRequest) -> Result<ExportResult, String> {
    let mut session = req
        .session
        .clone()
        .or_else(|| engine.get_last_session())
        .ok_or_else(|| "No active session synced to render.".to_string())?;

    let aux_order = session.aux_render_order()?;
    for track in &mut session.tracks {
        prepare_export_inserts(&mut track.inserts, checked_live_snapshot)?;
    }

    let sr = req.sample_rate.clamp(44_100, 96_000);
    let bundle_dir = session.bundle_dir.as_deref().map(PathBuf::from);
    let out_dir = PathBuf::from(&req.output_dir);

    let tracks: Vec<PreparedTrack> = session
        .tracks
        .iter()
        .map(|t| PreparedTrack {
            kind: match t.kind.as_str() {
                "midi" => TrackKindRt::Midi,
                "aux" => TrackKindRt::Aux,
                "vca" => TrackKindRt::Vca,
                "master" => TrackKindRt::Master,
                _ => TrackKindRt::Audio,
            },
            trim_lin: db_to_lin(t.trim_db),
            fader_lin: db_to_lin(t.fader_db),
            pan: t.pan.clamp(-1.0, 1.0),
            mute: t.mute,
            solo: t.solo,
            solo_safe: t.solo_safe,
            record_arm: t.record_arm,
            input_monitor: t.input_monitor,
            phase: if t.phase_invert { -1.0 } else { 1.0 },
            output_bus_index: t.output_bus_index,
            group_id: t.group_id.clone(),
            vca_target_group: t.vca_target_group.clone(),
            synth_patch: t.synth_patch,
            automation_enabled: t.automation_enabled,
            automation_points: t.automation_points.clone(),
            sends: t.sends.clone(),
            inserts: t.inserts.clone(),
        })
        .collect();

    let mut regions: Vec<PreparedRegion> = session
        .regions
        .iter()
        .map(|r| {
            let audio = r
                .wav_path
                .as_deref()
                .and_then(|p| engine.get_or_decode_audio(p, bundle_dir.as_deref(), sr));
            let take_segments = r
                .take_segments
                .iter()
                .map(|seg| PreparedTakeSegment {
                    source_lead_beats: seg.source_lead_beats.max(0.0),
                    start_beat: seg.start_beat,
                    end_beat: seg.end_beat,
                    audio: seg
                        .wav_path
                        .as_deref()
                        .and_then(|p| engine.get_or_decode_audio(p, bundle_dir.as_deref(), sr)),
                })
                .collect();
            PreparedRegion {
                id: r.id.clone(),
                track_index: r.track_index,
                is_midi: r.kind == "midi",
                start_beat: r.start_beat,
                duration_beats: r.duration_beats.max(0.1),
                offset_beats: r.offset_beats.max(0.0),
                clip_gain_lin: db_to_lin(r.clip_gain_db),
                fade_shape: r.fade_shape,
                fade_in_beats: r.fade_in_beats.max(0.0),
                fade_out_beats: r.fade_out_beats.max(0.0),
                muted: r.muted,
                audio,
                active_gates: r.active_gates.clone(),
                take_segments,
                midi_notes: r.midi_notes.clone(),
            }
        })
        .collect();

    for (region, source) in regions.iter().zip(&session.regions) {
        if region.muted || region.is_midi { continue; }
        if source.wav_path.is_some() && region.audio.is_none() {
            return Err(format!("Cannot export region '{}': missing or unreadable audio file {:?}", source.id, source.wav_path));
        }
        if region.take_segments.iter().zip(&source.take_segments).any(|(segment, spec)| spec.wav_path.is_some() && segment.audio.is_none()) {
            return Err(format!("Cannot export region '{}': a comp take is missing or unreadable", source.id));
        }
    }

    let bpm = session.bpm.clamp(30.0, 300.0);
    let max_region_beat = regions
        .iter()
        .filter(|r| !r.muted)
        .map(|r| r.start_beat + r.duration_beats)
        .fold(0.0_f64, f64::max);
    let render_beats = if max_region_beat > 0.25 {
        max_region_beat + 2.0 // Include reverb/delay tail
    } else if session.loop_end_beat > session.loop_start_beat {
        session.loop_end_beat
    } else {
        16.0
    };
    let total_frames = ((render_beats * 60.0 / bpm) * sr as f64).ceil() as usize;
    let block = 512usize;

    let track_count = tracks.len();
    let mut track_racks: Vec<TrackDspRack> = tracks
        .iter()
        .map(|t| {
            let mut r = TrackDspRack::new_offline(sr as f32);
            r.sync_from_configs(&t.inserts, bpm);
            r
        })
        .collect();

    verify_export_racks(&track_racks, &tracks, sr, "load")?;

    let mut synth = SynthBank::new();
    let any_solo = tracks
        .iter()
        .any(|t| t.solo && t.kind != TrackKindRt::Master);

    // Pre-allocate stereo render targets per track/bus/master
    let mut track_rendered: Vec<Vec<f32>> = tracks.iter().map(|track| {
        let needed = match req.scope {
            ExportScope::MasterMix => false,
            ExportScope::TrackStems => matches!(track.kind, TrackKindRt::Audio | TrackKindRt::Midi),
            ExportScope::BusStems => track.kind == TrackKindRt::Aux,
        };
        if needed { vec![0.0; total_frames * 2] } else { Vec::new() }
    }).collect();
    let mut sidechain_keys = vec![vec![0.0; block]; track_count];
    let mut master_pcm = vec![0.0_f32; total_frames * 2];

    let mut track_work_l = vec![vec![0.0_f32; block]; track_count];
    let mut track_work_r = vec![vec![0.0_f32; block]; track_count];
    let mut master_work_l = vec![0.0_f32; block];
    let mut master_work_r = vec![0.0_f32; block];

    let spb = sr as f64 * 60.0 / bpm;
    let midi = MidiTimeline::prepare(&mut regions);

    let mut frame_pos = 0usize;
    while frame_pos < total_frames {
        let n = (total_frames - frame_pos).min(block);
        let beat_start = frame_pos as f64 / spb;
        let beat_end = (frame_pos + n) as f64 / spb;

        for t in 0..track_count {
            track_work_l[t][..n].fill(0.0);
            track_work_r[t][..n].fill(0.0);
        }
        master_work_l[..n].fill(0.0);
        master_work_r[..n].fill(0.0);

        for region in &regions {
            if region.muted || region.is_midi || region.track_index >= track_count {
                continue;
            }
            let reg_end = region.start_beat + region.duration_beats;
            if beat_end <= region.start_beat || beat_start >= reg_end {
                continue;
            }
            let t_idx = region.track_index;
            for i in 0..n {
                let b = (frame_pos + i) as f64 / spb;
                if b < region.start_beat || b >= reg_end {
                    continue;
                }
                let rel_beat = b - region.start_beat;
                let Some((sl, sr_s)) = region.audio_sample(rel_beat, bpm) else { continue };
                track_work_l[t_idx][i] += sl;
                track_work_r[t_idx][i] += sr_s;
            }
        }

        midi.render(MidiBlock {
            synth: &mut synth, tracks: &tracks,
            left: &mut track_work_l, right: &mut track_work_r,
            first_frame: frame_pos as u64, frames: n, samples_per_beat: spb,
            sample_rate: sr as f32, pitch_bend: 0.0, rolling: true,
        });

        crate::dsp::plugins::capture_sidechain_keys(&track_work_l, &track_work_r, &mut sidechain_keys, n);

        for t in 0..track_count {
            let trk = &tracks[t];
            if trk.kind != TrackKindRt::Audio && trk.kind != TrackKindRt::Midi {
                continue;
            }
            let muted = trk.mute || (any_solo && !trk.solo && !trk.solo_safe);
            let pre = trk.trim_lin * trk.phase;
            for i in 0..n {
                track_work_l[t][i] *= pre;
                track_work_r[t][i] *= pre;
            }
            let _ = track_racks[t].process_block(&mut track_work_l[t][..n], &mut track_work_r[t][..n], Some((beat_start,spb)), &sidechain_keys);

            let vca_lin = trk
                .group_id
                .as_deref()
                .and_then(|gid| {
                    tracks
                        .iter()
                        .find(|v| v.kind == TrackKindRt::Vca && v.vca_target_group.as_deref() == Some(gid))
                        .map(|v| if v.mute { 0.0 } else { v.fader_lin })
                })
                .unwrap_or(1.0);
            let auto_lin = if trk.automation_enabled {
                eval_auto_db(&trk.automation_points, beat_start)
                    .map(db_to_lin)
                    .unwrap_or(trk.fader_lin)
            } else {
                trk.fader_lin
            };
            let post_gain = if muted { 0.0 } else { auto_lin * vca_lin };
            let pan_angle = (trk.pan + 1.0) * std::f32::consts::FRAC_PI_4;
            let pan_l = pan_angle.cos();
            let pan_r = pan_angle.sin();

            for snd in &trk.sends {
                if !snd.enabled || muted || snd.target_bus_index >= track_count || snd.target_bus_index == t {
                    continue;
                }
                let s_lin = db_to_lin(snd.level_db) * if snd.pre_fader { 1.0 } else { post_gain };
                let dst = snd.target_bus_index;
                for i in 0..n {
                    let sl = track_work_l[t][i] * s_lin;
                    let sr_s = track_work_r[t][i] * s_lin;
                    track_work_l[dst][i] += sl;
                    track_work_r[dst][i] += sr_s;
                }
            }

            for i in 0..n {
                let fl = track_work_l[t][i] * post_gain * pan_l;
                let fr = track_work_r[t][i] * post_gain * pan_r;
                if !track_rendered[t].is_empty() {
                    track_rendered[t][(frame_pos + i) * 2] = fl;
                    track_rendered[t][(frame_pos + i) * 2 + 1] = fr;
                }
                if let Some(bus_idx) = trk.output_bus_index {
                    if bus_idx < track_count && bus_idx != t && tracks[bus_idx].kind == TrackKindRt::Aux {
                        track_work_l[bus_idx][i] += fl;
                        track_work_r[bus_idx][i] += fr;
                        continue;
                    }
                }
                master_work_l[i] += fl;
                master_work_r[i] += fr;
            }
        }

        for &t in &aux_order {
            let trk = &tracks[t];
            let muted = trk.mute || (any_solo && !trk.solo && !trk.solo_safe);
            for i in 0..n { track_work_l[t][i] *= trk.trim_lin; track_work_r[t][i] *= trk.trim_lin; }
            let _ = track_racks[t].process_block(&mut track_work_l[t][..n], &mut track_work_r[t][..n], Some((beat_start,spb)), &sidechain_keys);
            let level = if trk.automation_enabled {
                eval_auto_db(&trk.automation_points, beat_start).map(db_to_lin).unwrap_or(trk.fader_lin)
            } else { trk.fader_lin };
            let fader = if muted { 0.0 } else { level * trk.phase };
            for send in &trk.sends {
                let dst = send.target_bus_index;
                if muted || !send.enabled || dst == t || dst >= track_count || tracks[dst].kind != TrackKindRt::Aux { continue; }
                let gain = db_to_lin(send.level_db) * if send.pre_fader { 1.0 } else { fader };
                for i in 0..n {
                    let left = track_work_l[t][i] * gain;
                    let right = track_work_r[t][i] * gain;
                    track_work_l[dst][i] += left;
                    track_work_r[dst][i] += right;
                }
            }
            let pan_angle = (trk.pan + 1.0) * std::f32::consts::FRAC_PI_4;
            let pan_l = pan_angle.cos() * fader;
            let pan_r = pan_angle.sin() * fader;
            let downstream_aux = trk.output_bus_index.filter(|&dst| {
                dst != t && dst < track_count && tracks[dst].kind == TrackKindRt::Aux
            });
            for i in 0..n {
                let fl = track_work_l[t][i] * pan_l;
                let fr = track_work_r[t][i] * pan_r;
                if !track_rendered[t].is_empty() {
                    track_rendered[t][(frame_pos + i) * 2] = fl;
                    track_rendered[t][(frame_pos + i) * 2 + 1] = fr;
                }
                if let Some(dst) = downstream_aux {
                    track_work_l[dst][i] += fl;
                    track_work_r[dst][i] += fr;
                } else {
                    master_work_l[i] += fl;
                    master_work_r[i] += fr;
                }
            }
        }

        if let Some(m_idx) = tracks.iter().position(|t| t.kind == TrackKindRt::Master) {
            let m_trk = &tracks[m_idx];
            let m_gain = if m_trk.mute { 0.0 } else { m_trk.fader_lin * m_trk.phase * m_trk.trim_lin };
            for i in 0..n {
                master_work_l[i] = (master_work_l[i] + track_work_l[m_idx][i]) * m_gain;
                master_work_r[i] = (master_work_r[i] + track_work_r[m_idx][i]) * m_gain;
            }
            let _ = track_racks[m_idx].process_block(&mut master_work_l[..n], &mut master_work_r[..n], Some((beat_start,spb)), &sidechain_keys);
        }

        for i in 0..n {
            master_pcm[(frame_pos + i) * 2] = master_work_l[i];
            master_pcm[(frame_pos + i) * 2 + 1] = master_work_r[i];
        }

        // Verify every rack before publishing even the first stem.
        verify_export_racks(&track_racks, &tracks, sr, "render")?;
        frame_pos += n;
    }

    std::fs::create_dir_all(&out_dir).map_err(|e| format!("Cannot create export dir: {e}"))?;

    let safe_base = sanitize_filename(&req.base_name);
    let ext = match req.format {
        ExportFormat::Mp3320 => "mp3",
        ExportFormat::Flac => "flac",
        _ => "wav",
    };
    let norm = if req.normalize_loudness {
        Some((req.target_lufs, req.ceiling_dbtp))
    } else {
        None
    };

    let mut written_files = Vec::new();
    let mut final_lufs = -14.0;
    let mut final_peak = -1.0;

    match req.scope {
        ExportScope::MasterMix => {
            let out_path = out_dir.join(format!("{safe_base}_Master.{ext}"));
            let (lufs, peak) = write_exported_file(&out_path, &mut master_pcm, sr, &req.format, &req.dither, norm)?;
            final_lufs = lufs;
            final_peak = peak;
            written_files.push(out_path.to_string_lossy().to_string());
        }
        ExportScope::TrackStems => {
            for (idx, trk) in tracks.iter().enumerate() {
                if trk.kind != TrackKindRt::Audio && trk.kind != TrackKindRt::Midi {
                    continue;
                }
                let tname = sanitize_filename(&session.tracks[idx].id);
                let out_path = out_dir.join(format!("{safe_base}_STEM_{tname}.{ext}"));
                let (lufs, peak) = write_exported_file(
                    &out_path,
                    &mut track_rendered[idx],
                    sr,
                    &req.format,
                    &req.dither,
                    norm,
                )?;
                final_lufs = lufs;
                final_peak = peak;
                written_files.push(out_path.to_string_lossy().to_string());
            }
        }
        ExportScope::BusStems => {
            for (idx, trk) in tracks.iter().enumerate() {
                if trk.kind != TrackKindRt::Aux && trk.kind != TrackKindRt::Master {
                    continue;
                }
                let tname = sanitize_filename(&session.tracks[idx].id);
                let out_path = out_dir.join(format!("{safe_base}_BUS_{tname}.{ext}"));
                let pcm = if trk.kind == TrackKindRt::Master {
                    &mut master_pcm
                } else {
                    &mut track_rendered[idx]
                };
                let (lufs, peak) = write_exported_file(&out_path, pcm, sr, &req.format, &req.dither, norm)?;
                final_lufs = lufs;
                final_peak = peak;
                written_files.push(out_path.to_string_lossy().to_string());
            }
        }
    }

    Ok(ExportResult {
        files: written_files,
        integrated_lufs: (final_lufs * 10.0).round() / 10.0,
        true_peak_dbtp: (final_peak * 10.0).round() / 10.0,
        dither_applied: format!("{:?}", req.dither),
    })
}

fn write_exported_file(
    path: &Path,
    stereo_pcm: &mut [f32],
    sample_rate: u32,
    format: &ExportFormat,
    dither: &DitherMode,
    normalize_lufs: Option<(f64, f64)>,
) -> Result<(f64, f64), String> {
    let mut meter = EbuR128::new(2, sample_rate, Mode::I | Mode::TRUE_PEAK)
        .map_err(|e| format!("EBU R128 init error: {e:?}"))?;
    meter.add_frames_f32(stereo_pcm).map_err(|e| format!("{e:?}"))?;
    let mut integrated = meter.loudness_global().unwrap_or(-24.0);
    if !integrated.is_finite() || integrated < -70.0 {
        integrated = -70.0;
    }
    let mut true_peak_lin = meter
        .true_peak(0)
        .unwrap_or(0.0)
        .max(meter.true_peak(1).unwrap_or(0.0));

    if let Some((target_lufs, ceiling_dbtp)) = normalize_lufs {
        let ceiling_lin = 10.0_f64.powf(ceiling_dbtp / 20.0);
        if integrated.is_finite() && integrated > -69.0 {
            let gain_db = target_lufs - integrated;
            let mut gain_lin = 10.0_f64.powf(gain_db / 20.0);
            if true_peak_lin * gain_lin > ceiling_lin && true_peak_lin > 0.0 {
                gain_lin = ceiling_lin / true_peak_lin;
            }
            for s in stereo_pcm.iter_mut() {
                *s = (*s as f64 * gain_lin).clamp(-ceiling_lin, ceiling_lin) as f32;
            }
            integrated += 20.0 * gain_lin.log10();
            true_peak_lin *= gain_lin;
        }
    }

    match format {
        ExportFormat::Flac => {
            write_flac_24(path, stereo_pcm, sample_rate)?;
        }
        ExportFormat::Mp3320 => {
            let temp_wav = path.with_extension("tmp.wav");
            write_wav_pcm(&temp_wav, stereo_pcm, sample_rate, &ExportFormat::Wav24, dither)?;
            let ffmpeg_bin = crate::youtube::importer::resolve_tool_executable("ffmpeg");
            let mut cmd = Command::new(&ffmpeg_bin);
            cmd.args([
                "-y",
                "-i",
                &temp_wav.to_string_lossy(),
                "-b:a",
                "320k",
                &path.to_string_lossy(),
            ]);
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x0800_0000);
            }
            let status = cmd.status();
            let _ = std::fs::remove_file(&temp_wav);
            match status {
                Ok(st) if st.success() => {}
                _ => {
                    return Err(
                        "MP3 encoding requires ffmpeg.exe (install via YT Beat Tools or export WAV/FLAC offline)."
                            .to_string(),
                    );
                }
            }
        }
        _ => {
            write_wav_pcm(path, stereo_pcm, sample_rate, format, dither)?;
        }
    }

    let peak_dbtp = if true_peak_lin > 1e-6 {
        20.0 * true_peak_lin.log10()
    } else {
        -96.0
    };
    Ok((integrated, peak_dbtp))
}

fn write_flac_24(path: &Path, stereo_pcm: &[f32], sample_rate: u32) -> Result<(), String> {
    let scale = ((1_i32 << 23) - 1) as f32;
    let samples_i32: Vec<i32> = stereo_pcm
        .iter()
        .map(|&s| (s.clamp(-1.0, 1.0) * scale).round() as i32)
        .collect();
    let config = flacenc::config::Encoder::default()
        .into_verified()
        .map_err(|e| format!("FLAC config error: {e:?}"))?;
    let source = flacenc::source::MemSource::from_samples(&samples_i32, 2, 24, sample_rate as usize);
    let flac_stream = flacenc::encode_with_fixed_block_size(&config, source, config.block_size)
        .map_err(|e| format!("FLAC encode error: {e:?}"))?;
    let mut sink = flacenc::bitsink::ByteSink::new();
    flac_stream
        .write(&mut sink)
        .map_err(|e| format!("FLAC write error: {e:?}"))?;
    std::fs::write(path, sink.as_slice()).map_err(|e| format!("Failed to write FLAC: {e}"))
}

fn write_wav_pcm(
    path: &Path,
    stereo_pcm: &[f32],
    sample_rate: u32,
    format: &ExportFormat,
    dither: &DitherMode,
) -> Result<(), String> {
    let (bits, sample_format) = match format {
        ExportFormat::Wav16 => (16, SampleFormat::Int),
        ExportFormat::Wav32Float => (32, SampleFormat::Float),
        _ => (24, SampleFormat::Int),
    };

    let mut writer = WavWriter::create(
        path,
        WavSpec {
            channels: 2,
            sample_rate,
            bits_per_sample: bits,
            sample_format,
        },
    )
    .map_err(|e| format!("Failed to create WAV file: {e}"))?;

    let mut rng = XorShift32(0x9E37_79B9);
    let mut err_l = 0.0_f32;
    let mut err_r = 0.0_f32;

    match bits {
        32 => {
            for &s in stereo_pcm {
                writer.write_sample(s).map_err(|e| e.to_string())?;
            }
        }
        24 => {
            let scale = ((1_i32 << 23) - 1) as f32;
            for &s in stereo_pcm {
                writer
                    .write_sample((s.clamp(-1.0, 1.0) * scale).round() as i32)
                    .map_err(|e| e.to_string())?;
            }
        }
        _ => {
            let scale = 32767.0_f32;
            for frame in stereo_pcm.chunks_exact(2) {
                for (ch, &s) in frame.iter().enumerate() {
                    let prev_err = if ch == 0 { &mut err_l } else { &mut err_r };
                    let scaled = s.clamp(-1.0, 1.0) * scale;
                    let shaped = match dither {
                        DitherMode::None => scaled,
                        DitherMode::Tpdf => scaled + rng.tpdf(),
                        DitherMode::NoiseShaped => scaled - *prev_err * 0.5 + rng.tpdf(),
                    };
                    let quantized = shaped.round().clamp(-32768.0, 32767.0);
                    *prev_err = quantized - scaled;
                    writer.write_sample(quantized as i16).map_err(|e| e.to_string())?;
                }
            }
        }
    }

    writer.finalize().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn export_presets_require_a_verified_host_or_a_dormant_copy() {
        let slot: PluginSlotConfig = serde_json::from_value(serde_json::json!({
            "id": "mix:lead", "kind": "external", "mode": "Stereo", "bypass": false,
            "params": {}, "eq_bands": [], "external": {
                "uid": "fixture", "name": "Lead Gain", "format": "Clap", "path": "fixture.clap",
                "state_chunk_b64": "b2xk", "param_overrides": {"7": 0.75}
            }
        })).unwrap();
        let mut plan = vec![slot.clone(), slot.clone(), slot.clone()];
        plan[1].id = "mix:dormant".into();
        plan[2].id = "mix:bypassed".into();
        plan[2].bypass = true;
        prepare_export_inserts(&mut plan, |id, mut spec, close| {
            assert!(!close, "export must leave editors open");
            match id {
                "mix:lead" => {
                    spec.state_chunk_b64 = "bmV3".into();
                    spec.param_overrides.insert(7, 0.3125);
                    Ok(Some(spec))
                }
                "mix:dormant" => Ok(None),
                _ => panic!("bypassed inserts should not be probed"),
            }
        }).unwrap();
        let live = plan[0].external.as_ref().unwrap();
        assert_eq!(live.state_chunk_b64, "bmV3");
        assert_eq!(live.param_overrides[&7], 0.3125);
        assert_eq!(plan[1].external, slot.external);
        assert!(plan[2].external.is_none() && plan[2].bypass);
        let err = prepare_export_inserts(&mut plan, |_, _, _| Err("worker stopped".into()))
            .unwrap_err();
        assert!(err.contains("Lead Gain") && err.contains("worker stopped"));
        assert_eq!(slot.external.unwrap().state_chunk_b64, "b2xk");
    }

    #[test]
    fn write_wav24_and_flac_and_normalize_lufs() {
        let tmp = std::env::temp_dir().join(format!("monolith_export_test_{}", std::process::id()));
        std::fs::create_dir_all(&tmp).expect("create temp test dir");

        let sr = 48_000u32;
        let frames = sr as usize; // 1 second stereo
        let mut pcm = Vec::with_capacity(frames * 2);
        for i in 0..frames {
            let s = (2.0 * std::f32::consts::PI * 440.0 * (i as f32 / sr as f32)).sin() * 0.25;
            pcm.push(s);
            pcm.push(s);
        }

        let wav_path = tmp.join("test_master.wav");
        let mut wav_pcm = pcm.clone();
        let (lufs, peak_dbtp) = write_exported_file(
            &wav_path,
            &mut wav_pcm,
            sr,
            &ExportFormat::Wav24,
            &DitherMode::None,
            Some((-14.0, -1.0)),
        )
        .expect("wav24 export");
        assert!(wav_path.exists());
        assert!(std::fs::metadata(&wav_path).unwrap().len() > 1000);
        assert!(lufs <= -13.5 && lufs >= -15.0, "unexpected LUFS: {lufs}");
        assert!(peak_dbtp <= -0.95, "true peak exceeded ceiling: {peak_dbtp}");

        let flac_path = tmp.join("test_master.flac");
        let mut flac_pcm = pcm;
        write_exported_file(
            &flac_path,
            &mut flac_pcm,
            sr,
            &ExportFormat::Flac,
            &DitherMode::Tpdf,
            None,
        )
        .expect("flac export");
        assert!(flac_path.exists());
        assert!(std::fs::metadata(&flac_path).unwrap().len() > 500);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn recorded_pcm_reaches_master_through_audio_track_and_bus() {
        use super::super::recorder::DiskRecorder;
        use ringbuf::traits::{Producer, Split};
        use super::super::engine::{EngineRegionSpec, EngineTrackSpec};
        use super::super::synth::SynthPatch;

        let tmp = std::env::temp_dir().join(format!(
            "monolith_export_route_test_{}_{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let bundle = tmp.join("demo.mono");
        let out_dir = tmp.join("bounces");
        std::fs::create_dir_all(bundle.join("audio")).expect("audio dir");
        std::fs::create_dir_all(&out_dir).expect("out dir");

        let sr = 48_000_u32;
        let sine: Vec<f32> = (0..sr as usize)
            .map(|i| ((i as f32 / sr as f32) * 330.0 * std::f32::consts::TAU).sin() * 0.35)
            .collect();
        let (mut producer, consumer) = ringbuf::HeapRb::<f32>::new(sine.len() * 2).split();
        let capture = DiskRecorder::start(bundle.join("audio/clip.wav"), sr, 2, 24, consumer)
            .expect("start recording");
        for sample in sine {
            producer.try_push(sample).unwrap();
            producer.try_push(sample).unwrap();
        }
        capture.stop().expect("finalize recorded take");

        let mk_track = |id: &str, index: usize, kind: &str, output_bus_index: Option<usize>| EngineTrackSpec {
            id: id.to_string(),
            index,
            kind: kind.to_string(),
            trim_db: 0.0,
            fader_db: 0.0,
            pan: 0.0,
            mute: false,
            solo: false,
            solo_safe: false,
            record_arm: false,
            input_monitor: false,
            phase_invert: false,
            output_bus_index,
            group_id: None,
            vca_target_group: None,
            synth_patch: SynthPatch::AnalogPad,
            automation_enabled: false,
            automation_points: Vec::new(),
            sends: Vec::new(),
            inserts: Vec::new(),
        };

        let engine = AudioEngineHandle::init(super::super::engine::AudioDeviceConfig::default());
        let res = render_and_export(
            &engine,
            ExportRequest {
                scope: ExportScope::MasterMix,
                format: ExportFormat::Wav24,
                dither: DitherMode::None,
                sample_rate: sr,
                normalize_loudness: false,
                target_lufs: -14.0,
                ceiling_dbtp: -1.0,
                output_dir: out_dir.to_string_lossy().to_string(),
                base_name: "RouteCheck".to_string(),
                session: Some(MixSessionSyncPayload {
                    logic_monitor: false,
                    bundle_dir: Some(bundle.to_string_lossy().to_string()),
                    bpm: 120.0,
                    time_sig_num: 4,
                    loop_enabled: false,
                    loop_start_beat: 0.0,
                    loop_end_beat: 4.0,
                    metronome_enabled: None,
                    tracks: vec![
                        mk_track("trk_a", 0, "audio", Some(1)),
                        mk_track("return", 1, "aux", Some(2)),
                        mk_track("master", 2, "master", None),
                    ],
                    regions: vec![EngineRegionSpec {
                        id: "r1".to_string(),
                        track_index: 0,
                        kind: "audio".to_string(),
                        start_beat: 0.0,
                        duration_beats: 2.0,
                        offset_beats: 0.0,
                        clip_gain_db: 0.0,
                        fade_shape: Default::default(),
                        fade_in_beats: 0.0,
                        fade_out_beats: 0.0,
                        muted: false,
                        wav_path: Some("audio/clip.wav".to_string()),
                        active_gates: Vec::new(),
                        take_segments: Vec::new(),
                        midi_notes: Vec::new(),
                    }],
                    reference: None,
                }),
            },
        )
        .expect("export master");

        assert!(
            res.true_peak_dbtp > -30.0,
            "expected non-silent exported master peak, got {} dBTP",
            res.true_peak_dbtp
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
