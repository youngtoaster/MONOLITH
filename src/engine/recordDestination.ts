import type { Track } from '../types/daw';

export function canRecord(track: Track) {
  return track.kind === 'audio' || track.kind === 'midi';
}

// Old projects may have several armed strips. Reordering must never decide
// which one gets the next take.
export function recordDestination(state: {
  tracks: Track[];
  selectedTrackId: string;
  activeRecordTrackId: string | null;
  midiRouting: { activeTrackId: string };
}) {
  if (state.activeRecordTrackId) return state.tracks.find(t => t.id === state.activeRecordTrackId);
  const armed = state.tracks.filter(t => t.recordArm && canRecord(t));
  if (armed.length === 1) return armed[0];
  if (armed.length && armed.every(t => t.kind === 'midi')) {
    const routed = armed.find(t => t.id === state.midiRouting.activeTrackId);
    if (routed) return routed;
  }
  return (armed.length ? armed : state.tracks).find(t => t.id === state.selectedTrackId && canRecord(t));
}

export function armOnly(tracks: Track[], id: string) {
  return tracks.map(t => t.recordArm === (t.id === id) ? t : { ...t, recordArm: t.id === id });
}
