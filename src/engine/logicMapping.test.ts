import test from 'node:test';
import assert from 'node:assert/strict';
import { autoLogicTarget, mapLogicInsert, needsImportedPluginAssignment, replaceLogicAssignments, restoreImportedPluginPresets } from './logicMapping';
import { buildLogicMixer } from './logicProject';
import type { LogicInsertSource, DiscoveredExternalPlugin } from '../types/daw';

const au: LogicInsertSource = { Name:'CLA-76 (m)', Manufacturer:'ksWV', Slot:1, Setting:'Vocals',
  Subtype:'76CM', Raw:'QUJD', WavesName:'CLA-76', WavesState:'QUJD' };
const mono: DiscoveredExternalPlugin = {id:'mono',uid:'mono',path:'WaveShell.vst3',name:'CLA-76 Mono',
  vendor:'Waves',category:'Dynamics',format:'VST3',sandboxed:true,hasNativeGui:true,version:'1'};
test('Logic resolves variants and leaves ambiguous assignments recoverable', () => {
  const stereo = {...mono,id:'stereo',name:'CLA-76 Stereo'};
  assert.equal(autoLogicTarget(au,[stereo,mono]),'mono');
  assert.equal(autoLogicTarget(au,[mono,{...mono,id:'other'}]),'');
  const missing = mapLogicInsert(au,'',[]);
  assert.equal(missing.bypass,true);
  assert.deepEqual(JSON.parse(JSON.stringify(missing)).logicSource,au);
  const manual = mapLogicInsert(au,'mono',[mono]);
  assert.equal(manual.externalPath,mono.path);
  assert.equal(manual.logicRecall,'review');
  assert.equal(needsImportedPluginAssignment(missing), true);
  assert.equal(needsImportedPluginAssignment(manual), false);
  assert.equal(needsImportedPluginAssignment({...manual, externalPath: undefined}), true);
  assert.deepEqual(manual.logicSource,au);
});
test('Logic mixer retains sends, returns, master processing and original state', () => {
  const base = {Name:'Lead', Kind:'audio', Input:0, Output:2, Volume:-3, Pan:0.25,
    Mute:false,Solo:false,FX:[au],Sends:[{Bus:2,Level:90*2**24,PreFader:true}],Automation:null};
  const gain = {...au,Name:'Gain', Manufacturer:'EMAG',GainDb:-6,WavesState:undefined};
  const {ordered} = buildLogicMixer({Name:'Demo',BPM:120,Meter:[4,4],Original:'original',Clips:[],Warnings:[],Tracks:[
    base,{...base,Kind:'aux',Name:'Verb',Input:2,Output:0,Sends:null},
    {...base,Kind:'output',Name:'Output 1-2',Output:-1,Sends:null,FX:[gain]},
    {...base,Kind:'master',Name:'Master',Output:0,Sends:null}]},[mono]);
  const [lead,verb,out,master]=ordered;
  assert.equal(lead.outputBusId,verb.id);
  assert.equal(lead.sends[0].targetBusId,verb.id);
  assert.equal(lead.sends[0].preFader,true);
  assert.equal(lead.sends[0].levelDb,0);
  assert.equal(verb.outputBusId,out.id);
  assert.equal(out.outputBusId,master.id);
  assert.equal(out.mute,false);
  assert.equal(out.inserts[0].params.gainDb,-6);
  assert.equal(master.logicProjectData,'original');
});

test('Logic physical output remains audible unless explicitly muted, while No Output still disconnects a source', () => {
  const base = {Name: '1 · Fresh', Kind: 'audio', Input: -1, Output: 0, Volume: 0, Pan: 0,
    Mute: false, Solo: false, FX: null, Sends: null, Automation: null};
  for (const Mute of [false, true]) {
    const {ordered} = buildLogicMixer({Name: 'Fresh', BPM: 120, Meter: [4, 4], Original: 'source', Clips: [], Warnings: [],
      Tracks: [base, {...base, Name: 'Aux 1', Kind: 'aux', Output: -1},
        {...base, Name: 'Muted Vocal', Mute: true},
        {...base, Name: 'Disconnected Vocal', Output: -1},
        {...base, Name: 'Output 1-2', Kind: 'output', Output: -1, Mute},
        {...base, Name: 'Master', Kind: 'master', Output: -1}]}, []);
    const track = (name:string) => ordered.find(t => t.name === name)!;
    assert.equal(track(base.Name).outputBusId, track('Output 1-2').id);
    assert.equal(track(base.Name).mute, false);
    assert.equal(track('Aux 1').mute, true);
    assert.equal(track('Muted Vocal').mute, true);
    assert.equal(track('Disconnected Vocal').mute, true);
    assert.equal(track('Output 1-2').mute, Mute);
    assert.equal(track('Output 1-2').outputBusId, track('Master').id);
    assert.equal(track('Master').mute, false);
  }
});

test('imported Logic instrument Klopfgeist starts bypassed without losing its source or normal Tick behavior', () => {
  const source = {Name: 'Klopfgeist', Role: 'instrument', Manufacturer: 'EMAG', Slot: 0, Subtype: '',
    Setting: '#default.pst', Raw: 'AAE='};
  const target = autoLogicTarget(source, []);
  assert.equal(target, 'stock:click-synth');
  const automatic = mapLogicInsert(source, target, []);
  assert.equal(automatic.bypass, true);
  assert.equal(automatic.logicRecall, 'review');
  assert.deepEqual(JSON.parse(JSON.stringify(automatic)).logicSource, source);
  assert.equal(needsImportedPluginAssignment(automatic), false);
  assert.equal(mapLogicInsert({...source, Role: 'Effect'}, target, []).bypass, false);
  assert.equal(mapLogicInsert({...source, Name: 'BPM Counter'}, 'stock:bpm-counter', []).bypass, false);
});

