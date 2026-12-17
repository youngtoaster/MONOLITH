//! One MIDI clock for the live callback and the offline bounce. Build and sort
//! on the control thread; a callback needs just a binary search, followed by the
//! notes that actually start in that block. Neither path allocates while mixing.

use super::{PreparedRegion, PreparedTrack, SynthBank, SynthPatch};
use std::collections::HashMap;

struct Note {
    track: usize,
    start: f64,
    end: f64,
    subtree_end: f64,
    pitch: u8,
    velocity: u8,
}

#[derive(Default)]
pub(crate) struct MidiTimeline(Vec<Note>);

pub(crate) struct MidiBlock<'a> {
    pub synth: &'a mut SynthBank,
    pub tracks: &'a [PreparedTrack],
    pub left: &'a mut [Vec<f32>],
    pub right: &'a mut [Vec<f32>],
    pub first_frame: u64,
    pub frames: usize,
    pub samples_per_beat: f64,
    pub sample_rate: f32,
    pub pitch_bend: f32,
    pub rolling: bool,
}

impl MidiTimeline {
    pub fn prepare(regions: &mut [PreparedRegion]) -> Self {
        let count = regions
            .iter()
            .filter(|r| r.is_midi && !r.muted)
            .map(|r| r.midi_notes.len())
            .sum();
        let mut notes = Vec::with_capacity(count);
        for region in regions {
            let source = std::mem::take(&mut region.midi_notes);
            if !region.is_midi || region.muted {
                continue;
            }
            let clip_end = region.start_beat + region.duration_beats;
            for n in source {
                let onset = region.start_beat + n.start_beat;
                let start = onset.max(region.start_beat);
                let end = (onset + n.duration_beats).min(clip_end);
                if !onset.is_finite()
                    || !n.duration_beats.is_finite()
                    || !end.is_finite()
                    || start >= end
                {
                    continue;
                }
                notes.push(Note {
                    track: region.track_index,
                    start,
                    end,
                    subtree_end: end,
                    pitch: n.pitch,
                    velocity: n.velocity,
                });
            }
        }
        notes.sort_by(|a, b| a.start.total_cmp(&b.start));
        // A retrigger replaces the existing timeline voice. Seeking past its
        // release must not bring a much earlier sustained note back to life.
        let mut next = HashMap::new();
        for note in notes.iter_mut().rev() {
            if let Some(retrigger) = next.insert((note.track, note.pitch), note.start) {
                note.end = note.end.min(retrigger);
            }
        }
        notes.retain(|note| note.end > note.start);
        index_sustains(&mut notes);
        Self(notes)
    }

    // Start melodic notes already down at a transport jump, but never
    // replay an earlier drum hit. Advance the decay/pitch clock, not the
    // abrupt attack: the normal short envelope ramp avoids a seek click.
    pub fn chase(&self, synth: &mut SynthBank, tracks: &[PreparedTrack], frame: u64, spb: f64) {
        if frame == 0 {
            return;
        }
        let mut free = synth.voices.iter().filter(|v| !v.active).count();
        visit_sustains(&self.0, frame, spb, &mut |n, age| {
            let Some(track) = tracks.get(n.track) else {
                return;
            };
            if track.synth_patch == SynthPatch::StudioKit || free == 0 {
                return;
            }
            let voice = synth.start_voice(
                n.track,
                n.pitch,
                n.velocity,
                track.synth_patch,
                Some((n.start, n.end)),
            );
            voice.age_samples = age.min(u32::MAX as u64) as u32;
            free -= 1;
        });
    }

    // A playing note can be shortened, moved or deleted by an editor while
    // sounding. Never orphan its release when the session graph is replaced.
    pub fn reconcile(&self, synth: &mut SynthBank) {
        for voice in &mut synth.voices {
            let Some((start, _)) = voice.timeline else {
                continue;
            };
            if !voice.active || voice.releasing {
                continue;
            }
            let first = self.0.partition_point(|n| n.start < start);
            let matching = self.0[first..]
                .iter()
                .take_while(|n| n.start == start)
                .find(|n| n.track == voice.track_index && n.pitch == voice.note);
            if let Some(n) = matching {
                voice.timeline = Some((start, n.end));
            } else {
                voice.releasing = true;
            }
        }
    }

