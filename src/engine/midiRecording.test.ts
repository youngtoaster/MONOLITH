import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { createInitialRegions, createInitialTracks } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import { buildSyncPayload, engineBridge } from './tauriBridge';
import { hasSpanOverlap } from '../utils/timelineLayout';

const state = useDawStore.getState;
const snapshot = () => ({
  ...state(), bundleDir: null, playheadBeats: engineBridge.getLatestFrame().playheadBeats,
});
engineBridge.bindStateProvider(snapshot);
engineBridge.subscribeMidi(event => state().handleIncomingMidiEvent(event));

function begin(beat: number, regions = createInitialRegions()) {
  useDawStore.setState({
    regions, tracks: createInitialTracks(), isRecording: false, isPlaying: false,
    selectedTrackId: 'trk_drums', selectedRegionId: 'reg_drums_2', totalBars: 16,
    hasUnsavedChanges: false,
  });
  state().seekToBeat(beat);
  state().toggleRecord();
  assert.equal(state().isRecording, true);
}

function play(beat: number, pitch: number) {
  state().seekToBeat(beat);
  state().triggerVirtualMidiNote(pitch, 92, true);
  // Model a half-beat keypress without sleeping or relying on the machine clock.
  const attack = state().midiRouting.lastEvent!;
  state().handleIncomingMidiEvent({
    ...attack, kind: 'note_off', velocity: 0, timestampMs: attack.timestampMs + 30_000 / state().bpm,
  });
}

test('record into Groove B, keep Groove A intact and restore the note on reopen', () => {
  const regions = createInitialRegions();
  const [a, b] = regions;
  begin(10, regions);
  play(10, 60);
  state().togglePlay(); // Space finalizes recording
  assert.equal(state().isRecording, false);
  assert.equal(state().regions[0], a);
  assert.equal(state().regions[1].midiNotes!.length, b.midiNotes!.length + 1);
  assert.equal(state().hasUnsavedChanges, true);
  assert.equal(state().importMonoBundleJson(JSON.stringify(state().exportMonoBundleJson())).ok, true);
  const synced = buildSyncPayload(snapshot()).regions.find(region => region.id === b.id)!;
  assert.deepEqual(synced.midi_notes.at(-1), { pitch: 60, start_beat: 2, duration_beats: 0.5, velocity: 92 });
});

test('a single pass follows the playhead across adjacent clips and a loop wrap', () => {
  begin(7.75);
  play(7.75, 61);
  play(8, 62);
  play(0, 63);
  state().stop();
  const [a, b] = state().regions;
  assert.deepEqual(a.midiNotes!.slice(-2).map(n => [n.pitch, n.startBeat, n.durationBeats]),
    [[61, 7.75, 0.25], [63, 0, 0.5]]);
  assert.equal(b.midiNotes!.at(-1)!.pitch, 62);
  assert.equal(b.midiNotes!.at(-1)!.startBeat, 0);
});

test('punching in at the end and playing beyond a fresh clip never overwrites earlier material', () => {
  const [a, b] = createInitialRegions();
  begin(16, [a, b]);
  play(16, 64);
  play(24.5, 65);
  state().stop();
  const clips = state().regions;
  assert.equal(clips[0], a);
  assert.equal(clips[1], b);
  assert.equal(hasSpanOverlap(clips), false);
  const times = clips.slice(2).flatMap(clip => clip.midiNotes!.map(n => [n.pitch, clip.startBeat + n.startBeat]));
  assert.deepEqual(times, [[64, 16], [65, 24.5]]);
});

test('an empty recording clip fits inside a fractional gap without covering either neighbor', () => {
  const [a, b] = createInitialRegions();
  a.durationBeats = 7.5;
  begin(7.75, [b, a]);
  play(7.75, 66);
  state().stop();
  assert.equal(hasSpanOverlap(state().regions), false);
  const gap = state().regions.find(r => r.id === state().selectedRegionId)!;
  assert.equal(gap.startBeat, 7.5);
  assert.equal(gap.durationBeats, 0.5);
  assert.equal(gap.midiNotes![0].startBeat, 0.25);
  assert.equal(gap.midiNotes![0].durationBeats, 0.25);
  state().clearToast();
});

