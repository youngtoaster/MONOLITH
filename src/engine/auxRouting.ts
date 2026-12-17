import type { Track } from '../types/daw';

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
