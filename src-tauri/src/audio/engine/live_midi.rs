use std::collections::HashMap;

use super::{PreparedTrack, SynthBank, TrackKindRt};

/// Instrument identity in the active document, not a position in the mixer.
/// Built with each graph on the control thread and read by the callback.
#[derive(Default)]
pub(super) struct LiveMidiTracks {
    keys: Vec<u32>,
    by_key: HashMap<u32, usize>,
}

impl LiveMidiTracks {
    pub(super) fn new(keys: &[u32], tracks: &[PreparedTrack]) -> Result<Self, String> {
        if !keys.is_empty() && keys.len() != tracks.len() {
            return Err("MIDI routes do not match the session tracks.".into());
        }
        let mut by_key = HashMap::new();
        for (index, &key) in keys.iter().enumerate() {
            if key != 0 && (tracks[index].kind != TrackKindRt::Midi || by_key.insert(key, index).is_some()) {
                return Err("MIDI routes must name unique instruments.".into());
            }
        }
        Ok(Self { keys: keys.to_vec(), by_key })
    }

    pub(super) fn index(&self, key: u32) -> Option<usize> {
        self.by_key.get(&key).copied()
    }

    pub(super) fn retains_any(&self, previous: &Self) -> bool {
        self.by_key.keys().any(|key| previous.by_key.contains_key(key))
    }

    // A held key follows its original strip through a reorder. In-flight
    // key-up packets address the same key in whichever graph is installed.
    pub(super) fn remap(&self, previous: &Self, synth: &mut SynthBank) {
        for voice in &mut synth.voices {
            if !voice.active || voice.timeline.is_some() { continue; }
            let next = previous.keys.get(voice.track_index).and_then(|&key| self.index(key));
            if let Some(index) = next {
                voice.track_index = index;
            } else {
                *voice = Default::default();
            }
        }
    }
}
