import test from 'node:test';
import assert from 'node:assert/strict';
import { useDawStore } from '../store/useDawStore';

test('session sections and mix balances survive project round-trip, recall and undo', () => {
  const state = useDawStore.getState;
  const channel = state().tracks[0];
  state().snapshotMix('Reference balance');
  state().captureSection('Chorus', false);
  const saved = state().exportMonoBundleJson();
  assert.equal(saved.session.notebook?.sections[0].end, state().loopEndBeat);
  assert.equal(state().importMonoBundleJson(JSON.stringify(saved)).ok, true);
  const mix = state().notebook.mixes[0];
  state().updateTrack(channel.id, {faderDb:-42,pan:0.27});
  state().recallMix(mix.id);
  assert.equal(state().tracks[0].faderDb,channel.faderDb);
  assert.equal(state().tracks[0].pan,channel.pan);
  state().undo();
  assert.equal(state().tracks[0].faderDb,-42);
  delete saved.session.notebook;
  state().importMonoBundleJson(JSON.stringify(saved));
  assert.deepEqual(state().notebook, { sections:[], mixes:[] });
});

test('stem crossfade aligns the incoming clip, survives save and undoes in one step', () => {
  const state = useDawStore.getState;
  const [a,b] = state().regions.slice(0,2).map((r,i)=>({...r, kind:'audio' as const,trackId:state().tracks[i].id}));
  useDawStore.setState({regions:[a,b]});
  const length=Math.min(1,a.durationBeats,b.durationBeats);
  state().colorTrack(a.trackId,'#798aff');
  assert.equal(state().regions.find(r=>r.id===a.id)?.color,'#798aff');
  state().crossfadeClips(a.id,b.id,length,true);
  const saved=state().exportMonoBundleJson().regions;
  assert.equal(saved.find(r=>r.id===b.id)?.startBeat,a.startBeat+a.durationBeats-length);
  assert.equal(saved.find(r=>r.id===b.id)?.fadeInCurve,-1);
  assert.equal(saved.find(r=>r.id===a.id)?.fadeOutBeats,length);
  state().undo();
  assert.equal(state().regions.find(r=>r.id===b.id)?.startBeat,b.startBeat);
});
