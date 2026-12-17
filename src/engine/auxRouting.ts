import type { PluginInstance, Track } from '../types/daw';

// Routing a bus to itself or any of its upstream returns would close a loop.
// Traverse enabled sends as well as main outputs, including the whole selection.
export function blockedAuxDestinations(tracks: readonly Track[], sourceIds: readonly string[]): Set<string> {
  const sources = new Set(sourceIds);
  const blocked = new Set<string>();
  const upstream = new Map<string, string[]>();
  const link = (from: string, to: string) => {
    const inputs = upstream.get(to) ?? [];
    inputs.push(from);
    upstream.set(to, inputs);
  };
  for (const track of tracks) {
    if (track.kind !== 'aux') continue;
    if (sources.has(track.id)) blocked.add(track.id);
    link(track.id, track.outputBusId);
    for (const send of track.sends) {
      if (send.enabled) link(track.id, send.targetBusId);
    }
  }
  for (const bus of blocked) {
    for (const input of upstream.get(bus) ?? []) blocked.add(input);
  }
  return blocked;
}

// The native engine reports one-based mixer positions, not display names.
export function auxFeedbackTrack(tracks: readonly Track[], error?: string | null) {
  const match = error?.match(/Aux feedback at mixer channel (\d+)\b/);
  const track = match ? tracks[Number(match[1]) - 1] : undefined;
  return track?.kind === 'aux' ? track : undefined;
}

export const AUX_SIDECHAIN_LOOP =
  'This Aux would feed its key back into the same route. Choose a different key or change the sends or outputs.';

export function supportsExternalSidechain(insert: PluginInstance): boolean {
  return insert.kind === 'glue-comp' || insert.kind === 'level-comp' ||
    insert.kind === 'noise-gate' || insert.kind === 'vox-level';
}

// Walk from the rack to each downstream Aux INPUT, then through either
// that return's rack or any other rack reading its pre-insert key. A key
// dependency never points from its Aux's rack back to its own input.
export function auxSidechainFeedbackSources(tracks: readonly Track[], targetId: string): Set<string> {
  const byId = new Map(tracks.map(t => [t.id, t]));
  const isAux = (id: string) => byId.get(id)?.kind === 'aux';
  const readers = new Map<string, string[]>();
  for (const track of tracks) {
    if (track.kind === 'master' || track.kind === 'vca') continue;
    for (const slot of track.inserts.filter(p =>
      !p.logicSource || (p.logicRecall !== 'unmatched' && p.logicRecall !== 'skipped'),
    ).slice(0, 64)) {
      const id = slot.sidechainSourceId;
      if (!id || !isAux(id) || slot.bypass || !supportsExternalSidechain(slot)) continue;
      const next = readers.get(id) ?? [];
      next.push(track.id);
      readers.set(id, next);
    }
  }
  const blocked = new Set<string>();
  const racks = new Set([targetId]);
  for (const id of racks) {
    const track = byId.get(id);
    if (!track || track.kind === 'master' || track.kind === 'vca') continue;
    const downstream = [track.outputBusId, ...track.sends.filter(s => s.enabled).map(s => s.targetBusId)];
    for (const aux of downstream) {
      if (blocked.has(aux) || !isAux(aux)) continue;
      blocked.add(aux);
      racks.add(aux);
      for (const reader of readers.get(aux) ?? []) racks.add(reader);
    }
  }
  return blocked;
}
