import test from 'node:test';
import assert from 'node:assert/strict';
import { LanSessionAuthority, readLanHostMessage, readLanSessionCommand, type LanSessionSource } from './lanSessionProtocol';

function fixture(): LanSessionSource {
  return { generation: 1, title: 'C:\\Music\\private-session.monolith', bpm: 118, timeSigNum: 4, timeSigDen: 4,
    totalBars: 64, playing: false, selectedTrackId: 'private-host-track', writable: true,
    tracks: [{ id: 'private-host-track', name: 'Beats', kind: 'audio', color: '#123456', mute: false, solo: false, faderDb: 0,
      inserts: [{ filePath: 'C:\\Plugins\\private.dll', blob: 'private-preset' }] } as LanSessionSource['tracks'][number]],
    regions: [{ id: 'private-host-clip', trackId: 'private-host-track', name: '/Users/mix/private.wav', kind: 'audio',
      color: '#112233', startBeat: 3, durationBeats: 5, wavPath: '/Users/mix/private.wav', peaks: [0.3] } as LanSessionSource['regions'][number]],
  };
}
const packet = (revision: number, command: unknown, commandId = 'test-1', sessionId = 'test-session') =>
  ({ version: 1, type: 'command', sessionId, revision, commandId, command });

test('projection contains only bounded layout and aliases; refuses unknown incoming fields', () => {
  const src = fixture();
  const auth = new LanSessionAuthority({read: () => src, apply: () => false}, 'test-session');
  const msg = auth.snapshot()!;
  assert.deepEqual(readLanHostMessage(JSON.parse(JSON.stringify(msg))), msg);
  assert.equal(msg.session.title, 'Studio Session');
  assert.equal(msg.session.regions[0].name, 'Clip');
  assert.equal(msg.session.selectedTrackId, 't1');
  assert.equal(msg.session.regions[0].id, 'r1');
  assert.doesNotMatch(JSON.stringify(msg), /private|wavPath|peaks|inserts|blob|generation/);
  assert.equal(readLanHostMessage({ ...msg, session: { ...msg.session, tracks: [{ ...msg.session.tracks[0], path: 'reject' }] } }), null);
});

test('ordered commands cannot replay, cross sessions, import, exceed bounds or mutate during host barriers', async () => {
  const src = fixture();
  const applied: unknown[] = [];
  const auth = new LanSessionAuthority({read: () => src, apply: (_gen, command) => {
    applied.push(command);
    if (command.kind === 'set-tempo') src.bpm = command.bpm;
    return true;
  }}, 'test-session');
  const first = auth.snapshot()!;
  const req = packet(first.revision, {kind:'set-tempo',bpm:130});
  const result = (await auth.execute(req))!;
  assert.equal(result.result.status, 'applied');
  assert.equal(result.snapshot.session.bpm, 130);
  assert.equal((await auth.execute(req))?.result.status, 'rejected');
  assert.equal((await auth.execute(packet(first.revision, {kind:'set-tempo',bpm:131}, 'other')))?.result.status, 'stale');
  assert.equal(await auth.execute(packet(result.snapshot.revision, {kind:'set-tempo',bpm:131}, 'other', 'different')), null);
  for (const command of [{kind:'delete-project'}, {kind:'set-tempo',bpm:300},
    {kind:'set-tempo',bpm:NaN}, {kind:'select-track',trackId:'private-host-track'},
    {kind:'set-track-mute',trackId:'t1',value:'true'}, {kind:'set-track-volume',trackId:'t1',db:-73},
    {kind:'set-track-volume',trackId:'t1',db:2,path:'/Users/private.wav'}]) {
    assert.equal(readLanSessionCommand(packet(result.snapshot.revision,command)), null);
  }
  const at = auth.snapshot()!.revision;
  assert.equal((await auth.execute(packet(at,{kind:'select-track',trackId:'t1'},'select')))?.result.status,'applied');
  assert.deepEqual(applied[1],{kind:'select-track',trackId:'private-host-track'});
  src.writable = false;
  assert.equal((await auth.execute(packet(auth.snapshot()!.revision,{kind:'set-tempo',bpm:98},'busy')))?.result.status,'rejected');
  src.generation += 1;
  assert.equal(auth.snapshot(), null);
  src.generation -= 1;
  assert.equal(auth.snapshot(), null);
  assert.equal(applied.length,2);
});

test('large multibyte project is bounded to transport frame and flags truncation', () => {
  const src = fixture();
  const name = 'ㇰ'.repeat(48);
  src.title = name;
  src.tracks = Array.from({length: 100}, (_,i) => ({id:'track-'+i,name,kind:'audio',color:'#123456',mute:false,solo:false,faderDb:0}));
  src.regions = Array.from({length: 600}, (_,i) => ({id:'clip-'+i,trackId:'track-0',name,kind:'audio',color:'#123456',startBeat:999900.1234,durationBeats:99.12345}));
  const msg = new LanSessionAuthority({read: () => src, apply: () => false}, 'test-session').snapshot()!;
  assert.ok(msg.session.truncated);
  assert.equal(msg.session.tracks.length,64);
  assert.equal(msg.session.regions.length,128);
  assert.ok(Buffer.byteLength(JSON.stringify(msg)) < 60*1024);
});

test('seek only travels when advertised and advances a revision even without a visual state change', async () => {
  const src = fixture();
  const sent: unknown[] = [];
  src.capabilities = ['seek'];
  const auth = new LanSessionAuthority({read: () => src, apply: (_generation, command) => {
    sent.push(command); return true;
  }}, 'test-session');
  const first = auth.snapshot()!;
  for (const bad of [{kind:'seek',beat:-1}, {kind:'seek',beat:1_000_001}, {kind:'seek',beat:'4'}, {kind:'pause',toggle:true}]) {
    assert.equal(readLanSessionCommand(packet(first.revision,bad)),null);
  }
  assert.equal((await auth.execute(packet(first.revision,{kind:'play'},'not-advertised')))?.result.status,'rejected');
  const allowed = await auth.execute(packet(first.revision,{kind:'seek',beat:2.75},'seek-1'));
  assert.equal(allowed?.result.status,'applied');
  assert.equal(allowed?.snapshot.revision,first.revision+1);
  assert.equal((await auth.execute(packet(first.revision,{kind:'seek',beat:1},'stale-seek')))?.result.status,'stale');
  assert.deepEqual(sent,[{kind:'seek',beat:2.75}]);
});
