//! Lock-free MIDI routing state shared atomically between UI commands,
//! `midir` hardware input callback threads, and the real-time audio engine.

use crossbeam_channel::Sender;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicI8, AtomicU8, AtomicUsize, Ordering};
use std::sync::Arc;

use super::events::{MidiMessage, MidiMonitorPacket, RoutedMidiEvent};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MidiRoutingConfig {
    /// Target instrument track index in the audio graph.
    pub active_track_index: usize,
    /// 0 = Omni (accept all 16 MIDI channels), 1..=16 = filter to single channel.
    pub channel_filter: u8,
    /// Chromatic input transpose in semitones (-24..=+24).
    pub transpose_semitones: i8,
    /// Velocity sensitivity offset (-40..=+40).
    pub velocity_bias: i8,
    /// Whether live incoming MIDI is forwarded to the active instrument track.
    pub midi_thru: bool,
}

impl Default for MidiRoutingConfig {
    fn default() -> Self {
        Self {
            active_track_index: 0, // Initial armed Studio Drum Kit, until the session sends its route.
            channel_filter: 0,     // Omni
            transpose_semitones: 0,
            velocity_bias: 0,
            midi_thru: true,
        }
    }
}

/// Atomic routing handle cloned into every `midir` callback closure so hardware
/// MIDI callbacks stay strictly lock-free and never contend on UI mutexes.
#[derive(Clone)]
pub struct MidiRouter {
    active_track_index: Arc<AtomicUsize>,
    channel_filter: Arc<AtomicU8>,
    transpose_semitones: Arc<AtomicI8>,
    velocity_bias: Arc<AtomicI8>,
    midi_thru: Arc<AtomicBool>,
    rt_midi_tx: Sender<RoutedMidiEvent>,
    ui_monitor_tx: Sender<MidiMonitorPacket>,
}

impl MidiRouter {
    pub fn new(
        rt_midi_tx: Sender<RoutedMidiEvent>,
        ui_monitor_tx: Sender<MidiMonitorPacket>,
    ) -> Self {
        let def = MidiRoutingConfig::default();
        Self {
            active_track_index: Arc::new(AtomicUsize::new(def.active_track_index)),
            channel_filter: Arc::new(AtomicU8::new(def.channel_filter)),
            transpose_semitones: Arc::new(AtomicI8::new(def.transpose_semitones)),
            velocity_bias: Arc::new(AtomicI8::new(def.velocity_bias)),
            midi_thru: Arc::new(AtomicBool::new(def.midi_thru)),
            rt_midi_tx,
            ui_monitor_tx,
        }
    }

    pub fn set_active_track(&self, track_index: usize) {
        self.active_track_index.store(track_index, Ordering::Release);
    }

    pub fn active_track(&self) -> usize {
        self.active_track_index.load(Ordering::Acquire)
    }

    pub fn set_channel_filter(&self, channel_filter: u8) {
        self.channel_filter
            .store(channel_filter.min(16), Ordering::Release);
    }

    pub fn set_transpose(&self, semitones: i8) {
        self.transpose_semitones
            .store(semitones.clamp(-24, 24), Ordering::Release);
    }

    pub fn set_velocity_bias(&self, bias: i8) {
        self.velocity_bias
            .store(bias.clamp(-40, 40), Ordering::Release);
    }

    pub fn set_midi_thru(&self, enabled: bool) {
        self.midi_thru.store(enabled, Ordering::Release);
    }

    pub fn snapshot_config(&self) -> MidiRoutingConfig {
        MidiRoutingConfig {
            active_track_index: self.active_track_index.load(Ordering::Relaxed),
            channel_filter: self.channel_filter.load(Ordering::Relaxed),
            transpose_semitones: self.transpose_semitones.load(Ordering::Relaxed),
            velocity_bias: self.velocity_bias.load(Ordering::Relaxed),
            midi_thru: self.midi_thru.load(Ordering::Relaxed),
        }
    }

    /// Invoked directly inside `midir` hardware input callbacks (wait-free).
    #[inline]
    pub fn route_raw_bytes(
        &self,
        timestamp_us: u64,
        port_index: usize,
        port_name: &str,
        raw: &[u8],
    ) {
        let Some(parsed) = MidiMessage::parse(raw) else {
            return;
        };
        self.route_message(timestamp_us, port_index, port_name, parsed);
    }

    /// Routes a parsed `MidiMessage` to the active instrument track and mirrors
    /// it to the non-blocking UI monitor stream.
    #[inline]
    pub fn route_message(
        &self,
        timestamp_us: u64,
        port_index: usize,
        port_name: &str,
        message: MidiMessage,
    ) {
        // Channel filtering (0 = Omni)
        let filter = self.channel_filter.load(Ordering::Relaxed);
        if filter != 0 {
            if let Some(ch) = message.channel() {
                if ch != filter {
                    return;
                }
            }
        }

        let transpose = self.transpose_semitones.load(Ordering::Relaxed);
        let vel_bias = self.velocity_bias.load(Ordering::Relaxed);
        let shaped = message.transformed(transpose, vel_bias);
        let target_track_index = self.active_track_index.load(Ordering::Acquire);

        if self.midi_thru.load(Ordering::Relaxed) {
            let _ = self.rt_midi_tx.try_send(RoutedMidiEvent {
                timestamp_us,
                port_index,
                target_track_index,
                message: shaped,
            });
        }

        // Non-blocking monitor push for KeyMatrix piano key highlighting & armed recording
        let _ = self.ui_monitor_tx.try_send(MidiMonitorPacket {
            timestamp_us,
            port_index,
            port_name: port_name.to_string(),
            target_track_index,
            message: shaped,
        });
    }

    /// Sends CC 123 (All Notes Off) and CC 64=0 (Sustain Up) to the active
    /// instrument track to eliminate any hung notes on disconnect or panic.
    pub fn send_all_notes_off(&self) {
        let target_track_index = self.active_track_index.load(Ordering::Acquire);
        // Prioritize All Notes Off when the callback queue is almost full.
        for cc in [(123_u8, 0_u8), (64_u8, 0_u8)] {
            let _ = self.rt_midi_tx.try_send(RoutedMidiEvent {
                timestamp_us: 0,
                port_index: usize::MAX,
                target_track_index,
                message: MidiMessage::ControlChange {
                    channel: 1,
                    controller: cc.0,
                    value: cc.1,
                },
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crossbeam_channel::bounded;

    #[test]
    fn monitor_packets_match_the_renderer_recording_contract() {
        let (rt, _) = bounded(8);
        let (ui, monitor) = bounded(8);
        let router = MidiRouter::new(rt, ui);
        let packets = [[0x90, 60, 102], [0x80, 60, 0], [0xb0, 64, 127], [0xe0, 0, 64], [0x90, 60, 0]];
        for (i, raw) in packets.iter().enumerate() {
            router.route_raw_bytes(1_234_000 + i as u64 * 1000, 1, "MIDI Controller", raw);
        }
        let actual = serde_json::to_value(monitor.try_iter().collect::<Vec<_>>()).unwrap();
        let expected: serde_json::Value = serde_json::from_str(
            include_str!("../../../tests/fixtures/midi-monitor.json")
        ).unwrap();
        assert_eq!(actual, expected);
    }
}
