import { createStockPlugin, TRACK_COLOR_PALETTE } from '../data/defaultSession';
import type { ImportedAudioAsset, TimelineRegion, Track } from '../types/daw';
import type { DawHistorySnapshot } from '../utils/commandHistory';
import { findNonOverlappingStartBeat } from '../utils/timelineLayout';
import { importedAudioWindow } from './importedAudioWindow';

function stemTrack(name: string, index: number): Track {
  return {
    id: 'trk_audio_' + crypto.randomUUID(), index, name: name.slice(0, 24), kind: 'audio',
    color: TRACK_COLOR_PALETTE[index % TRACK_COLOR_PALETTE.length],
    inputSource: 'Imported Stem', outputBusId: 'master', trimDb: 0, faderDb: -1.5,
    pan: 0, mute: false, solo: false, soloSafe: false, recordArm: false, inputMonitor: false,
    phaseInvert: false, groupId: null, synthPatch: 'analog-pad', automationMode: 'Read',
    automationLanes: [], showAutomation: false, inserts: [createStockPlugin('sculpt-eq')],
    sends: [], heightPx: 92,
  };
}

// Build one edit against the current song after decoding, not one edit per
// file against the state that happened to exist when the picker opened.
export function placeStemBatch(
  state: Pick<DawHistorySnapshot, 'tracks' | 'regions' | 'bpm' | 'timeSigNum' | 'totalBars'>,
  assets: ImportedAudioAsset[], requestedStart: number, selectedId: string, explicitId?: string,
) {
  const durations = assets.map(asset => Math.max(1, asset.duration_seconds * state.bpm / 60));
  const audioTracks = state.tracks.filter(t => t.kind === 'audio');
  const preferred = audioTracks.find(t => t.id === (explicitId ?? selectedId));
  if (explicitId && !preferred) throw new Error('The selected audio track was removed. Choose another track.');
  const others = preferred ? state.regions.filter(r => r.trackId === preferred.id) : [];
  const freeStart = findNonOverlappingStartBeat(others, durations[0], requestedStart);
  const usePreferred = preferred && (explicitId || Math.abs(freeStart - requestedStart) < 0.01);
  const first = usePreferred ? preferred : audioTracks.find(t => !state.regions.some(r => r.trackId === t.id));
  // Never move only the first stem when it is dropped onto occupied audio.
  const startBeat = usePreferred ? freeStart : findNonOverlappingStartBeat([], durations[0], requestedStart);
  const additions: Track[] = [];
  const channels = state.tracks.filter(t => t.kind !== 'master');
  let totalBars = state.totalBars;
  const clips: TimelineRegion[] = assets.map((asset, i) => {
    const track = !i && first ? first : stemTrack(asset.title, channels.length + additions.length);
    if (track !== first) additions.push(track);
    const durationBeats = durations[i];
    totalBars = Math.max(totalBars, Math.ceil((startBeat + durationBeats) / state.timeSigNum) + 2);
    return {
      id: 'reg_imp_' + crypto.randomUUID(), trackId: track.id, name: asset.title, kind: 'audio',
      startBeat, durationBeats, offsetBeats: 0, clipGainDb: 0, fadeInBeats: 0, fadeOutBeats: 0,
      fadeInCurve: 0, fadeOutCurve: 0, crossfadeOutBeats: 0, color: track.color, muted: false,
      wavPath: asset.wav_relative_path, peakCachePath: asset.peak_relative_path,
      detectedBpm: asset.detected_bpm, detectedKeyRoot: asset.detected_key_root || 'C',
      detectedKeyScale: asset.detected_key_scale === 'Major' ? 'Major' : 'Minor',
      keyConfidence: asset.key_confidence ?? 0,
      ...importedAudioWindow(asset, state.bpm, 0, durationBeats),
    };
  });
  const tracks = additions.length
    ? [...channels, ...additions, ...state.tracks.filter(t => t.kind === 'master')]
      .map((t, index) => t.index === index ? t : { ...t, index })
    : state.tracks;
  const last = clips[clips.length - 1];
  return {
    tracks, regions: [...state.regions, ...clips], totalBars,
    selectedTrackId: last.trackId, selectedTrackIds: [last.trackId],
    selectedRegionId: last.id, selectedRegionIds: [last.id], hasUnsavedChanges: true,
  };
}
