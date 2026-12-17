import type { PluginInstance, Track } from '../types/daw';
import type { CommandHistoryState, DawHistorySnapshot } from './commandHistory';

type Presets = ReadonlyMap<string, PluginInstance>;

function sameHost(a: PluginInstance, b: PluginInstance | undefined) {
  return a.kind === 'external' && b?.kind === 'external' &&
    a.externalUid === b.externalUid && a.externalPath === b.externalPath &&
    a.externalFormat === b.externalFormat;
}

// Only retiring hosts need to close their editors and serialize. Other live
// inserts keep their current sound, even when another channel is restored.
export function departingPlugins(current: Track[], next: Track[]): Track[] {
  const remaining = new Map(next.flatMap(track => track.inserts.map(p => [p.id, p] as const)));
  return current.flatMap(track => {
    const inserts = track.inserts.filter(p => p.kind === 'external' && p.externalPath &&
      !sameHost(p, remaining.get(p.id)));
    return inserts.length ? [{ ...track, inserts }] : [];
  });
}

export function rememberPresets(snapshot: DawHistorySnapshot, presets: Presets): DawHistorySnapshot {
  if (!presets.size) return snapshot;
  return {
    ...snapshot,
    tracks: snapshot.tracks.map(track => ({
      ...track,
      inserts: track.inserts.map(p => {
        const saved = presets.get(p.id);
        if (!saved || !sameHost(p, saved)) return p;
        // Keep the original position, routing and bypass state in history.
        return { ...p, stateChunkB64: saved.stateChunkB64, externalParams: saved.externalParams };
      }),
    })),
  };
}

function samePreset(a: PluginInstance, b: PluginInstance) {
  if (!sameHost(a, b) || a.stateChunkB64 !== b.stateChunkB64) return false;
  const left = a.externalParams ?? {}, right = b.externalParams ?? {};
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(k => left[Number(k)] === right[Number(k)]);
}

// Clean playback has no live host to hold the last heard sound. Undoing
// Remove can restore a newer preset than the one embedded in an older mute
// or fader command. Replay only actual preset changes along the history
// path, including the point where a previously absent slot reappears.
export function restoreDormantPresets(
  tracks: Track[], monitored: ReadonlySet<string>, previous: CommandHistoryState,
  next: CommandHistoryState, snapshot: DawHistorySnapshot,
): DawHistorySnapshot {
  const slots = (items: Track[]) => {
    const result = new Map<string, PluginInstance>();
    for (const track of items) for (const p of track.inserts) {
      if (p.kind === 'external' && p.externalPath && !monitored.has(p.id)) result.set(p.id, p);
    }
    return result;
  };
  const destination = slots(snapshot.tracks);
  if (!destination.size) return snapshot;
  const delta = next.past.length - previous.past.length;
  const redo = delta > 0;
  let carried = slots(tracks);
  for (let i = 0; i < Math.abs(delta); i++) {
    const step = redo ? previous.future[i] : previous.past[previous.past.length - 1 - i];
    if (step.kind !== 'session') continue;
    const from = slots((redo ? step.before : step.after).tracks);
    const to = slots((redo ? step.after : step.before).tracks);
    for (const [id, insert] of to) {
      const original = from.get(id), preset = carried.get(id);
      if (original && preset && sameHost(insert, preset) && samePreset(insert, original)) {
        to.set(id, preset);
      }
    }
    carried = to;
  }
  for (const [id, preset] of carried) {
    const target = destination.get(id);
    if (!target || samePreset(target, preset)) carried.delete(id);
  }
  return rememberPresets(snapshot, carried);
}

// A user can turn a native knob after Undo without creating a new DAW
// command. Redo must preserve that newer sound for the next Undo. For a
// history jump, update only the actual departure for each removed slot.
export function rememberHistoryDeparture(
  previous: CommandHistoryState, next: CommandHistoryState, presets: Presets,
): CommandHistoryState {
  if (!presets.size) return next;
  const delta = next.past.length - previous.past.length;
  const list = delta > 0 ? 'past' : 'future';
  const source = delta > 0 ? 'before' : 'after';
  const target = delta > 0 ? 'after' : 'before';
  const entries = [...next[list]];
  const left = new Map(presets);
  for (let step = 0; step < Math.abs(delta) && left.size; step++) {
    const index = delta > 0 ? previous.past.length + step : -delta - 1 - step;
    const entry = entries[index];
    if (entry.kind !== 'session') continue;
    const removed = departingPlugins(entry[source].tracks, entry[target].tracks);
    const crossing = new Map<string, PluginInstance>();
    for (const { inserts } of removed) for (const insert of inserts) {
      const saved = left.get(insert.id);
      if (!saved || !sameHost(insert, saved)) continue;
      crossing.set(insert.id, saved);
      left.delete(insert.id);
    }
    if (crossing.size) entries[index] = { ...entry, [source]: rememberPresets(entry[source], crossing) };
  }
  return { ...next, [list]: entries };
}
