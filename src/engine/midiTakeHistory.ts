import type { DawHistorySnapshot } from '../utils/commandHistory';

// While a take is live, command history should see other edits (e.g. a
// fader ride) but never a partial performance or a half-beat draft note.
// Track IDs rather than cloning the entire project for every incoming key.
export class MidiTakeHistory {
  private notes = new Map<string, Set<string>>();
  private clips = new Set<string>();
  private extension?: { from: number; to: number };

  get changed() { return this.notes.size > 0 || this.clips.size > 0; }

  containsClip(id: string) { return this.notes.has(id) || this.clips.has(id); }

  containsNote(clipId: string, id: string) { return this.notes.get(clipId)?.has(id) ?? false; }

  addNote(clipId: string, id: string) {
    const noteIds = this.notes.get(clipId) ?? new Set<string>();
    noteIds.add(id);
    this.notes.set(clipId, noteIds);
  }

  addClip(id: string, from: number, to: number) {
    this.clips.add(id);
    if (to > from) {
      this.extension = { from: this.extension?.to === from ? this.extension.from : from, to };
    }
  }

  withoutTake(snapshot: DawHistorySnapshot): DawHistorySnapshot {
    if (!this.changed) return snapshot;
    const regions = snapshot.regions.flatMap(clip => {
      const added = this.notes.get(clip.id);
      if (!clip.midiNotes || (!added && !this.clips.has(clip.id))) return [clip];
      const midiNotes = added ? clip.midiNotes.filter(note => !added.has(note.id)) : clip.midiNotes;
      if (!midiNotes.length && this.clips.has(clip.id)) return [];
      return [midiNotes.length === clip.midiNotes.length ? clip : { ...clip, midiNotes }];
    });

    let totalBars = snapshot.totalBars;
    if (this.extension && totalBars === this.extension.to) {
      // Keep space for any unrelated regions added while recording.
      totalBars = regions.reduce((bars, r) =>
        Math.max(bars, Math.ceil((r.startBeat + r.durationBeats) / snapshot.timeSigNum)), this.extension.from);
    }
    return { ...snapshot, regions, totalBars };
  }
}
