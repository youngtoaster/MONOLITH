import { auxSidechainFeedbackSources, supportsExternalSidechain } from '../engine/auxRouting';
import type { TimelineRegion, Track } from '../types/daw';
import type { DawHistorySnapshot } from './commandHistory';

type StudioGraph = Pick<DawHistorySnapshot, 'tracks' | 'regions'>;
type Item = { id: string };
const equal = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

function indexById<T extends Item>(items: readonly T[]): Map<string, T> | null {
  const index = new Map<string, T>();
  for (const item of items) {
    if (!item?.id || index.has(item.id)) return null;
    index.set(item.id, item);
  }
  return index;
}

function mergeOrdered<T extends Item>(
  base: T[], local: T[], remote: T[],
  same: (a: T | undefined, b: T | undefined) => boolean = equal,
  setPlacement: (item: T, placement: T) => T = item => item,
): T[] | null {
  const before = indexById(base), mine = indexById(local), theirs = indexById(remote);
  if (!before || !mine || !theirs) return null;
  const ids = (i: Map<string, T>) => [...i.keys()];
  const baseOrder = ids(before), localOrder = ids(mine), remoteOrder = ids(theirs);
  const localStructure = !equal(baseOrder, localOrder);
  const remoteStructure = !equal(baseOrder, remoteOrder);
  // Don't invent an order for independent list operations. One side can
  // change list structure while the other edits pre-existing entities.
  if (localStructure && remoteStructure && !equal(localOrder, remoteOrder)) return null;
  const placement = localStructure && !remoteStructure ? mine : theirs;
  const chosen = new Map<string, T>();
  for (const id of new Set([...baseOrder, ...localOrder, ...remoteOrder])) {
    const a = before.get(id), b = mine.get(id), c = theirs.get(id);
    const left = !same(a, b), right = !same(a, c);
    if (left && right && !same(b, c)) return null;  // Includes delete vs edit.
    const item = left && !right ? b : c;
    if (item) chosen.set(id, item);
  }
  if (chosen.size !== placement.size) return null;
  const result: T[] = [];
  for (const [id, position] of placement) {
    const item = chosen.get(id);
    if (!item) return null;
    result.push(setPlacement(item, position));
  }
  return result;
}

// Track.index is a placement field, not a mixer edit: deleting/reordering a
// different track may update it on every following channel.
function sameTrack(a: Track | undefined, b: Track | undefined): boolean {
  if (!a || !b) return a === b;
  const { index: aIndex, ...aFields } = a;
  const { index: bIndex, ...bFields } = b;
  return aIndex === bIndex && a === b || equal(aFields, bFields);
}

export function hasValidStudioGraph(graph: StudioGraph): boolean {
  const byId = indexById(graph.tracks);
  if (!byId || !indexById(graph.regions) ||
      graph.regions.some(region => !byId.has(region.trackId))) return false;
  const isAux = (id: string) => byId.get(id)?.kind === 'aux';
  const feeds = new Map<string, string[]>();
  for (const t of graph.tracks) {
    const dest = t.outputBusId;
    if (dest && dest !== 'master' && dest !== 'hw_out' &&
        (dest === t.id || (!isAux(dest) && byId.get(dest)?.kind !== 'master'))) return false;
    if (t.sends.some(send => !isAux(send.targetBusId)) ||
        t.inserts.some(insert => insert.sidechainSourceId && !byId.has(insert.sidechainSourceId))) return false;
    if (t.kind === 'aux') {
      feeds.set(t.id, [dest, ...t.sends.filter(send => send.enabled).map(send => send.targetBusId)].filter(isAux));
    }
  }

  // Merging independently valid opposite-direction Aux edits must not
  // introduce a feedback loop. Check the combined graph, not each side.
  const visiting = new Set<string>(), complete = new Set<string>();
  const cycle = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (complete.has(id)) return false;
    visiting.add(id);
    if ((feeds.get(id) ?? []).some(cycle)) return true;
    visiting.delete(id);
    complete.add(id);
    return false;
  };
  if ([...feeds.keys()].some(cycle)) return false;
  for (const t of graph.tracks) {
    const keys = t.inserts.filter(i => !i.bypass && i.sidechainSourceId &&
      isAux(i.sidechainSourceId) && supportsExternalSidechain(i));
    if (!keys.length) continue;
    const feedback = auxSidechainFeedbackSources(graph.tracks, t.id);
    if (keys.some(i => feedback.has(i.sidechainSourceId!))) return false;
  }
  return true;
}

export function mergeStudioGraph(base: StudioGraph, local: StudioGraph, remote: StudioGraph): StudioGraph | null {
  const tracks = mergeOrdered(base.tracks, local.tracks, remote.tracks, sameTrack,
    (item, position) => item.index === position.index ? item : { ...item, index: position.index });
  const regions = mergeOrdered<TimelineRegion>(base.regions, local.regions, remote.regions);
  if (!tracks || !regions) return null;
  const graph = { tracks, regions };
  return hasValidStudioGraph(graph) ? graph : null;
}
