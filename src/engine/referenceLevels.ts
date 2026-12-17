import type { ReferenceTrackState } from '../types/daw';

export const MAX_REFERENCE_BOOST_DB = 6;
export const REFERENCE_CEILING_DBTP = -1;

// A/B and Auto LUFS are monitor commands. Only reference media or
// measurement changes need another decoder/plug-in graph build.
export function sameReferenceSource(a: ReferenceTrackState, b: ReferenceTrackState): boolean {
  return a === b || (a.loaded === b.loaded && a.filePath === b.filePath &&
    a.integratedLufs === b.integratedLufs && a.truePeakDbtp === b.truePeakDbtp &&
    a.mixIntegratedLufs === b.mixIntegratedLufs);
}

// Old bundles can contain a gain calculated from silence, an unavailable
// meter, or a previously loaded mix. Never trust that persisted offset.
export function referenceGainDb(ref: ReferenceTrackState): number {
  if (!ref.loaded || !ref.autoLoudnessMatch) return 0;
  const lufs = ref.integratedLufs;
  const measured = Number.isFinite(lufs) && lufs > -70;
  const target = Number.isFinite(ref.mixIntegratedLufs) ? ref.mixIntegratedLufs : -14;
  const desired = measured ? Math.round((target - lufs) * 10) / 10 : 0;
  // Always round down to leave enough headroom. Older projects with
  // unknown true peak may attenuate, never guess at a safe positive gain.
  const peak = ref.truePeakDbtp;
  const available = typeof peak === 'number' && Number.isFinite(peak) && peak > -96
    ? Math.floor((REFERENCE_CEILING_DBTP - peak) * 10 + 1e-8) / 10 : 0;
  return Math.max(-72, Math.min(MAX_REFERENCE_BOOST_DB, desired, available)) || 0;
}

export function withReferenceGain(ref: ReferenceTrackState): ReferenceTrackState {
  const gainOffsetDb = referenceGainDb(ref);
  return gainOffsetDb === ref.gainOffsetDb ? ref : { ...ref, gainOffsetDb };
}
