import type { MidiMonitorEvent, TimelineRegion } from '../types/daw';
import { MidiInputClock, MIDI_TICKS, midiSource } from './midiInputTiming';

interface HeldKey {
  source: string;
  regionId: string;
  noteId: string;
  pressedMs: number;
  beat: number;
  bpm: number;
  loopEnd: number;
  released: boolean;
  minimumGate: number;
}

// A MIDI input's clock is relative to that port, not the UI's animation frames.
// Keep the temporary key state out of project files and undo snapshots.
export class RecordedMidiKeys {
  readonly clock = new MidiInputClock();
  private held = new Map<string, HeldKey>();
  private pressed = new Map<string, number>();
  private pedals = new Set<string>();
  private filtered?: { source: TimelineRegion[]; playback: TimelineRegion[] };

  get activeNotes() { return [...new Set(this.pressed.values())]; }
  get sustainDown() { return this.pedals.size > 0; }

  press(event: MidiMonitorEvent, regionId: string, noteId: string, beat: number, bpm: number, loopEnd: number, minimumGate = 1 / 16) {
    if (event.note === undefined) return;
    this.filtered = undefined;
    const source = midiSource(event);
    this.held.set(`${source}:${event.note}`, {
      source, regionId, noteId,
      pressedMs: event.timestampMs, beat, bpm, loopEnd, minimumGate, released: false,
    });
  }

  // A pending note is already audible through MIDI thru. Scheduling its draft
  // duration in the timeline can cut off the live voice before key release.
  playback(regions: TimelineRegion[]): TimelineRegion[] {
    if (!this.held.size) return regions;
    // The bridge also reads its snapshot for every monitor packet and UI tick.
    if (this.filtered?.source === regions) return this.filtered.playback;
    const held = Array.from(this.held.values());
    const clips = new Set(held.map(key => key.regionId));
    const notes = new Set(held.map(key => key.noteId));
    const playback = regions.map(r => clips.has(r.id) && r.midiNotes
      ? { ...r, midiNotes: r.midiNotes.filter(n => !notes.has(n.id)) } : r);
    this.filtered = { source: regions, playback };
    return playback;
  }

  // Track highlights outside Record too. Retriggers close the prior gate.
  // With no event (Space/Stop or Panic), use the transport to close all keys.
  release(regions: TimelineRegion[], beat: number, event?: MidiMonitorEvent): TimelineRegion[] {
    if (event?.kind === 'pitch_bend') return regions;
    const ended: HeldKey[] = [];
    if (!event) {
      ended.push(...this.held.values());
      this.held.clear();
      this.clock.reset();
      this.pressed.clear();
      this.pedals.clear();
    } else {
      const source = midiSource(event);
      if (event.kind === 'control_change') {
        const allOff = event.controller === 120 || event.controller === 123;
        if (!allOff && event.controller !== 64) return regions;
        if (!allOff && (event.value ?? 0) >= 64) {
          this.pedals.add(source);
          return regions;
        }
        this.pedals.delete(source);
        if (allOff) {
          for (const id of this.pressed.keys()) if (id.startsWith(`${source}:`)) this.pressed.delete(id);
        }
        for (const [id, key] of this.held) {
          if (key.source === source && (allOff || key.released)) {
            ended.push(key);
            this.held.delete(id);
          }
        }
      } else if (event.note !== undefined) {
        const id = `${source}:${event.note}`;
        if (event.kind === 'note_on') this.pressed.set(id, event.note);
        else this.pressed.delete(id);
        const key = this.held.get(id);
        if (key) {
          if (event.kind === 'note_off' && this.pedals.has(source)) {
            key.released = true;
          } else {
            ended.push(key);
            this.held.delete(id);
          }
        }
      }
    }
    if (!ended.length) return regions;
    this.filtered = undefined;
    const clips = new Set(ended.map(key => key.regionId));
    const byNote = new Map(ended.map(key => [key.noteId, key]));
    return regions.map(region => {
      if (!clips.has(region.id) || !region.midiNotes) return region;
      const midiNotes = region.midiNotes.map(note => {
        const key = byNote.get(note.id);
        if (!key) return note;
        const remaining = Math.min(region.durationBeats, key.loopEnd - region.startBeat) - note.startBeat;
        if (remaining <= 0) return note;
        const elapsed = event && event.timestampMs > key.pressedMs
          ? (event.timestampMs - key.pressedMs) * key.bpm / 60_000
          : beat < key.beat && Number.isFinite(key.loopEnd) ? remaining : beat - key.beat;
        const durationBeats = Math.min(remaining, Math.max(key.minimumGate, Math.round(elapsed * MIDI_TICKS) / MIDI_TICKS));
        return { ...note, durationBeats };
      });
      return { ...region, midiNotes };
    });
  }
}
