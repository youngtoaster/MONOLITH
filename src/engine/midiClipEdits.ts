import type { MidiNote, TimelineRegion } from '../types/daw';

type MidiContent = Pick<TimelineRegion, 'midiNotes' | 'trimmedMidiNotes'>;
const EPS = 1e-9;

// Rebuild source timing from the edited, visible notes. A velocity or pitch
// change should survive a trim, while deleting or moving the edge of a note
// must not bring back an obsolete note on the next extension.
function sourceNotes(clip: TimelineRegion): MidiNote[] {
  const visible = (clip.midiNotes ?? []).map(note => {
    if (!note.trimmedHeadBeats && !note.trimmedTailBeats) return note;
    const { trimmedHeadBeats, trimmedTailBeats, ...body } = note;
    const head = body.startBeat < EPS ? trimmedHeadBeats ?? 0 : 0;
    const tail = Math.abs(body.startBeat + body.durationBeats - clip.durationBeats) < EPS
      ? trimmedTailBeats ?? 0 : 0;
    return { ...body, startBeat: body.startBeat - head, durationBeats: body.durationBeats + head + tail };
  });
  if (!clip.trimmedMidiNotes?.length) return visible;
  const source: MidiNote[] = [];
  let current = 0;
  for (const { index, note } of clip.trimmedMidiNotes) {
    while (source.length < index && current < visible.length) source.push(visible[current++]);
    source.push(note);
  }
  return source.concat(visible.slice(current));
}

// Only the visible interval reaches the piano roll, playback and bounce.
// Keep offscreen material in the project, not in the engine's note stream.
function project(notes: MidiNote[], shift: number, duration: number): MidiContent {
  const midiNotes: MidiNote[] = [];
  const hidden: NonNullable<TimelineRegion['trimmedMidiNotes']> = [];
  notes.forEach((note, index) => {
    const start = note.startBeat - shift;
    const end = start + note.durationBeats;
    if (end <= EPS || start >= duration - EPS) {
      hidden.push({ index, note: { ...note, startBeat: start } });
      return;
    }
    const head = start < -EPS ? -start : 0;
    const tail = end > duration + EPS ? end - duration : 0;
    midiNotes.push({
      ...note, startBeat: Math.max(0, start), durationBeats: note.durationBeats - head - tail,
      ...(head ? { trimmedHeadBeats: head } : {}),
      ...(tail ? { trimmedTailBeats: tail } : {}),
    });
  });
  return { midiNotes, trimmedMidiNotes: hidden.length ? hidden : undefined };
}

export function trimMidiContent(clip: TimelineRegion, shift: number, duration: number): MidiContent {
  return clip.kind === 'midi' ? project(sourceNotes(clip), shift, duration) : {};
}

export function splitMidiContent(clip: TimelineRegion, cut: number, rightDuration: number) {
  if (clip.kind !== 'midi') return { left: {}, right: {} };
  const left: MidiNote[] = [];
  const right: MidiNote[] = [];
  for (const note of sourceNotes(clip)) {
    const end = note.startBeat + note.durationBeats;
    if (note.startBeat < cut - EPS) {
      left.push(end > cut ? { ...note, durationBeats: cut - note.startBeat } : note);
    }
    if (end > cut + EPS) {
      right.push({
        ...note, id: `${note.id}_s`, startBeat: Math.max(0, note.startBeat - cut),
        durationBeats: note.startBeat < cut ? end - cut : note.durationBeats,
      });
    }
  }
  return { left: project(left, 0, cut), right: project(right, 0, rightDuration) };
}

export function copyMidiContent(clip: TimelineRegion): MidiContent {
  if (clip.kind !== 'midi') return {};
  const copyId = crypto.randomUUID();
  let index = 0;
  const copy = (note: MidiNote) => ({ ...note, id: `${copyId}_${index++}` });
  return {
    midiNotes: clip.midiNotes?.map(copy),
    trimmedMidiNotes: clip.trimmedMidiNotes?.map(entry => ({ ...entry, note: copy(entry.note) })),
  };
}
