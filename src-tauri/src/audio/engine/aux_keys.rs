//! Control-thread scheduling for pre-insert Aux sidechain keys. Only Aux
//! detector inputs add dependencies: ordinary track keys are already captured
//! before mixing. Nothing in this plan changes send, output, or solo gain.
use std::{cmp::Reverse, collections::BinaryHeap};

use super::{MixSessionSyncPayload, PreparedTrack, TrackKindRt};
use crate::dsp::plugins::{PluginSlotConfig, StockPluginKind, MAX_INSERTS_PER_TRACK};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::audio) enum MixStep {
    Rack(usize),
    AuxKey(usize),
}

pub(in crate::audio) struct AuxKeys {
    order: Vec<MixStep>,
    silent_for_track: Vec<Vec<usize>>,
    needs_silence: bool,
}

impl AuxKeys {
    pub(in crate::audio) fn plan(session: &MixSessionSyncPayload, aux_order: &[usize]) -> Option<Self> {
        let tracks = &session.tracks;
        let mut needs_key = vec![false; tracks.len()];
        let mut keys_by_track = vec![Vec::new(); tracks.len()];
        let master = tracks.iter().position(|t| t.kind == "master");
        for (target, track) in tracks.iter().enumerate() {
            if track.kind == "vca" || (track.kind == "master" && Some(target) != master) {
                continue;
            }
            for slot in track.inserts.iter().take(MAX_INSERTS_PER_TRACK) {
                if let Some(src) = sidechain_key(slot).filter(|&i| tracks.get(i).is_some_and(|t| t.kind == "aux")) {
                    needs_key[src] = true;
                    keys_by_track[target].push(src);
                }
            }
            keys_by_track[target].sort_unstable();
            keys_by_track[target].dedup();
        }
        if !needs_key.iter().any(|&needed| needed) {
            return None;
        }

        // Assign each step the old processing order as its stable priority.
        // A separate tap lets A and B read one another's *input* when their
        // racks do not feed those inputs. Collapsing tap and rack into one
        // node would incorrectly treat that valid configuration as feedback.
        let mut steps = Vec::with_capacity(tracks.len() * 2);
        let mut racks = vec![None; tracks.len()];
        let mut taps = vec![None; tracks.len()];
        for i in (0..tracks.len())
            .filter(|&i| !matches!(tracks[i].kind.as_str(), "aux" | "master" | "vca"))
            .chain(aux_order.iter().copied())
        {
            if needs_key[i] {
                taps[i] = Some(steps.len());
                steps.push(MixStep::AuxKey(i));
            }
            racks[i] = Some(steps.len());
            steps.push(MixStep::Rack(i));
        }

        let mut edges = vec![Vec::new(); steps.len()];
        for (i, track) in tracks.iter().enumerate() {
            let Some(rack) = racks[i] else { continue };
            if let Some(tap) = taps[i] {
                edges[tap].push(rack);
            }
            for dst in track.output_bus_index.into_iter()
                .chain(track.sends.iter().filter(|s| s.enabled).map(|s| s.target_bus_index))
            {
                if dst != i && tracks.get(dst).is_some_and(|t| t.kind == "aux") {
                    edges[rack].push(taps[dst].unwrap_or_else(|| racks[dst].unwrap()));
                }
            }
        }

        // Compute cycles on the complete graph, independent of mixer order.
        // Retain every audio edge and silence only the optional detector
        // edges in a cycle. Never insert a block of delay or fall back to
        // the consumer's own signal. Older sessions already heard silence
        // for these Aux keys; their actual mixer routing can still open.
        let mut complete = edges.clone();
        for (target, keys) in keys_by_track.iter().enumerate() {
            if let Some(rack) = racks[target] {
                for &src in keys {
                    complete[taps[src].unwrap()].push(rack);
                }
            }
        }
        let groups = strongly_connected(&complete);
        let mut silent_for_track = vec![Vec::new(); tracks.len()];
        let mut needs_silence = false;
        for (target, keys) in keys_by_track.into_iter().enumerate() {
            if let Some(rack) = racks[target] {
                for src in keys {
                    let tap = taps[src].unwrap();
                    if groups[tap] == groups[rack] {
                        silent_for_track[target].push(src);
                        needs_silence = true;
                    } else {
                        edges[tap].push(rack);
                    }
                }
            }
        }

        let mut indegree = vec![0; steps.len()];
        for edge in edges.iter().flatten() {
            indegree[*edge] += 1;
        }
        let mut ready = BinaryHeap::new();
        for (i, &n) in indegree.iter().enumerate() {
            if n == 0 {
                ready.push(Reverse(i));
            }
        }
        let mut order = Vec::with_capacity(steps.len());
        while let Some(Reverse(i)) = ready.pop() {
            order.push(steps[i]);
            for &j in &edges[i] {
                indegree[j] -= 1;
                if indegree[j] == 0 {
                    ready.push(Reverse(j));
                }
            }
        }
        debug_assert_eq!(order.len(), steps.len());
        (order.len() == steps.len()).then_some(Self { order, silent_for_track, needs_silence })
    }

