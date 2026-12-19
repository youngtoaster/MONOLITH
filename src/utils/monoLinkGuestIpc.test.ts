import assert from 'node:assert/strict';
import { test } from 'node:test';
import { probeMonoLinkGuest } from '../monolink/nativeGuest';

const PREFIX = 'plugin:studio-link|';
const run = 'R'.repeat(43);
const otherRun = 'X'.repeat(43);
const lease = 'L'.repeat(43);
const code = ['ML1','192.168.1.10:5555','A'.repeat(43),'B'.repeat(43)].join('|');
const opts = { rpcMs:200, pollMs:3, pairingMs:500 };
const snapshot = (revision = 1) => ({ version:1, type:'session', sessionId:'test-session', revision,
  session:{title:'Session',bpm:120,timeSigNum:4,timeSigDen:4,totalBars:8,playing:false,
    selectedTrackId:'t1',tracks:[{id:'t1',name:'Bass',kind:'audio',color:'#123456',mute:false,solo:false,faderDb:0}],
    regions:[],writable:true,truncated:false,capabilities:['set-track-mute']} });
const batch = (runId: string, phase: string, nextSeq: number, events: object[], leaseId: string | null = null) =>
  ({runId,phase,nextSeq,events,leaseId,terminal:null,mustReset:false});
async function waitFor(check: () => boolean) {
  const end = Date.now() + 1200;
  while (!check()) {
    assert.ok(Date.now() < end,'expected IPC state did not arrive');
    await new Promise(resolve => setTimeout(resolve,3));
  }
}

test('MonoLink unavailable native probe does not connect, poll or fall back', async () => {
  for (const response of [false, 'true', null, { capable:true }]) {
    const calls: string[] = [];
    assert.equal(await probeMonoLinkGuest(async name => {calls.push(name);return response;},opts),undefined);
    assert.deepEqual(calls,[PREFIX+'get_lan_native_capability']);
  }
  assert.equal(await probeMonoLinkGuest(async () => {throw Error('plugin absent');},opts), undefined);
});

test('MonoLink requires explicit approval, accepts pathless snapshot, and routes exact lease command', async () => {
  const calls: Array<[string, Record<string, unknown> | undefined]> = [];
  let permit = false;
  let commandId: string | undefined;
  const adapter = await probeMonoLinkGuest(async (name,args) => {
    calls.push([name,args]);
    switch (name.slice(PREFIX.length)) {
      case 'get_lan_native_capability': return true;
      case 'lan_connect': return { runId:run };
      case 'lan_poll': {
        const after = args?.afterSeq;
        assert.equal(args?.runId,run);
        if (after === 0) return batch(run,'awaiting-approval',1,[{seq:1,type:'waiting-for-approval'}]);
        if (after === 1) return permit ? batch(run,'paired',3,[
          {seq:2,type:'paired'}, {seq:3,type:'payload',payload:snapshot()},
        ],lease) : batch(run,'awaiting-approval',1,[]);
        if (after === 3 && commandId) return batch(run,'paired',5,[
          {seq:4,type:'payload',payload:{version:1,type:'result',sessionId:'test-session',revision:2,commandId,status:'applied'}},
          {seq:5,type:'payload',payload:snapshot(2)},
        ],lease);
        return batch(run,'paired',Number(after),[],lease);
      }
      case 'lan_send': {
        assert.equal(args?.runId,run); assert.equal(args?.leaseId,lease);
        const payload=args?.payload as {commandId:string;command:unknown;revision:number;sessionId:string};
        assert.equal(payload.sessionId,'test-session'); assert.equal(payload.revision,1);
        assert.deepEqual(payload.command,{kind:'set-track-mute',trackId:'t1',value:true});
        commandId=payload.commandId;
        return null;
      }
      case 'lan_stop': return null;
      default: assert.fail('unexpected command');
    }
  },opts);
  assert.ok(adapter);
  try {
    assert.equal(adapter.getState().pairing.phase,'setup');
    assert.equal(await adapter.pairingAction({kind:'join',code}),'ok');
    await waitFor(()=>adapter.getState().pairing.phase==='waiting-approval');
    const request={sessionId:'test-session',revision:1,command:{kind:'set-track-mute' as const,trackId:'t1',value:true}};
    assert.equal(await adapter.submit(request),'rejected');
    assert.equal(calls.filter(([n])=>n.endsWith('lan_send')).length,0);
    assert.deepEqual(calls.find(([n])=>n.endsWith('lan_connect'))?.[1],{pairingCode:code,deviceName:'MonoLink'});
    assert.equal(JSON.stringify(adapter.getState()).includes(code),false);
    permit=true;
    await waitFor(()=>adapter.getState().companion.status==='paired');
    assert.equal(await adapter.submit({...request,revision:2}),'stale');
    assert.equal(await adapter.submit(request),'applied');
    const state=adapter.getState().companion;
    assert.equal(state.status,'paired');
    if (state.status==='paired') assert.equal(state.revision,2);
    adapter.suspend();
    await waitFor(()=>calls.filter(([n])=>n.endsWith('lan_stop')).length===1);
    assert.deepEqual(calls.find(([n])=>n.endsWith('lan_stop'))?.[1],{runId:run});
    assert.equal(adapter.getState().companion.status,'unpaired');
    assert.equal(await adapter.submit(request),'rejected');
  } finally {adapter.dispose();}
});

