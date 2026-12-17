//! Solo routing shared by monitoring and offline bounce. A return can need an
//! input without opening that input's dry output or any of its other sends.
use super::{PreparedTrack, TrackKindRt};

#[derive(Clone, Copy, Default)]
pub(crate) struct SoloRoute {
    /// This track is independently audible, not just feeding a soloed return.
    open: bool,
    /// This bus is soloed or needs the signal to feed a selected bus.
    needs_input: bool,
    /// Optional sends still respect Solo-Safe, even on a required output bus.
    accepts_sends: bool,
    /// A muted group must not be reopened via a pre-fader tap.
    blocked: bool,
}

impl SoloRoute {
    pub(crate) fn allows_send(self, target: Self) -> bool {
        !self.blocked && (target.needs_input || (self.open && target.accepts_sends))
    }

    pub(crate) fn allows_output(self, destination: Option<usize>, routes: &[Self]) -> bool {
        !self.blocked
            && (self.open
                || destination
                    .and_then(|i| routes.get(i))
                    .is_some_and(|r| r.needs_input))
    }
}

fn sends(track: &PreparedTrack) -> impl Iterator<Item = usize> + '_ {
    track
        .sends
        .iter()
        .filter(|s| s.enabled)
        .map(|s| s.target_bus_index)
}

/// Reuse the validated bus order and caller-owned storage. No allocation,
/// recursion, locking or per-sample graph walks on the audio thread.
pub(crate) fn plan_solo(tracks: &[PreparedTrack], aux_order: &[usize], routes: &mut [SoloRoute]) {
    debug_assert_eq!(routes.len(), tracks.len());
    let has_solo = tracks
        .iter()
        .any(|t| t.solo && t.kind != TrackKindRt::Master);
    let active_vca = tracks
        .iter()
        .any(|t| t.kind == TrackKindRt::Vca && (t.solo || t.mute));
    let normal = SoloRoute {
        open: true,
        accepts_sends: true,
        ..SoloRoute::default()
    };
    if !has_solo && !active_vca {
        routes.fill(normal);
        return;
    }

    for (track, route) in tracks.iter().zip(routes.iter_mut()) {
        let mut selected = track.solo;
        let mut blocked = track.mute;
        if let Some(id) = track
            .group_id
            .as_deref()
            .filter(|s| active_vca && !s.is_empty())
        {
            for vca in tracks
                .iter()
                .filter(|t| t.kind == TrackKindRt::Vca && t.vca_target_group.as_deref() == Some(id))
            {
                selected |= vca.solo;
                blocked |= vca.mute;
            }
        }
        if !has_solo {
            // Keep ordinary routing, but group mute must block the member's
            // pre-fader as well as post-fader paths, even with Solo off.
            // Muted destinations still receive input for their DSP state.
            *route = SoloRoute { blocked, ..normal };
            continue;
        }
        let aux = track.kind == TrackKindRt::Aux;
        *route = SoloRoute {
            open: !blocked && (selected || (!aux && track.solo_safe)),
            needs_input: !blocked && aux && selected,
            accepts_sends: !blocked && track.solo_safe,
            blocked,
        };
    }

    if !has_solo {
        return;
    }

    // A source or return needs the whole compulsory path to Stereo Out, not
    // every other input to a shared submix. The RT graph may cap track count.
    let sources = tracks
        .iter()
        .enumerate()
        .filter_map(|(i, t)| matches!(t.kind, TrackKindRt::Audio | TrackKindRt::Midi).then_some(i));
    let buses = aux_order.iter().copied().filter(|&i| i < tracks.len());
    let order = sources.chain(buses.clone());
    let bus = |&i: &usize| tracks.get(i).is_some_and(|t| t.kind == TrackKindRt::Aux);
    for i in order.clone() {
        if routes[i].open {
            if let Some(j) = tracks[i].output_bus_index.filter(bus) {
                routes[j].open = !routes[j].blocked;
            }
        }
    }

    // Walk backwards only along audio paths (not sidechains). A send from an
    // already audible submix must not open that submix to unselected siblings:
    // their dry sound would then leak out along its mandatory output.
    for i in buses.rev() {
        if routes[i].blocked || routes[i].needs_input {
            continue;
        }
        let needed = |j| routes.get(j).is_some_and(|r: &SoloRoute| r.needs_input);
        if tracks[i].output_bus_index.is_some_and(needed)
            || (!routes[i].open && sends(&tracks[i]).any(needed))
        {
            routes[i].needs_input = true;
            routes[i].open = false;
        }
    }

    // Include Solo-Safe effects on independently audible sources, together
    // with their own outputs. Leave return-only feeders restricted to the
    // chosen path even when Solo-Safe is enabled on every bus.
    for i in order {
        if !routes[i].open {
            continue;
        }
        let safe = sends(&tracks[i]).filter(|&j| tracks.get(j).is_some_and(|t| t.solo_safe));
        for j in tracks[i]
            .output_bus_index
            .into_iter()
            .chain(safe)
            .filter(bus)
        {
            if !routes[j].needs_input {
                routes[j].open = !routes[j].blocked;
            }
        }
    }
}