test('desktop Tauri channel records the Rust router packets into the selected clip', async t => {
  // The native router test serializes these same packets, including the
  // microsecond timestamp and the nested tagged MidiMessage.
  const packets = JSON.parse(readFileSync('tests/fixtures/midi-monitor.json', 'utf8'));
  const callbacks = new Map<number, (data: unknown) => void>();
  let deliver!: (data: unknown) => void;
  let route: { active_track_key: number; channel_filter: number; transpose_semitones: number; velocity_bias: number; midi_thru: boolean } | undefined;
  const graphs: { midi_track_keys: number[]; tracks: { id: string }[] }[] = [];
  let reflectVirtual = false;
  const virtual: number[][] = [];
  let index = 0;
  const send = (message: unknown, key = route!.active_track_key) =>
    deliver({ index: index++, message: { ...(message as object), target_track_key: key } });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { __TAURI_INTERNALS__: {
      transformCallback(fn: (data: unknown) => void) {
        const id = callbacks.size + 1;
        callbacks.set(id, fn);
        return id;
      },
      async invoke(cmd: string, args: { onEvent: { id: number }; config: typeof route; bytes: number[]; payload: typeof graphs[number] }) {
        if (cmd === 'set_midi_routing') route = args.config;
        if (cmd === 'sync_daw_session') graphs.push(args.payload);
        if (cmd === 'send_virtual_midi') {
          virtual.push(args.bytes);
          if (reflectVirtual) {
            const [status, note, velocity] = args.bytes;
            send({
              timestamp_us: 4_000_000 + index * 500_000, port_index: 99, port_name: 'Virtual keyboard',
              message: { kind: status >> 4 === 9 ? 'note_on' : 'note_off', note, velocity, channel: (status & 15) + 1 },
            });
          }
        }
        if (cmd === 'start_midi_monitor_stream') deliver = callbacks.get(args.onEvent.id)!;
      },
    } },
  });
  t.after(() => {
    state().stop();
    state().clearToast();
    engineBridge.stop();
    Reflect.deleteProperty(globalThis, 'window');
  });
  await engineBridge.start();
  const regions = createInitialRegions();
  begin(10, regions);
  const drumsKey = route?.active_track_key;
  assert.ok(drumsKey);
  assert.deepEqual(route, {
    active_track_key: drumsKey, channel_filter: 0, transpose_semitones: 0, velocity_bias: 0, midi_thru: true,
  });
  send(packets[0]);
  assert.equal(state().midiRouting.lastEvent?.timestampMs, 1234);
  assert.equal(state().midiRouting.lastEvent?.portIndex, 1);
  assert.deepEqual(state().midiRouting.activeNotes, [60]);
  assert.equal(state().regions[0], regions[0]);
  assert.equal(state().regions[1].midiNotes!.length, regions[1].midiNotes!.length + 1);
  assert.equal(state().regions[1].midiNotes!.at(-1)?.velocity, 102);
  send(packets[1]);
  assert.equal(state().regions[1].midiNotes!.at(-1)?.durationBeats, 1 / 16);
  assert.deepEqual(state().midiRouting.activeNotes, []);
  send(packets[2]);
  assert.equal(state().midiRouting.sustainDown, true);
  send(packets[3]);
  assert.equal(state().midiRouting.lastEvent?.kind, 'pitch_bend');
  assert.equal(state().midiRouting.lastEvent?.value, 0);
  send(packets[4]);
  assert.equal(state().midiRouting.lastEvent?.kind, 'note_off');
  const lastEvent = state().midiRouting.lastEvent;
  send(packets[0], 999);
  send({ ...packets[0], message: { kind: 'clock' } });
  assert.equal(state().midiRouting.lastEvent, lastEvent);

  // Native inject_virtual_bytes runs the same transpose and velocity curve
  // as a hardware packet. Its input must be the raw virtual key, not shaped twice.
  state().updateMidiRouting({ channelFilter: 7, transposeSemitones: 3, velocityBias: -12 });
  state().triggerVirtualMidiNote(60, 92, true);
  state().triggerVirtualMidiNote(60, 0, false);
  assert.deepEqual(virtual, [[0x96, 60, 92], [0x86, 60, 0]]);

  // Both targets are armed. The old index would accept the performance on
  // the wrong strip rather than merely dropping it.
  state().stop();
  useDawStore.setState({
    ...useDawStore.getInitialState(), regions: createInitialRegions(),
    tracks: createInitialTracks().map(trk => trk.id === 'trk_808' ? { ...trk, recordArm: true } : trk),
  }, true);
  state().selectTrack('trk_808');
  state().seekToBeat(2);
  state().toggleRecord();
  assert.equal(state().activeRecordTrackId, 'trk_808');
  const key = route?.active_track_key;
  assert.ok(key && key !== drumsKey);
  await engineBridge.syncSession(true);
  assert.equal(graphs.at(-1)!.midi_track_keys[1], key);

  const packet = (index: number, note: number, timestamp_us: number) =>
    ({ ...packets[index], timestamp_us, message: { ...packets[index].message, note } });
  send(packet(0, 101, 2_000_000));
  assert.deepEqual(state().midiRouting.activeNotes, [101]);
  state().moveTimelineTrack('trk_808', 'trk_drums', false);
  // Key-up could come before the native graph has received the new order.
  send(packet(1, 101, 2_500_000), key);
  await engineBridge.syncSession(true);
  assert.equal(graphs.at(-1)!.midi_track_keys[0], key);
  assert.equal(graphs.at(-1)!.tracks[0].id, 'trk_808');
  assert.equal(route?.active_track_key, key);
  assert.equal(state().activeRecordTrackId, 'trk_808');
  assert.deepEqual(state().midiRouting.activeNotes, []);

  reflectVirtual = true;
  state().seekToBeat(4);
  state().triggerVirtualMidiNote(102, 110, true);
  assert.deepEqual(state().midiRouting.activeNotes, [102]);
  state().triggerVirtualMidiNote(102, 0, false);
  assert.deepEqual(state().midiRouting.activeNotes, []);
  state().stop();
  for (const note of [101, 102]) {
    const captured = state().regions.flatMap(clip => (clip.midiNotes ?? [])
      .filter(n => n.pitch === note).map(n => ({ ...n, trackId: clip.trackId })));
    assert.equal(captured.length, 1);
    assert.equal(captured[0].trackId, 'trk_808');
    assert.ok(captured[0].durationBeats > 0.5);
  }
  state().undo(); // take
  state().undo(); // reorder
  await engineBridge.syncSession(true);
  assert.equal(graphs.at(-1)!.midi_track_keys[1], key);
  state().redo(); // reorder
  await engineBridge.syncSession(true);
  assert.equal(graphs.at(-1)!.midi_track_keys[0], key);
  assert.equal(route?.active_track_key, key);
  assert.ok(state().importMonoBundleJson(state().exportMonoBundleJson()).ok);
  assert.notEqual(route?.active_track_key, key); // same document, new native identities
  send(packet(0, 103, 6_000_000), key);
  assert.equal(state().midiRouting.lastEvent, null);
});

