import test from 'node:test';
import assert from 'node:assert/strict';
import { findFlSample, flWrapperNativeState, readFlp, readFlWrapperPlugin } from './flFormat';
import { autoLogicTarget, linkMissingImports, mapLogicInsert, restoreImportedPluginPresets } from './logicMapping';
import type { DiscoveredExternalPlugin, LogicInsertSource, Track } from '../types/daw';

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

function chunk(id: number, payload: Buffer) {
  const header = Buffer.alloc(12);
  header.writeUInt32LE(id);
  header.writeBigUInt64LE(BigInt(payload.length), 4);
  return Buffer.concat([header, payload]);
}

test('FL wrapper state is extracted only for the exact installed plug-in ID', () => {
  const uid = '00112233445566778899aabbccddeeff';
  const preset = Buffer.from([2, 4, 6, 8]);
  const marker = Buffer.from([10, 0, 0, 0]);
  const vst = Buffer.concat([marker, chunk(50, Buffer.from([8, 0, 0, 0])),
    chunk(52, Buffer.from(uid, 'hex')), chunk(53, preset)]);
  assert.equal(flWrapperNativeState(readFlWrapperPlugin(vst.toString('base64')), 'VST3', uid), preset.toString('base64'));
  assert.equal(flWrapperNativeState(readFlWrapperPlugin(vst.toString('base64')), 'VST3', 'f'.repeat(32)), null);
  assert.equal(flWrapperNativeState(readFlWrapperPlugin(vst.subarray(0, -1).toString('base64')), 'VST3', uid), null);
  const clap = Buffer.concat([marker, chunk(50, Buffer.from([11, 0, 0, 0])),
    chunk(58, Buffer.from('org.vendor.comp\0')), chunk(53, Buffer.concat([Buffer.alloc(4), preset]))]);
  assert.equal(flWrapperNativeState(readFlWrapperPlugin(clap.toString('base64')), 'CLAP', 'org.vendor.comp'), preset.toString('base64'));
  assert.equal(flWrapperNativeState(readFlWrapperPlugin(clap.toString('base64')), 'CLAP', 'org.vendor.other'), null);
});

const installed: DiscoveredExternalPlugin = {
  id: 'native', uid: '00112233445566778899AABBCCDDEEFF', name: 'Renamed Processor', format: 'VST3',
  path: 'Processor.vst3', vendor: 'Studio', category: 'Dynamics', sandboxed: true, hasNativeGui: true, version: '1',
};

function flSource(plugin: DiscoveredExternalPlugin, preset: string): LogicInsertSource {
  const vst = plugin.format === 'VST3';
  const bytes = Buffer.concat([
    Buffer.from([10, 0, 0, 0]), chunk(50, Buffer.from([vst ? 8 : 11, 0, 0, 0])),
    vst ? chunk(52, Buffer.from(plugin.uid!, 'hex')) : chunk(58, Buffer.from(plugin.uid!)),
    chunk(53, Buffer.concat([Buffer.alloc(vst ? 0 : 4), Buffer.from(preset)])),
  ]);
  return { Name: 'Original Processor', Manufacturer: 'FL Studio', Slot: 1, Setting: 'FL state',
    Subtype: 'Original Processor', Raw: bytes.toString('base64') };
}

test('FL wrappers resolve the original format and ID, never an unrelated display name', () => {
  const source = flSource(installed, 'lead');
  const impostor = { ...installed, id: 'other', name: source.Name, uid: 'f'.repeat(32) };
  const wrongFormat = { ...impostor, format: 'CLAP' as const, uid: installed.uid!.toLowerCase() };
  assert.equal(autoLogicTarget(source, [impostor, installed]), installed.id);
  assert.equal(autoLogicTarget(source, [impostor]), '');
  assert.equal(autoLogicTarget(source, [wrongFormat]), '');
  assert.equal(autoLogicTarget(source, [installed, { ...installed, id: 'duplicate' }]), '');
  assert.equal(mapLogicInsert(source, autoLogicTarget(source, [impostor]), [impostor]).bypass, true);
  const clap = { ...installed, format: 'CLAP' as const, id: 'clap', uid: 'org.Vendor.Comp' };
  const clapSource = flSource(clap, 'drums');
  assert.equal(autoLogicTarget(clapSource, [clap]), clap.id);
  assert.equal(autoLogicTarget(clapSource, [{ ...clap, uid: 'org.vendor.comp', name: clapSource.Name }]), '');
  // A non-wrapper FL effect has no component ID; retain existing name-based matching.
  assert.equal(autoLogicTarget({ ...source, Raw: '' }, [impostor]), impostor.id);
});

test('FL auto-assignment restores each track’s native preset even after a plug-in rename', async () => {
  const library = [installed];
  const imported = ['lead', 'drums'].map(preset => {
    const source = flSource(installed, preset);
    return { inserts: [mapLogicInsert(source, autoLogicTarget(source, library), library)] };
  }) as Track[];
  const result = await restoreImportedPluginPresets(imported, imported, true, async (slot, preset, native) => {
    assert.equal(slot.externalUid, installed.uid);
    assert.equal(native, true);
    return preset;
  });
  assert.deepEqual(result.map(t => t.inserts[0].logicRecall), ['restored', 'restored']);
  assert.deepEqual(result.map(t => t.inserts[0].stateChunkB64), [btoa('lead'), btoa('drums')]);
  assert.notEqual(result[0].inserts[0].id, result[1].inserts[0].id);
});

test('review repairs only unresolved FL slots after a rescan and keeps manual choices', async () => {
  const source = flSource(installed, 'lead');
  const missing = { ...mapLogicInsert(source, '', []), mode: 'MidSide' as const, sidechainSourceId: 'bus',
    params: { mixPct: 77, outputDb: -3 } };
  const skipped = mapLogicInsert(source, 'skip', []);
  const manual = mapLogicInsert(source, 'stock:gain', []);
  const original = [{ inserts: [missing, skipped, manual] }] as Track[];
  assert.equal(linkMissingImports(original, [])[0], original[0]);
  const review = linkMissingImports(original, [installed]);
  const [repaired, stillSkipped, stillManual] = review[0].inserts;
  assert.equal(repaired.externalUid, installed.uid);
  assert.equal(repaired.mode, missing.mode);
  assert.equal(repaired.sidechainSourceId, missing.sidechainSourceId);
  assert.deepEqual(repaired.params, missing.params);
  assert.equal(repaired.bypass, false);
  assert.equal(stillSkipped, skipped);
  assert.equal(stillManual, manual);
  assert.equal(original[0].inserts[0], missing);
  const result = await restoreImportedPluginPresets(review, original, false, async (_, preset) => preset);
  assert.equal(result[0].inserts[0].stateChunkB64, btoa('lead'));
  const known = { ...source, Name: 'RComp' };
  assert.equal(autoLogicTarget(known, [installed]), installed.id);
  assert.equal(autoLogicTarget(known, []), 'stock:level-comp');
});
