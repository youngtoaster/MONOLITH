import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_REFERENCE_TRACK } from '../data/defaultSession';
import { engineBridge } from './tauriBridge';
import { useDawStore } from '../store/useDawStore';

const state = useDawStore.getState;

function setup(t: test.TestContext) {
  useDawStore.setState({
    ...useDawStore.getInitialState(),
    referenceTrack: {
      ...DEFAULT_REFERENCE_TRACK, loaded: true, activeB: false, name: 'Reference.wav',
      filePath: 'audio/ref.wav', gainOffsetDb: -2, integratedLufs: -12,
    },
  }, true);
  t.after(() => state().clearToast());
}

test('typing and undoing lyrics never clone the session or change an auditioned reference', t => {
  setup(t);
  const tracks = state().tracks;
  const regions = state().regions;
  const clone = t.mock.method(globalThis, 'structuredClone');
  const channels = t.mock.method(engineBridge, 'sendTrackChannel');
  state().setLyrics('V');
  state().setLyrics('Verse');
  state().setLyrics('Verse\nChorus');
  assert.equal(state().commandHistory.past.length, 1);
  state().toggleReferenceAB();
  const reference = state().referenceTrack;
  assert.equal(reference.activeB, true);
  state().undo();
  assert.equal(state().notebook.lyrics ?? '', '');
  assert.equal(state().referenceTrack, reference);
  state().redo();
  assert.equal(state().notebook.lyrics, 'Verse\nChorus');
  assert.equal(state().referenceTrack, reference);
  assert.equal(state().tracks, tracks);
  assert.equal(state().regions, regions);
  assert.equal(channels.mock.callCount(), 0);
  assert.equal(clone.mock.callCount(), 0);
  assert.equal(state().exportMonoBundleJson().session.notebook?.lyrics, 'Verse\nChorus');
});

test('undoing only words preserves the current selection, live keys and other notebook sections', t => {
  setup(t);
  state().setLyrics('Draft');
  const section = { id: 'v', name: 'Verse', start: 0, end: 8 };
  const selected = state().tracks[1].id;
  useDawStore.setState({
    notebook: { ...state().notebook, sections: [section] },
    selectedTrackId: selected, selectedTrackIds: [selected],
  });
  const route = t.mock.method(engineBridge, 'setMidiRouting');
  state().undo();
  assert.deepEqual(state().notebook.sections, [section]);
  assert.equal(state().selectedTrackId, selected);
  state().redo();
  assert.equal(state().notebook.lyrics, 'Draft');
  assert.equal(route.mock.callCount(), 0);
});

test('jumps across mixed lyric and tempo edits keep words, tempo and cursor aligned', t => {
  setup(t);
  const start = state().bpm;
  state().setLyrics('Verse 1');
  state().setBpm(115);
  state().setLyrics('Verse 2');
  state().setBpm(118);
  state().setLyrics('Chorus');
  const expected = [['', start], ['Verse 1', start], ['Verse 1', 115], ['Verse 2', 115], ['Verse 2', 118], ['Chorus', 118]];
  for (const i of [0, 5, 2, 4, 1, 3, 0, 4, 2, 5]) {
    state().jumpHistoryTo(i);
    assert.deepEqual([state().notebook.lyrics ?? '', state().bpm], expected[i], 'cursor ' + i);
    assert.equal(state().commandHistory.past.length, i);
  }
});

test('typing back to an empty draft leaves no undo step; a fresh line drops stale redo', t => {
  setup(t);
  state().setLyrics('Scratch');
  state().setLyrics('');
  assert.equal(state().canUndo, false);
  state().setLyrics('Before');
  state().undo();
  assert.equal(state().canRedo, true);
  state().setLyrics('New line');
  assert.equal(state().canRedo, false);
  assert.equal(state().notebook.lyrics, 'New line');
});

test('a transaction containing both notes and tempo remains one complete undo command', t => {
  setup(t);
  const tempo = state().bpm;
  state().beginHistoryTransaction('Verse production');
  state().setLyrics('First line');
  state().setBpm(114);
  state().commitHistoryTransaction();
  assert.equal(state().commandHistory.past.length, 1);
  state().undo();
  assert.equal(state().bpm, tempo);
  assert.equal(state().notebook.lyrics, undefined);
  state().redo();
  assert.equal(state().bpm, 114);
  assert.equal(state().notebook.lyrics, 'First line');
});

test('typing immediately after Redo starts a new undo step', t => {
  setup(t);
  t.mock.method(Date, 'now', () => 1200);
  state().setLyrics('First line');
  state().undo();
  state().redo();
  state().setLyrics('First line, continued');
  state().undo();
  assert.equal(state().notebook.lyrics, 'First line');
});