test('record follows the manually routed instrument when several MIDI tracks are armed', () => {
  const regions = createInitialRegions();
  const tracks = createInitialTracks().map(t => t.id === 'trk_808' ? { ...t, recordArm: true } : t);
  useDawStore.setState({ ...useDawStore.getInitialState(), regions, tracks }, true);
  const routing = {
    activeTrackId: 'trk_808', channelFilter: 7, transposeSemitones: 3, velocityBias: -12, midiThru: false,
  };
  state().updateMidiRouting(routing);
  state().seekToBeat(0);
  state().toggleRecord();
  assert.equal(state().activeRecordTrackId, 'trk_808');
  play(0, 60);
  state().stop();
  assert.equal(state().regions[0], regions[0]);
  const bass = state().regions.find(r => r.trackId === 'trk_808')!;
  const note = bass.midiNotes!.at(-1)!;
  assert.equal(note.pitch, 63);
  assert.equal(note.velocity, 80);
  for (const [key, value] of Object.entries(routing)) {
    assert.equal(state().midiRouting[key as keyof typeof routing], value);
  }
  assert.equal(state().midiRouting.lastEvent?.channel, 7);
  state().clearToast();
});

test('without an armed track, Record arms the selected instrument only', () => {
  const regions = createInitialRegions();
  const tracks = createInitialTracks().map(t => ({ ...t, recordArm: false }));
  useDawStore.setState({ ...useDawStore.getInitialState(), regions, tracks }, true);
  const bass = regions.find(r => r.trackId === 'trk_808')!;
  state().selectRegion(bass.id);
  state().seekToBeat(0);
  state().toggleRecord();
  assert.deepEqual(state().tracks.filter(t => t.recordArm).map(t => t.id), ['trk_808']);
  play(0, 60);
  state().stop();
  assert.equal(state().regions.find(r => r.id === bass.id)?.midiNotes?.length, bass.midiNotes!.length + 1);
  state().clearToast();
});

test('a conflict between explicit MIDI input and armed track is not a silent empty take', () => {
  useDawStore.setState({
    ...useDawStore.getInitialState(),
    tracks: createInitialTracks(),
    regions: createInitialRegions(),
  }, true);
  state().updateMidiRouting({ activeTrackId: 'trk_808', channelFilter: 7 });
  state().toggleRecord();
  assert.equal(state().isRecording, false);
  assert.equal(state().midiRouting.activeTrackId, 'trk_808');
  assert.equal(state().midiRouting.channelFilter, 7);
  assert.match(state().toastMessage!, /Arm Sub 808 Bass or route MIDI to Studio Drum Kit/);
  state().clearToast();
});
