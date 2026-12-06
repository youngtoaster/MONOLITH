//! Fixed-size, zero-allocation MIDI 1.0 message types and parser for the
//! real-time audio engine and `midir` hardware controller callbacks.

use serde::{Deserialize, Serialize};

/// Real-time safe, `Copy` representation of MIDI 1.0 channel voice and
/// transport/clock messages. Contains zero heap allocations.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MidiMessage {
    NoteOn {
        channel: u8,
        note: u8,
        velocity: u8,
    },
    NoteOff {
        channel: u8,
        note: u8,
        velocity: u8,
    },
    PolyAftertouch {
        channel: u8,
        note: u8,
        pressure: u8,
    },
    ControlChange {
        channel: u8,
        controller: u8,
        value: u8,
    },
    ProgramChange {
        channel: u8,
        program: u8,
    },
    ChannelPressure {
        channel: u8,
        pressure: u8,
    },
    /// Signed 14-bit pitch bend value in `-8192..=8191` (0 = center).
    PitchBend {
        channel: u8,
        value: i16,
    },
    Clock,
    Start,
    Continue,
    Stop,
    ActiveSensing,
}

impl MidiMessage {
    /// Parses a raw MIDI 1.0 wire packet from `midir` into a typed `MidiMessage`.
    /// Normalizes `NoteOn` with `velocity == 0` into `NoteOff` per the MIDI 1.0 spec.
    #[inline]
    pub fn parse(bytes: &[u8]) -> Option<Self> {
        let &status = bytes.first()?;

        // System real-time 1-byte messages
        match status {
            0xF8 => return Some(Self::Clock),
            0xFA => return Some(Self::Start),
            0xFB => return Some(Self::Continue),
            0xFC => return Some(Self::Stop),
            0xFE => return Some(Self::ActiveSensing),
            _ => {}
        }

        if status < 0x80 || status >= 0xF0 {
            return None;
        }

        let msg_type = status & 0xF0;
        let channel = (status & 0x0F) + 1; // 1-indexed MIDI channel 1..=16

        match msg_type {
            0x80 => {
                if bytes.len() < 3 {
                    return None;
                }
                Some(Self::NoteOff {
                    channel,
                    note: bytes[1] & 0x7F,
                    velocity: bytes[2] & 0x7F,
                })
            }
            0x90 => {
                if bytes.len() < 3 {
                    return None;
                }
                let note = bytes[1] & 0x7F;
                let velocity = bytes[2] & 0x7F;
                if velocity == 0 {
                    Some(Self::NoteOff {
                        channel,
                        note,
                        velocity: 0,
                    })
                } else {
                    Some(Self::NoteOn {
                        channel,
                        note,
                        velocity,
                    })
                }
            }
            0xA0 => {
                if bytes.len() < 3 {
                    return None;
                }
                Some(Self::PolyAftertouch {
                    channel,
                    note: bytes[1] & 0x7F,
                    pressure: bytes[2] & 0x7F,
                })
            }
            0xB0 => {
                if bytes.len() < 3 {
                    return None;
                }
                Some(Self::ControlChange {
                    channel,
                    controller: bytes[1] & 0x7F,
                    value: bytes[2] & 0x7F,
                })
            }
            0xC0 => {
                if bytes.len() < 2 {
                    return None;
                }
                Some(Self::ProgramChange {
                    channel,
                    program: bytes[1] & 0x7F,
                })
            }
            0xD0 => {
                if bytes.len() < 2 {
                    return None;
                }
                Some(Self::ChannelPressure {
                    channel,
                    pressure: bytes[1] & 0x7F,
                })
            }
            0xE0 => {
                if bytes.len() < 3 {
                    return None;
                }
                let lsb = (bytes[1] & 0x7F) as u16;
                let msb = (bytes[2] & 0x7F) as u16;
                let raw_14bit = ((msb << 7) | lsb) as i16;
                Some(Self::PitchBend {
                    channel,
                    value: raw_14bit - 8192,
                })
            }
            _ => None,
        }
    }

    #[inline]
    pub fn channel(&self) -> Option<u8> {
        match *self {
            Self::NoteOn { channel, .. }
            | Self::NoteOff { channel, .. }
            | Self::PolyAftertouch { channel, .. }
            | Self::ControlChange { channel, .. }
            | Self::ProgramChange { channel, .. }
            | Self::ChannelPressure { channel, .. }
            | Self::PitchBend { channel, .. } => Some(channel),
            _ => None,
        }
    }

    /// Applies optional chromatic transpose (in semitones) and velocity offset bias
    /// without allocating.
    #[inline]
    pub fn transformed(self, transpose_semitones: i8, velocity_bias: i8) -> Self {
        match self {
            Self::NoteOn {
                channel,
                note,
                velocity,
            } => Self::NoteOn {
                channel,
                note: (note as i16 + transpose_semitones as i16).clamp(0, 127) as u8,
                velocity: (velocity as i16 + velocity_bias as i16).clamp(1, 127) as u8,
            },
            Self::NoteOff {
                channel,
                note,
                velocity,
            } => Self::NoteOff {
                channel,
                note: (note as i16 + transpose_semitones as i16).clamp(0, 127) as u8,
                velocity,
            },
            Self::PolyAftertouch {
                channel,
                note,
                pressure,
            } => Self::PolyAftertouch {
                channel,
                note: (note as i16 + transpose_semitones as i16).clamp(0, 127) as u8,
                pressure,
            },
            other => other,
        }
    }
}

/// Lock-free routed MIDI event sent from `midir` callback threads into the
/// real-time audio engine's bounded queue.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RoutedMidiEvent {
    pub timestamp_us: u64,
    pub port_index: usize,
    pub target_track_index: usize,
    pub message: MidiMessage,
}

/// Lightweight monitor packet streamed to the React UI (`KeyMatrix` active keys,
/// velocity indicator, and armed MIDI recording capture).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MidiMonitorPacket {
    pub timestamp_us: u64,
    pub port_index: usize,
    pub port_name: String,
    pub target_track_index: usize,
    pub message: MidiMessage,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_note_on_and_normalizes_zero_velocity_to_note_off() {
        assert_eq!(
            MidiMessage::parse(&[0x92, 65, 112]),
            Some(MidiMessage::NoteOn {
                channel: 3,
                note: 65,
                velocity: 112,
            })
        );
        assert_eq!(
            MidiMessage::parse(&[0x92, 65, 0]),
            Some(MidiMessage::NoteOff {
                channel: 3,
                note: 65,
                velocity: 0,
            })
        );
    }

    #[test]
    fn parses_pitch_bend_and_control_change() {
        // Center pitch bend (0x00, 0x40 => 8192 => 0)
        assert_eq!(
            MidiMessage::parse(&[0xE0, 0x00, 0x40]),
            Some(MidiMessage::PitchBend {
                channel: 1,
                value: 0,
            })
        );
        // Sustain pedal CC64 down
        assert_eq!(
            MidiMessage::parse(&[0xB0, 64, 127]),
            Some(MidiMessage::ControlChange {
                channel: 1,
                controller: 64,
                value: 127,
            })
        );
    }

    #[test]
    fn transforms_note_with_clamped_transpose_and_velocity() {
        let msg = MidiMessage::NoteOn {
            channel: 1,
            note: 124,
            velocity: 120,
        };
        assert_eq!(
            msg.transformed(12, 20),
            MidiMessage::NoteOn {
                channel: 1,
                note: 127,
                velocity: 127,
            }
        );
    }
}
