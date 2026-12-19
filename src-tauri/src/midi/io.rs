//! Production hardware MIDI controller manager backed by `midir`.
//!
//! Opens live `midir::MidiInputConnection` streams per enabled hardware port,
//! parses MIDI 1.0 packets on the OS MIDI thread without blocking, and routes
//! them via lock-free atomic `MidiRouter` to the active instrument track in
//! the real-time audio engine.

#[cfg(not(target_os = "android"))]
use midir::{Ignore, MidiInput, MidiInputConnection};
use serde::{Deserialize, Serialize};
#[cfg(not(target_os = "android"))]
use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

use super::events::MidiMessage;
use super::router::{MidiRouter, MidiRoutingConfig};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MidiPortInfo {
    pub index: usize,
    pub name: String,
    pub connected: bool,
}

#[cfg(not(target_os = "android"))]
struct ActivePortHandle {
    name: String,
    // Kept alive for the lifetime of the MIDI stream; dropping closes the port cleanly.
    _connection: MidiInputConnection<()>,
}

pub struct MidiEngineManager {
    router: MidiRouter,
    #[cfg(not(target_os = "android"))]
    connections: HashMap<usize, ActivePortHandle>,
}

impl MidiEngineManager {
    pub fn new(router: MidiRouter) -> Self {
        Self {
            router,
            #[cfg(not(target_os = "android"))]
            connections: HashMap::new(),
        }
    }

    pub fn router(&self) -> &MidiRouter {
        &self.router
    }

    /// Enumerates all system hardware MIDI input devices via `midir` along with
    /// their live connection status in Monolith.
    #[cfg(target_os = "android")]
    pub fn list_inputs(&self) -> Vec<MidiPortInfo> { Vec::new() }

    #[cfg(not(target_os = "android"))]
    pub fn list_inputs(&self) -> Vec<MidiPortInfo> {
        let Ok(midi_in) = MidiInput::new("Monolith MIDI Scanner") else {
            return Vec::new();
        };
        midi_in
            .ports()
            .iter()
            .enumerate()
            .filter_map(|(index, port)| {
                midi_in.port_name(port).ok().map(|name| MidiPortInfo {
                    index,
                    name,
                    connected: self.connections.contains_key(&index),
                })
            })
            .collect()
    }

    /// Opens a live `midir` input callback on `port_index` and routes all incoming
    /// Note/CC/PitchBend/Aftertouch events to the currently active instrument track.
    #[cfg(target_os = "android")]
    pub fn connect_port(&mut self, _port_index: usize) -> Result<MidiPortInfo, String> { Err("External MIDI devices are unavailable in this Android build. The on-screen keyboard still works.".into()) }

    #[cfg(not(target_os = "android"))]
    pub fn connect_port(&mut self, port_index: usize) -> Result<MidiPortInfo, String> {
        if let Some(existing) = self.connections.get(&port_index) {
            return Ok(MidiPortInfo {
                index: port_index,
                name: existing.name.clone(),
                connected: true,
            });
        }

        let mut midi_in = MidiInput::new(&format!("Monolith MIDI In #{port_index}"))
            .map_err(|e| format!("Failed to initialize midir input: {e}"))?;
        // Ignore bulk SysEx bursts while preserving real-time notes, CC, pitch bend, and MIDI clock
        midi_in.ignore(Ignore::Sysex);

        let ports = midi_in.ports();
        let port = ports
            .get(port_index)
            .ok_or_else(|| format!("MIDI input port index {port_index} not found"))?;
        let port_name = midi_in
            .port_name(port)
            .unwrap_or_else(|_| format!("MIDI Device #{port_index}"));

        let router = self.router.clone();
        let cb_port_name = port_name.clone();
        let connection = midi_in
            .connect(
                port,
                &format!("monolith-midi-{port_index}"),
                move |timestamp_us, message_bytes, _| {
                    router.route_raw_bytes(timestamp_us, port_index, &cb_port_name, message_bytes);
                },
                (),
            )
            .map_err(|e| format!("Failed to connect MIDI input '{port_name}': {e}"))?;

        self.connections.insert(
            port_index,
            ActivePortHandle {
                name: port_name.clone(),
                _connection: connection,
            },
        );

        Ok(MidiPortInfo {
            index: port_index,
            name: port_name,
            connected: true,
        })
    }

    /// Disconnects a hardware MIDI port and sends All Notes Off so no notes hang.
    #[cfg(target_os = "android")]
    pub fn disconnect_port(&mut self, _port_index: usize) -> Result<(), String> { Ok(()) }

    #[cfg(not(target_os = "android"))]
    pub fn disconnect_port(&mut self, port_index: usize) -> Result<(), String> {
        if self.connections.remove(&port_index).is_some() {
            self.router.send_all_notes_off();
        }
        Ok(())
    }

    /// Connects every currently available hardware MIDI controller port.
    pub fn connect_all_available(&mut self) -> Vec<MidiPortInfo> {
        let ports = self.list_inputs();
        let mut connected = Vec::with_capacity(ports.len());
        for p in ports {
            if let Ok(info) = self.connect_port(p.index) {
                connected.push(info);
            }
        }
        connected
    }

    /// Disconnects all active MIDI input ports and flushes voices.
    pub fn disconnect_all(&mut self) {
        #[cfg(not(target_os = "android"))]
        self.connections.clear();
        self.router.send_all_notes_off();
    }

    /// A changed filter, transpose or thru setting can reject or retarget
    /// the matching key-up just as a track switch can. Reset the old route
    /// first. A velocity-only tweak does not affect key identity.
    pub fn update_routing(&self, config: MidiRoutingConfig) {
        let prev = self.router.snapshot_config();
        if prev.active_track_key != config.active_track_key
            || prev.channel_filter != config.channel_filter.min(16)
            || prev.transpose_semitones != config.transpose_semitones.clamp(-24, 24)
            || prev.midi_thru != config.midi_thru
        {
            self.router.send_all_notes_off();
        }
        self.router.set_active_track(config.active_track_key);
        self.router.set_channel_filter(config.channel_filter);
        self.router.set_transpose(config.transpose_semitones);
        self.router.set_velocity_bias(config.velocity_bias);
        self.router.set_midi_thru(config.midi_thru);
    }

    /// Injects a virtual MIDI message (e.g. from KeyMatrix keyboard clicks)
    /// through the identical routing path into the active instrument track.
    pub fn inject_virtual_bytes(&self, bytes: &[u8]) -> Result<(), String> {
        let msg = MidiMessage::parse(bytes).ok_or_else(|| "Invalid MIDI byte sequence".to_string())?;
        let now_us = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_micros() as u64)
            .unwrap_or(0);
        self.router
            .route_message(now_us, usize::MAX, "KeyMatrix Virtual Keyboard", msg);
        Ok(())
    }

    pub fn panic(&self) {
        self.router.send_all_notes_off();
    }
}

/// Convenience helper retained for quick device listing.
#[cfg(target_os = "android")]
pub fn list_midi_inputs() -> Vec<MidiPortInfo> { Vec::new() }
#[cfg(not(target_os = "android"))]
pub fn list_midi_inputs() -> Vec<MidiPortInfo> {
    let Ok(midi_in) = MidiInput::new("Monolith MIDI Scanner") else {
        return Vec::new();
    };
    midi_in
        .ports()
        .iter()
        .enumerate()
        .filter_map(|(index, port)| {
            midi_in.port_name(port).ok().map(|name| MidiPortInfo {
                index,
                name,
                connected: false,
            })
        })
        .collect()
}
