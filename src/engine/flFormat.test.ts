import test from 'node:test';
import assert from 'node:assert/strict';
import { findFlSample, readFlp } from './flFormat';

function flp(events: Buffer[]) {
  const body = Buffer.concat(events);
  const header = Buffer.alloc(22);
  header.write('FLhd'); header.writeUInt32LE(6,4); header.writeUInt16LE(2,10);
  header.writeUInt16LE(96,12); header.write('FLdt',14); header.writeUInt32LE(body.length,18);
  return Buffer.concat([header,body]);
}
function data(id:number,bytes:Buffer) {
  assert.ok(bytes.length<128);
  return Buffer.concat([Buffer.from([id,bytes.length]),bytes]);
}
test('read FL playlist audio, trimmed multichannel MIDI, tempo and original effect data',()=>{
  const notes=Buffer.alloc(48);
  for(const n of [0,24]) {
    notes.writeUInt32LE(n*4,n);notes.writeUInt16LE(n?2:1,n+6);
    notes.writeUInt32LE(48,n+8);notes.writeUInt16LE(60,n+12);notes[n+21]=90;
  }
  const items=Buffer.alloc(64);
  for(const n of [0,32]) {
    items.writeUInt32LE(n*12,n);items.writeUInt16LE(20480,n+4);
    items.writeUInt16LE(n?20481:1,n+6);items.writeUInt32LE(192,n+8);items.writeUInt16LE(499,n+12);
  }
  items.writeFloatLE(250,24);items.writeUInt32LE(48,56);
  const input=flp([data(199,Buffer.from('20.8.4')),Buffer.from([156,192,212,1,0,64,1,0,22,2]),
    data(196,Buffer.from('Samples/Kick.wav','utf16le')),Buffer.from([65,1,0]),data(224,notes),
    Buffer.from([99,0,0]),data(233,items),data(236,Buffer.alloc(12)),data(201,Buffer.from('Reverb','utf16le')),
    data(213,Buffer.from([7,8,9])),Buffer.from([98,2,0])]);
  const p=readFlp(input);
  assert.equal(p.bpm,120);
  assert.equal(p.channels.get(1)?.mixer,2);
  assert.equal(p.channels.get(1)?.sample,'Samples/Kick.wav');
  assert.deepEqual(p.patterns.get(1)?.notes.map(n=>[n.channel,n.startBeat,n.durationBeats]),[[1,0,.5],[2,1,.5]]);
  assert.deepEqual(p.arrangements[0].items.map(i=>[i.id,i.channel,i.start,i.length,i.offset]),[[1,true,0,2,.5],[1,false,4,2,.5]]);
  assert.equal(p.mixer[0].slots[0].slot,3);
  assert.deepEqual([...p.mixer[0].slots[0].state],[7,8,9]);
  assert.throws(()=>readFlp(input.subarray(0,input.length-1)),/incomplete/);
});
test('FL sample lookup uses project-relative paths and rejects ambiguous filenames',()=>{
  const files=['C:/Song/Kit/Kick.wav','C:/Song/Samples/Kick.wav'];
  assert.equal(findFlSample('Samples\\Kick.wav',files,'C:/Song/Mix.flp'),files[1]);
  assert.equal(findFlSample('%FLStudioFactoryData%/Kit/Kick.wav',files,'C:/Song/Mix.flp'),files[0]);
  assert.equal(findFlSample('Kick.wav',files,'C:/Song/Mix.flp'),undefined);
});