test('one replacement across tracks keeps independent presets and excludes other shell components', () => {
  const otherPreset = {...au, Setting:'Snare', Raw:'U05BUkU=', WavesState:'RElGRg=='};
  const otherModel = {...au, WavesName:'CLA-2A'};
  const tracks = [au, otherPreset, otherModel].map(source => ({
    inserts:[mapLogicInsert(source,'',[])]
  })) as import('../types/daw').Track[];
  const result = replaceLogicAssignments(tracks, au, mono.id, [mono]);
  assert.deepEqual(result.map(t=>t.inserts[0].externalUid),[mono.uid,mono.uid,undefined]);
  assert.deepEqual(result.map(t=>t.inserts[0].logicSource),[au,otherPreset,otherModel]);
  assert.notEqual(result[0].inserts[0].id,result[1].inserts[0].id);
});

test('grouped repairs restore each imported preset independently and preserve unaffected inserts', async () => {
  const secondSource = {...au, Slot: 2, WavesState: 'U05BUkU='};
  const retained = {...mapLogicInsert(au, mono.id, [mono]), stateChunkB64: 'TElWRQ==', bypass: true};
  const original = [{ inserts: [mapLogicInsert(au, '', []), retained] },
    { inserts: [mapLogicInsert(secondSource, '', [])] }] as import('../types/daw').Track[];
  const draft = replaceLogicAssignments(original, au, mono.id, [mono]);
  assert.equal(draft[0].inserts[1], retained);
  const seen: string[] = [];
  const progress: number[][] = [];
  const fixed = await restoreImportedPluginPresets(draft, original, false, async (_slot, preset, native) => {
    assert.equal(native, false);
    seen.push(preset);
    return preset === au.WavesState ? 'UkVTVE9SRUQ=' : null;
  }, (done, total) => progress.push([done, total]));
  assert.deepEqual(progress, [[0,3], [1,3], [2,3]]);
  assert.deepEqual(seen, [au.WavesState, secondSource.WavesState]);
  assert.equal(fixed[0].inserts[0].stateChunkB64, 'UkVTVE9SRUQ=');
  assert.equal(fixed[0].inserts[1], retained);
  assert.equal(fixed[1].inserts[0].logicRecall, 'review');
  assert.equal(fixed[1].inserts[0].logicSource?.WavesState, secondSource.WavesState);
});

test('Waves chooses a unique Stereo edition for unspecified layout and respects explicit Mono', () => {
  const stereo = {...mono, id:'stereo', name:'CLA-76 Stereo'};
  const source = {...au, Name:'CLA-76'};
  assert.equal(autoLogicTarget(source, [mono, stereo]), 'stereo');
  assert.equal(autoLogicTarget({...source, Name:'CLA-76 Mono'}, [mono, stereo]), 'mono');
  assert.equal(autoLogicTarget(source, [mono, stereo, {...stereo, id:'duplicate'}]), '');
  for (const [Name, kind] of [['Channel EQ','sculpt-eq'], ['Compressor','glue-comp'], ['DeEsser 2','de-esser']]) {
    assert.equal(autoLogicTarget({...source, Manufacturer:'EMAG', Name}, []), 'stock:' + kind);
  }
});

test('skip is persistent and reversible across slots without losing original settings', () => {
  const source = {...au, Name:'Tremolo', Manufacturer:'EMAG'};
  const target = autoLogicTarget(source, []);
  assert.equal(target,'stock:tremolo');
  const track = {inserts:[source,{...source,Raw:'REVG'}].map(s=>mapLogicInsert(s,target,[]))} as import('../types/daw').Track;
  const skipped = replaceLogicAssignments([track],source,'skip',[]);
  const saved = JSON.parse(JSON.stringify(skipped)) as typeof skipped;
  assert.ok(saved[0].inserts.every(i=>i.logicRecall==='skipped' && !needsImportedPluginAssignment(i)));
  const restored = replaceLogicAssignments(saved,source,target,[]);
  assert.ok(restored[0].inserts.every(i=>i.kind==='tremolo' && !i.bypass));
  assert.equal(restored[0].inserts[1].logicSource?.Raw,'REVG');
  assert.equal(autoLogicTarget({...source, Manufacturer:'FL Studio', Raw:''}, []),target);
});

test('Logic and Waves abbreviations resolve to independent MONOLITH instances in both importers', () => {
  const names = ['BPM COUNTER','REQ','VocalTrf','PShft','St-Delay','PtVerb','RComp','Noise Gate',
    'Pedalboard','Distortion','PitchCor','SmpleDly','Overdrive','Renaissance Vox','Doubler','Aphex AX','klopfgeist'];
  for (const Manufacturer of ['EMAG','FL Studio']) {
    const kinds=new Set<string>();
    for (const Name of names) {
      const source={...au,Manufacturer,Name,WavesName:undefined};
      const target=autoLogicTarget(source,[{...mono,name:Name+' Stereo'}]);
      const insert=mapLogicInsert(source,target,[]);
      assert.equal('stock:'+insert.kind,target,Name);
      assert.equal(insert.logicRecall,'review');
      assert.equal(insert.logicSource?.Raw,source.Raw);
      assert.equal(needsImportedPluginAssignment(insert),false);
      kinds.add(insert.kind);
    }
    assert.equal(kinds.size,names.length);
  }
  for (const [WavesName,kind] of [['REQ 6 Stereo','prism-eq'],['Renaissance Compressor (m)','level-comp'],
    ['RVox Stereo','vox-level'],['Doubler4 (s)','double-track'],['Aphex Vintage Aural Exciter','air-exciter']]) {
    assert.equal(autoLogicTarget({...au,WavesName},[mono]),'stock:'+kind);
  }
});
