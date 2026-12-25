import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialRegions, createInitialTracks } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';

const state = useDawStore.getState;
const device = () => state().audioSettings.midiInputs[0];
const toggle = () => state().toggleMidiInputPort('3');
const port = { index: 3, name: 'USB stage piano', connected: false };

function setup(t: test.TestContext, connected = false) {
  const native = {
    connected,
    connect: async (): Promise<typeof port> => { native.connected = true; return { ...port, connected: true }; },
    disconnect: async () => { native.connected = false; },
    scan: async () => [{ ...port, connected: native.connected }],
    calls: [] as string[],
  };
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { __TAURI_INTERNALS__: {
      async invoke(cmd: string, args: { portIndex: number }) {
        native.calls.push(cmd);
        switch (cmd) {
          case 'get_audio_inventory': return { input_devices: [], output_devices: [] };
          case 'get_midi_inputs': return native.scan();
          case 'connect_midi_input':
            assert.equal(args.portIndex, 3);
            return native.connect();
          case 'disconnect_midi_input':
            assert.equal(args.portIndex, 3);
            return native.disconnect();
        }
      },
    } },
  });
  const initial = useDawStore.getInitialState();
  useDawStore.setState({
    ...initial, tracks: createInitialTracks(), regions: createInitialRegions(),
    selectedTrackId: 'trk_drums', selectedRegionId: 'reg_drums_1',
    audioSettings: {
      ...initial.audioSettings, midiInputs: [{ id: '3', name: port.name, enabled: connected }],
    },
  }, true);
  t.after(() => {
    state().clearToast();
    Reflect.deleteProperty(globalThis, 'window');
  });
  return native;
}

test('a busy MIDI controller is not reported connected; retry and disconnect reflect native state', async t => {
  const native = setup(t);
  const connect = native.connect;
  native.connect = async () => { throw new Error('Device is in use by another app'); };
  await toggle();
  assert.equal(device().enabled, false);
  assert.match(state().midiPortError!, /Device is in use/);
  assert.doesNotMatch(state().toastMessage!, /^Connected/);
  native.connect = connect;
  await toggle();
  assert.equal(device().enabled, true);
  assert.equal(state().midiPortError, null);
  assert.match(state().toastMessage!, /^Connected/);
  const disconnect = native.disconnect;
  native.disconnect = async () => { throw new Error('Port is busy'); };
  await toggle();
  assert.equal(device().enabled, true);
  assert.match(state().midiPortError!, /Port is busy/);
  native.disconnect = disconnect;
  await toggle();
  assert.equal(device().enabled, false);
  assert.match(state().toastMessage!, /^Disconnected/);
});

test('pending MIDI toggles cannot double-submit or be undone by an earlier device scan', async t => {
  const native = setup(t);
  let connected!: () => void;
  let scanned!: () => void;
  native.scan = () => new Promise(resolve => { scanned = () => resolve([port]); });
  native.connect = () => new Promise(resolve => {
    connected = () => resolve({ ...port, connected: true });
  });
  const oldScan = state().refreshHardwareInventory();
  const connecting = toggle();
  assert.equal(state().midiPortBusy, '3');
  assert.equal(device().enabled, false);
  await toggle();
  assert.equal(native.calls.filter(cmd => cmd.endsWith('_midi_input')).length, 1);
  connected();
  await connecting;
  scanned();
  await oldScan;
  assert.equal(state().midiPortBusy, null);
  assert.equal(device().enabled, true);
});

test('a lost reply reconciles with the real controller state; failed rescans retain the last confirmed state', async t => {
  const native = setup(t);
  native.connect = async () => {
    native.connected = true;
    throw new Error('Lost reply');
  };
  await toggle();
  assert.equal(device().enabled, true);
  assert.match(state().midiPortError!, /Lost reply/);
  native.disconnect = async () => { throw new Error('Cannot disconnect'); };
  native.scan = async () => { throw new Error('Scanner unavailable'); };
  await toggle();
  assert.equal(device().enabled, true);
  assert.equal(state().midiPortBusy, null);
  assert.match(state().midiPortError!, /Cannot disconnect/);
});

test('a negative MIDI acknowledgement does not become a success toast', async t => {
  const native = setup(t);
  native.connect = async () => port;
  await toggle();
  assert.equal(device().enabled, false);
  assert.ok(state().midiPortError);
  assert.doesNotMatch(state().toastMessage!, /^Connected/);
});

test('a failed hardware refresh keeps the last known MIDI state and clears the alert on retry', async t => {
  const native = setup(t, true);
  const scan = native.scan;
  native.scan = async () => { throw new Error('Scanner unavailable'); };
  await state().refreshHardwareInventory();
  assert.equal(device().enabled, true);
  assert.match(state().midiPortError!, /Scanner unavailable/);
  native.scan = scan;
  native.connected = false;
  await state().refreshHardwareInventory();
  assert.equal(device().enabled, false);
  assert.equal(state().midiPortError, null);
});

test('only a confirmed disconnect ends held notes on the routed instrument', async t => {
  const native = setup(t, true);
  const disconnect = native.disconnect;
  native.disconnect = async () => { throw new Error('Busy'); };
  state().seekToBeat(0);
  state().toggleRecord();
  state().handleIncomingMidiEvent({
    kind: 'note_on', timestampMs: 400, note: 61, velocity: 50, channel: 1,
    portName: port.name, portIndex: port.index, targetTrackId: 'trk_drums',
  });
  state().seekToBeat(1);
  await toggle();
  assert.deepEqual(state().midiRouting.activeNotes, [61]);
  native.disconnect = disconnect;
  state().seekToBeat(2.75);
  await toggle();
  assert.deepEqual(state().midiRouting.activeNotes, []);
  state().stop();
  assert.equal(state().regions[0].midiNotes!.at(-1)?.durationBeats, 2.75);
});
