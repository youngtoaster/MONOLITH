import { mergeStudioGraph } from './collabGraphMerge';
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
  const graphKeys: SnapshotKey[] = ['tracks', 'regions'];
  const assetKeys: SnapshotKey[] = ['sourceBeats', 'referenceTrack'];
  const mayMergeGraph = graphKeys.some(k => mineKeys.includes(k)) && graphKeys.some(changedRemotely) &&
    !assetKeys.some(k => mineKeys.includes(k) || changedRemotely(k));
  const graph = mayMergeGraph ? mergeStudioGraph(base, local, remote) : null;
  if (graph) {
    const merged = computeSnapshotDelta(remote, { ...remote, ...graph });
    if (merged?.tracks) { safeDelta.tracks = merged.tracks; safeCount++; }
    if (merged?.regions) { safeDelta.regions = merged.regions; safeCount++; }
  }
  for (const key of mineKeys) {
    if (graph && graphKeys.includes(key)) continue;
    if (mayMergeGraph && !graph && graphKeys.includes(key) && needs(key)) { conflicts.push(key); continue; }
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
