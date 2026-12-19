import test from 'node:test';
import assert from 'node:assert/strict';
import { createLanSessionHost } from './lanSessionHost';
import { useDawStore } from '../store/useDawStore';
import { engineBridge } from './tauriBridge';

test('host store applies exactly one named fader, keeps local links and safeguards project operations', async () => {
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
    const first = await host.execute(message('fader',{kind:'set-track-volume',trackId:target,db:-12}));
    assert.equal(first?.result.status,'applied');
    assert.deepEqual(sent,[a.id]);
    assert.deepEqual(useDawStore.getState().tracks.filter(t=>[a.id,b.id].includes(t.id)).map(t=>t.faderDb),[-12,0]);
    assert.equal(useDawStore.getState().canUndo,true);
    assert.equal(useDawStore.getState().hasUnsavedChanges,true);
    for (const flag of ['savingProject','recordingTransition','isRecording','audioConfigBusy','workspaceModalOpen'] as const) {
      useDawStore.setState({[flag]:true});
      assert.equal(host.snapshot()!.session.writable,false);
      assert.equal((await host.execute(message(flag,{kind:'set-track-mute',trackId:target,value:true})))?.result.status,'rejected');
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

test('absolute transport awaits native acknowledgement and never arms, toggles, or queues a second gesture', async () => {
  const initial = useDawStore.getState();
  const prior = { ready:engineBridge.canCompanionTransport, apply:engineBridge.applyCompanionTransport,
    legacy:engineBridge.sendTransport };
  const calls: unknown[][] = [];
  let reply: ((ok: boolean) => void) | undefined;
  let ready = true;
  engineBridge.canCompanionTransport = () => ready;
  engineBridge.applyCompanionTransport = (command, playing, beat) => {
    calls.push([command,playing,beat]);
    return new Promise(resolve => { reply=resolve; });
  };
  engineBridge.sendTransport = () => { throw Error('legacy transport should not be invoked'); };
  try {
    useDawStore.setState({bootReady:true,isPlaying:false,isRecording:false,workspaceModalOpen:false,sessionAudio:null,totalBars:4,timeSigNum:4});
    const host = createLanSessionHost();
    const command = (id: string, action: unknown) => ({version:1,type:'command',commandId:id,command:action,
      sessionId:host.sessionId,revision:host.snapshot()!.revision});
    assert.deepEqual(host.snapshot()!.session.capabilities.slice(-3),['play','stop','seek']);
    assert.equal((await host.execute(command('bad-seek',{kind:'seek',beat:17})))?.result.status,'rejected');
    const request = command('play-1',{kind:'play'});
    const playing = host.execute(request);
    assert.equal(useDawStore.getState().isPlaying,false);
    assert.equal(host.snapshot()!.session.writable,false);
    assert.equal((await host.execute(command('concurrent',{kind:'stop'})))?.result.status,'rejected');
    assert.deepEqual(calls,[['play',false,undefined]]);
    reply?.(true);
    assert.equal((await playing)?.result.status,'applied');
    assert.equal(useDawStore.getState().isPlaying,true);
    assert.equal((await host.execute(request))?.result.status,'rejected');
    assert.equal((await host.execute(command('seek-playing',{kind:'seek',beat:0})))?.result.status,'rejected');
    assert.ok(!host.snapshot()!.session.capabilities.includes('seek'));

    const pause = host.execute(command('pause-1',{kind:'pause'}));
    assert.deepEqual(calls.at(-1),['pause',true,undefined]);
    reply?.(false);
    assert.equal((await pause)?.result.status,'rejected');
    assert.equal(useDawStore.getState().isPlaying,true);
    useDawStore.setState({isRecording:true});
    assert.equal((await host.execute(command('stop-record',{kind:'stop'})))?.result.status,'rejected');
    assert.equal(calls.length,2);

    useDawStore.setState({isRecording:false});
    ready = false;
    assert.equal((await host.execute(command('not-synced',{kind:'stop'})))?.result.status,'rejected');
    ready = true;
    const stop = host.execute(command('stop-safe',{kind:'stop'}));
    reply?.(true);
    assert.equal((await stop)?.result.status,'applied');
    assert.equal(useDawStore.getState().isPlaying,false);
    assert.equal(useDawStore.getState().isRecording,false);
    assert.deepEqual(calls.at(-1),['stop',true,undefined]);
    assert.equal(useDawStore.getState().hasUnsavedChanges,initial.hasUnsavedChanges);
    host.stop();
  } finally {
    useDawStore.setState(initial,true);
    engineBridge.canCompanionTransport=prior.ready;
    engineBridge.applyCompanionTransport=prior.apply;
    engineBridge.sendTransport=prior.legacy;
  }
});
