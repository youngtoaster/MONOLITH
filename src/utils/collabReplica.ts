import type { DawHistorySnapshot } from './commandHistory';
import { computeSnapshotDelta, type CollabSnapshotDelta } from './collabProtocol';

type SnapshotKey = keyof DawHistorySnapshot;
const GROUPS: readonly (readonly SnapshotKey[])[] = [
  ['tracks', 'regions', 'sourceBeats', 'referenceTrack'],
  ['timeSigNum', 'timeSigDen', 'totalBars'],
  ['loopEnabled', 'loopStartBeat', 'loopEndBeat'],
  ['keyRoot', 'keyScale'],
];

export interface CollabRebaseResult {
  safeDelta: CollabSnapshotDelta | null;
  conflicts: SnapshotKey[];
}

export function rebaseConcurrentSnapshot(base: DawHistorySnapshot, local: DawHistorySnapshot, remote: DawHistorySnapshot): CollabRebaseResult {
  const mine = computeSnapshotDelta(base, local);
  if (!mine) return { safeDelta: null, conflicts: [] };
  const theirs = computeSnapshotDelta(base, remote) ?? {};
  const stillNeeded = computeSnapshotDelta(remote, local) ?? {};
  const mineKeys = Object.keys(mine) as SnapshotKey[];
  const needs = (key: SnapshotKey) => Object.prototype.hasOwnProperty.call(stillNeeded, key);
  const changedRemotely = (key: SnapshotKey) => Object.prototype.hasOwnProperty.call(theirs, key);
  const conflicts: SnapshotKey[] = [];
  const safeDelta: CollabSnapshotDelta = {};
  let safeCount = 0;
  for (const key of mineKeys) {
    if (!needs(key)) continue;
    const group = GROUPS.find(g => g.includes(key));
    if (changedRemotely(key) || group?.some(remoteKey => changedRemotely(remoteKey) && needs(remoteKey))) {
      conflicts.push(key);
    } else {
      Object.assign(safeDelta, { [key]: mine[key] });
      safeCount++;
    }
  }
  return { safeDelta: safeCount ? safeDelta : null, conflicts };
}
