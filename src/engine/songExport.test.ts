import test from 'node:test';
import assert from 'node:assert/strict';
import { songExportDefaults } from './songExport';
import { createEmptyStudioTracks } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';

test('Save song defaults to one stereo WAV of the mix', () => {
  assert.deepEqual(songExportDefaults(), {
    scope: 'master',
    format: 'wav-24',
    dither: 'none',
    normalizeLoudness: true,
  });
});

test('the live scratch session is an empty studio', () => {
  const state = useDawStore.getInitialState();
  assert.equal(state.projectTitle, 'Empty Studio Session');
  assert.equal(state.regions.length, 0);
  assert.deepEqual(state.tracks.map(track => track.id), createEmptyStudioTracks().map(track => track.id));
  assert.equal(state.tracks.some(track => track.id === 'trk_drums'), false);
  assert.equal(state.bpm, 120);
});