    pub fn render(&self, mut block: MidiBlock<'_>) {
        let mut cursor = 0;
        if block.rolling {
            let spb = block.samples_per_beat;
            let onset = |n: &Note| (n.start * spb).round() as u64;
            let first = self.0.partition_point(|n| onset(n) < block.first_frame);
            for n in &self.0[first..] {
                let offset = onset(n) - block.first_frame;
                if offset >= block.frames as u64 {
                    break;
                }
                let Some(track) = block.tracks.get(n.track) else {
                    continue;
                };
                block.mix(cursor, offset as usize);
                cursor = offset as usize;
                block.synth.start_voice(
                    n.track,
                    n.pitch,
                    n.velocity,
                    track.synth_patch,
                    Some((n.start, n.end)),
                );
            }
        }
        block.mix(cursor, block.frames);
    }
}

// An implicit balanced interval tree in the onset-sorted array. Seeks can
// skip entire expired subtrees even when a single long pedal note spans the
// song. No allocations or linear walk from the beginning on the audio thread.
fn index_sustains(notes: &mut [Note]) -> f64 {
    let (left, rest) = notes.split_at_mut(notes.len() / 2);
    let Some((node, right)) = rest.split_first_mut() else {
        return 0.0;
    };
    node.subtree_end = node
        .end
        .max(index_sustains(left))
        .max(index_sustains(right));
    node.subtree_end
}

fn visit_sustains(notes: &[Note], frame: u64, spb: f64, found: &mut impl FnMut(&Note, u64)) {
    let (left, rest) = notes.split_at(notes.len() / 2);
    let Some((node, right)) = rest.split_first() else {
        return;
    };
    let at = |beat: f64| (beat * spb).round() as u64;
    if at(node.subtree_end) <= frame {
        return;
    }
    visit_sustains(left, frame, spb, found);
    let on = at(node.start);
    if on >= frame {
        return;
    }
    if at(node.end) > frame {
        found(node, frame - on);
    }
    visit_sustains(right, frame, spb, found);
}

impl MidiBlock<'_> {
    // Release belongs to the voice that started the note, not to a later
    // retrigger of the same pitch, nor to a key still held on a controller.
    fn mix(&mut self, from: usize, to: usize) {
        if from == to {
            return;
        }
        for voice in &mut self.synth.voices {
            let track = voice.track_index;
            if !voice.active {
                continue;
            }
            if track >= self.tracks.len() {
                // The track vanished between callbacks. Do not resurrect a
                // stale key if a different instrument later gets this index.
                voice.active = false;
                continue;
            }
            let release = match voice.timeline {
                Some((_, end)) => {
                    ((end * self.samples_per_beat).round() as u64).saturating_sub(self.first_frame)
                }
                None => u64::MAX,
            };
            let left = &mut self.left[track];
            let right = &mut self.right[track];
            for i in from..to {
                if !voice.active {
                    break;
                }
                if i as u64 >= release {
                    voice.releasing = true;
                }
                let (l, r) =
                    SynthBank::render_voice_sample(voice, self.sample_rate, self.pitch_bend);
                left[i] += l;
                right[i] += r;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seek_index_matches_a_full_scan_at_exact_boundaries_and_between_notes() {
        // Non-power-of-two sizes, simultaneous chords and one long note that
        // spans hundreds of shorter hits make the subtree limits significant.
        let mut notes: Vec<_> = (0..1001)
            .map(|i| {
                let start = (i / 3) as f64 / 8.0;
                Note {
                    track: i,
                    start,
                    end: start
                        + if i == 2 {
                            128.0
                        } else {
                            (1 + i * 17 % 39) as f64 / 32.0
                        },
                    pitch: 60,
                    velocity: 100,
                    subtree_end: 0.0,
                }
            })
            .collect();
        index_sustains(&mut notes);
        for spb in [24_000.0_f64, 44_100.0 * 60.0 / 137.5] {
            let frame_at = |beat: f64| (beat * spb).round() as u64;
            for i in 0..1400 {
                let frame = frame_at(i as f64 / 32.0);
                let expected = notes
                    .iter()
                    .filter(|n| frame_at(n.start) < frame && frame_at(n.end) > frame)
                    .map(|n| (n.track, frame - frame_at(n.start)))
                    .collect::<Vec<_>>();
                let mut actual = Vec::new();
                visit_sustains(&notes, frame, spb, &mut |n, age| {
                    actual.push((n.track, age))
                });
                assert_eq!(actual, expected);
            }
        }
    }
}