    pub(in crate::audio) fn silence_count(&self) -> usize {
        usize::from(self.needs_silence)
    }

    pub(in crate::audio) fn prepare_inserts(&self, track: usize, inserts: &mut [PluginSlotConfig]) {
        if !self.needs_silence { return; }
        let n = self.silent_for_track.len();
        for insert in inserts {
            if let Some(key) = insert.sidechain_track_index {
                if key >= n {
                    // Preserve the internal fallback for an invalid index;
                    // it must not alias the reserved silent key by mistake.
                    insert.sidechain_track_index = None;
                } else if self.silent_for_track[track].binary_search(&key).is_ok() {
                    insert.sidechain_track_index = Some(n);
                }
            }
        }
    }
}

fn sidechain_key(insert: &PluginSlotConfig) -> Option<usize> {
    (!insert.bypass && matches!(insert.kind,
        StockPluginKind::GlueComp | StockPluginKind::LevelComp |
        StockPluginKind::NoiseGate | StockPluginKind::VoxLevel))
        .then_some(insert.sidechain_track_index).flatten()
}

pub(in crate::audio) fn mix_steps<'a>(
    aux_keys: Option<&'a AuxKeys>, tracks: &'a [PreparedTrack], aux_order: &'a [usize],
) -> impl Iterator<Item = MixStep> + 'a {
    let mut ordinary = tracks.iter().enumerate()
        .filter(|(_, t)| matches!(t.kind, TrackKindRt::Audio | TrackKindRt::Midi))
        .map(|(i, _)| i).chain(aux_order.iter().copied()).map(MixStep::Rack);
    let mut planned = aux_keys.map(|keys| keys.order.iter().copied());
    std::iter::from_fn(move || match &mut planned {
        Some(steps) => steps.next(),
        None => ordinary.next(),
    })
}

// Iterative Kosaraju; large imported mixers do not borrow the call stack.
fn strongly_connected(edges: &[Vec<usize>]) -> Vec<usize> {
    let mut seen = vec![false; edges.len()];
    let mut finish = Vec::with_capacity(edges.len());
    let mut reverse = vec![Vec::new(); edges.len()];
    let mut stack = Vec::new();
    for (i, next) in edges.iter().enumerate() {
        for &j in next { reverse[j].push(i); }
        stack.push((i, false));
        while let Some((at, leaving)) = stack.pop() {
            if leaving { finish.push(at); continue; }
            if std::mem::replace(&mut seen[at], true) { continue; }
            stack.push((at, true));
            stack.extend(edges[at].iter().copied().map(|j| (j, false)));
        }
    }
    let mut component = vec![usize::MAX; edges.len()];
    for i in finish.into_iter().rev() {
        if component[i] != usize::MAX { continue; }
        component[i] = i;
        stack.push((i, false));
        while let Some((at, _)) = stack.pop() {
            for &next in &reverse[at] {
                if component[next] == usize::MAX {
                    component[next] = i;
                    stack.push((next, false));
                }
            }
        }
    }
    component
}
