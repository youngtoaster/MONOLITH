import test from 'node:test';
import assert from 'node:assert/strict';
import { createLanSessionHost } from './lanSessionHost';
import { useDawStore } from '../store/useDawStore';
import { engineBridge } from './tauriBridge';

test('host store applies exactly one named fader, keeps local links and safeguards project operations', () => {
  const before = useDawStore.getState();
  const previousSend = engineBridge.sendTrackChannel;
  const sent: string[] = [];
  engineBridge.sendTrackChannel = track => { sent.push(track.id); };
  try {
    const candidates = before.tracks.filter(t => t.kind === 'audio' || t.kind === 'midi').slice(0, 2);
    assert.equal(candidates.length, 2);
    const [a,b] = candidates;
    useDawStore.setState({ bootReady: true, tracks: before.tracks.map(t =>
      [a.id,b.id].includes(t.id) ? {...t, groupId:'A', faderDb:0} : t),
      selectedTrackIds:[a.id,b.id], selectedTrackId:a.id, isRecording:false, savingProject:false,
      workspaceModalOpen:false, sessionAudio:null });
    const host = createLanSessionHost();
    const initial = host.snapshot()!;
    assert.equal(initial.session.writable,true);
    const target = initial.session.selectedTrackId!;
    const message = (id: string, command: unknown) => ({version:1,type:'command',commandId:id,
      command,sessionId:host.sessionId, revision:host.snapshot()!.revision});
    const first = host.execute(message('fader',{kind:'set-track-volume',trackId:target,db:-12}));
    assert.equal(first?.result.status,'applied');
    assert.deepEqual(sent,[a.id]);
    assert.deepEqual(useDawStore.getState().tracks.filter(t=>[a.id,b.id].includes(t.id)).map(t=>t.faderDb),[-12,0]);
    assert.equal(useDawStore.getState().canUndo,true);
    assert.equal(useDawStore.getState().hasUnsavedChanges,true);
    for (const flag of ['savingProject','recordingTransition','isRecording','audioConfigBusy','workspaceModalOpen'] as const) {
      useDawStore.setState({[flag]:true});
      assert.equal(host.snapshot()!.session.writable,false);
      assert.equal(host.execute(message(flag,{kind:'set-track-mute',trackId:target,value:true}))?.result.status,'rejected');
      useDawStore.setState({[flag]:false});
    }
    host.stop();
    assert.equal(host.snapshot(),null);
    assert.deepEqual(sent,[a.id]);
  } finally {
    useDawStore.setState(before,true);
    engineBridge.sendTrackChannel = previousSend;
  }
});