test('MonoLink cancels a late run without stopping or starting a newer attempt', async () => {
  let finishFirst: ((value: unknown) => void) | undefined;
  let starts=0;
  const stopped: unknown[] = [];
  const adapter = await probeMonoLinkGuest(async (name,args) => {
    switch(name.slice(PREFIX.length)) {
      case 'get_lan_native_capability': return true;
      case 'lan_connect': {
        starts++;
        return starts===1 ? new Promise(resolve=>{finishFirst=resolve;}) : {runId:otherRun};
      }
      case 'lan_poll': return batch(String(args?.runId),'starting',0,[]);
      case 'lan_stop': stopped.push(args?.runId);return null;
      default: assert.fail();
    }
  },opts);
  assert.ok(adapter);
  try {
    const first=adapter.pairingAction({kind:'join',code});
    await waitFor(()=>!!finishFirst);
    assert.equal(await adapter.pairingAction({kind:'cancel'}),'ok');
    assert.equal(await adapter.pairingAction({kind:'join',code}),'ok');
    finishFirst?.({runId:run});
    assert.equal(await first,'failed');
    await waitFor(()=>stopped.length===1);
    assert.deepEqual(stopped,[run]);
    assert.equal(adapter.getState().pairing.phase,'connecting');
    await adapter.pairingAction({kind:'disconnect'});
    await waitFor(()=>stopped.length===2);
    assert.deepEqual(stopped,[run,otherRun]);
  } finally {adapter.dispose();}
});

test('MonoLink rejects payload arriving before paired event, and a mismatched cursor', async () => {
  for (const events of [
    [{seq:1,type:'payload',payload:snapshot()}],
    [{seq:2,type:'waiting-for-approval'}],
  ]) {
    const stops: unknown[]=[];
    const adapter=await probeMonoLinkGuest(async (name,args) => {
      switch(name.slice(PREFIX.length)) {
        case 'get_lan_native_capability': return true;
        case 'lan_connect': return {runId:run};
        case 'lan_poll': return batch(run,'paired',1,events,lease);
        case 'lan_stop': stops.push(args?.runId);return null;
        default: assert.fail();
      }
    },opts);
    assert.ok(adapter);
    try {
      await adapter.pairingAction({kind:'join',code});
      await waitFor(()=>adapter.getState().pairing.phase==='error' && stops.length===1);
      assert.equal(adapter.getState().companion.status,'error');
      assert.deepEqual(stops,[run]);
    } finally {adapter.dispose();}
  }
});
