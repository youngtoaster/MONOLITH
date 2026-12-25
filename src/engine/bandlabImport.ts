import { createStockPlugin, TRACK_COLOR_PALETTE } from '../data/defaultSession';
import type { ImportedAudioAsset, TimelineRegion, Track } from '../types/daw';
import type { DawHistorySnapshot } from '../utils/commandHistory';
import { importedAudioWindow } from './importedAudioWindow';

export const BANDLAB_LENGTH_TOLERANCE_SECONDS = 0.35;

export function stemDisplayName(title: string): string {
  return title.replace(/\.(wav|wave|mp3|flac|ogg|m4a|aac)$/i, '').trim() || 'Stem';
}

export function suggestBandLabTempo(
  stems: Array<Pick<ImportedAudioAsset, 'duration_seconds' | 'detected_bpm' | 'confidence'>>,
  mixdown?: Pick<ImportedAudioAsset, 'detected_bpm' | 'confidence'> | null,
): number {
  const usable = (bpm: number | undefined) => typeof bpm === 'number' && Number.isFinite(bpm) && bpm >= 40 && bpm <= 260;
  if (mixdown && usable(mixdown.detected_bpm) && (mixdown.confidence ?? 0) >= 0.2) {
    return Math.round(mixdown.detected_bpm * 10) / 10;
  }
  const ranked = [...stems].sort((a, b) => {
    const confidence = (b.confidence ?? 0) - (a.confidence ?? 0);
    if (Math.abs(confidence) > 0.05) return confidence;
    return b.duration_seconds - a.duration_seconds;
  });
  const chosen = ranked.find(stem => usable(stem.detected_bpm));
  return chosen ? Math.round(chosen.detected_bpm * 10) / 10 : 120;
}

export function bandLabLengthWarning(
  stems: Array<Pick<ImportedAudioAsset, 'title' | 'duration_seconds'>>,
): string | null {
  if (stems.length < 2) return null;
  const lengths = stems.map(stem => stem.duration_seconds).filter(value => Number.isFinite(value) && value > 0);
  if (lengths.length < 2) return null;
  const longest = Math.max(...lengths);
  const shortest = Math.min(...lengths);
  const tolerance = Math.max(BANDLAB_LENGTH_TOLERANCE_SECONDS, longest * 0.02);
  if (longest - shortest <= tolerance) return null;
  const shortNames = stems
    .filter(stem => longest - stem.duration_seconds > tolerance)
    .map(stem => stemDisplayName(stem.title));
  const named = shortNames.slice(0, 3).join(', ');
  return (named ? named + (shortNames.length > 3 ? ' and others' : '') : 'One or more stems') +
    ' look shorter than the rest of the song. BandLab stems should keep the silence at the start. A trimmed file will not line up.';
}

function bandLabTrack(name: string, index: number): Track {
  return {
    id: 'trk_audio_' + crypto.randomUUID(), index, name: name.slice(0, 40), kind: 'audio',
    color: TRACK_COLOR_PALETTE[index % TRACK_COLOR_PALETTE.length],
    inputSource: 'Imported Stem', outputBusId: 'master', trimDb: 0, faderDb: -1.5,
    pan: 0, mute: false, solo: false, soloSafe: false, recordArm: false, inputMonitor: false,
    phaseInvert: false, groupId: null, synthPatch: 'analog-pad', automationMode: 'Read',
    automationLanes: [], showAutomation: false, inserts: [createStockPlugin('sculpt-eq')],
    sends: [], heightPx: 92,
  };
}

// BandLab stems are full-song files that all start at time zero. Place every
// file on its own track at the top of the song, including a second batch.
export function placeBandLabStems(
  state: Pick<DawHistorySnapshot, 'tracks' | 'regions' | 'bpm' | 'timeSigNum' | 'totalBars'>,
  assets: ImportedAudioAsset[],
) {
  const channels = state.tracks.filter(track => track.kind !== 'master');
  const additions: Track[] = [];
  let totalBars = state.totalBars;
  const clips: TimelineRegion[] = assets.map((asset, index) => {
    const name = stemDisplayName(asset.title);
    const emptyAudio = index === 0
      ? channels.find(track => track.kind === 'audio' && !state.regions.some(region => region.trackId === track.id))
      : undefined;
    const track = emptyAudio
      ? { ...emptyAudio, name: name.slice(0, 40), recordArm: false }
      : bandLabTrack(name, channels.length + additions.length);
    if (!emptyAudio) additions.push(track);
    const durationBeats = Math.max(1, asset.duration_seconds * state.bpm / 60);
    totalBars = Math.max(totalBars, Math.ceil(durationBeats / state.timeSigNum) + 2);
    return {
      id: 'reg_bandlab_' + crypto.randomUUID(), trackId: track.id, name, kind: 'audio',
      startBeat: 0, durationBeats, offsetBeats: 0, clipGainDb: 0, fadeInBeats: 0, fadeOutBeats: 0,
      fadeInCurve: 0, fadeOutCurve: 0, crossfadeOutBeats: 0, color: track.color, muted: false,
      wavPath: asset.wav_relative_path, peakCachePath: asset.peak_relative_path,
      detectedBpm: asset.detected_bpm, detectedKeyRoot: asset.detected_key_root || 'C',
      detectedKeyScale: asset.detected_key_scale === 'Major' ? 'Major' : 'Minor',
      keyConfidence: asset.key_confidence ?? 0,
      ...importedAudioWindow(asset, state.bpm, 0, durationBeats),
    };
  });
  const renamed = channels.map(track => {
    const replacement = emptyReplacement(track, clips, assets);
    return replacement ?? track;
  });
  const tracks = [...renamed, ...additions, ...state.tracks.filter(track => track.kind === 'master')]
    .map((track, index) => track.index === index ? track : { ...track, index });
  const last = clips[clips.length - 1];
  return {
    tracks, regions: [...state.regions, ...clips], totalBars,
    selectedTrackId: last.trackId, selectedTrackIds: [last.trackId],
    selectedRegionId: last.id, selectedRegionIds: [last.id], hasUnsavedChanges: true,
  };
}

function emptyReplacement(track: Track, clips: TimelineRegion[], assets: ImportedAudioAsset[]) {
  const clip = clips.find(item => item.trackId === track.id);
  if (!clip || track.kind !== 'audio') return null;
  const asset = assets.find(item => item.wav_relative_path === clip.wavPath);
  if (!asset) return null;
  return { ...track, name: stemDisplayName(asset.title).slice(0, 40), recordArm: false };
}
