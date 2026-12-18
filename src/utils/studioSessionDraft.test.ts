import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectPortableStudioDraft, makePortableStudioDraft, studioJoinBlocker } from './studioSessionDraft';
import type { DawHistorySnapshot } from './commandHistory';

const context = { bootReady: true, currentBundleDir: null, scratchBundleDir: null, restartRevision: null,
  projectNamedByUser: false, hasUnsavedChanges: false, canUndo: false, canRedo: false,
  isPlaying: false, isRecording: false, savingProject: false };
const blank: DawHistorySnapshot = {
  projectTitle: 'Studio', bpm: 120, timeSigNum: 4, timeSigDen: 4, keyRoot: 'C', keyScale: 'Major',
  totalBars: 16, loopEnabled: false, loopStartBeat: 0, loopEndBeat: 16, notebook: {sections: [], mixes: []},
  tracks: [], regions: [], sourceBeats: [], referenceTrack: { loaded: false, activeB: false, name: '', filePath: '',
    integratedLufs: 0, mixIntegratedLufs: 0, autoLoudnessMatch: false, gainOffsetDb: 0 },
};

test('join refuses dirty, clean bound, restored and recording documents without changing them', () => {
  assert.equal(studioJoinBlocker(context), null);
  for (const entries of [{hasUnsavedChanges: true}, {currentBundleDir: 'existing'}, {scratchBundleDir: 'scratch'},
    {isRecording: true}, {savingProject: true}, {canRedo: true}, {restartRevision: 'receipt'}, {bootReady: false}]) {
    assert.ok(studioJoinBlocker({...context, ...entries}));
  }
  assert.ok(studioJoinBlocker(context, true));
});

test('the initial network draft never permits media or native plugin paths', () => {
  assert.deepEqual(makePortableStudioDraft(blank), blank);
  const localTrack = { id: 'one', name: 'MIDI', index: 0, kind: 'midi',
    inputSource: 'Private hardware label', inputMonitor: true, recordArm: true,
    automationLanes: [], sends: [], inserts: [] } as unknown as DawHistorySnapshot['tracks'][number];
  const local = {...blank, tracks: [localTrack]};
  assert.equal(inspectPortableStudioDraft(local), null);
  const portable = makePortableStudioDraft(local);
  assert.equal(portable?.tracks[0].inputSource, 'None');
  assert.equal(portable?.tracks[0].recordArm, false);
  assert.equal(localTrack.inputSource, 'Private hardware label');
  assert.equal(inspectPortableStudioDraft({...blank, referenceTrack:{...blank.referenceTrack,filePath:'private.wav'}}), null);
  assert.equal(makePortableStudioDraft({...local, tracks:[{...localTrack,
    inserts:[{kind:'external', externalPath:'not-authorized'}] as typeof localTrack.inserts}]}), null);
  assert.equal(inspectPortableStudioDraft({...blank, regions:[{kind:'audio'}]}), null);
});
