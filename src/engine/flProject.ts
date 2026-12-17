import { readProjectManifest } from './manifestImport';
import { importedAudioWindow } from './importedAudioWindow';
import { invoke } from '@tauri-apps/api/core';
import { createInitialTracks, TRACK_COLOR_PALETTE } from '../data/defaultSession';
import { autoLogicTarget, mapLogicInsert } from './logicMapping';
import { reviewLogicInserts } from '../components/LogicInsertReview';
import type { LogicInsertSource, DiscoveredExternalPlugin, MonoProjectBundle, TimelineRegion, Track } from '../types/daw';
import { chooseLogicProject } from './chooseLogicProject';
import { findFlSample, readFlp } from './flFormat';
import { engineBridge } from './tauriBridge';

const confirm = (title: string, message: string) => invoke<boolean>('confirm_project_action',{title,message});
const list = (path: string, media: boolean) => invoke<string[]>('fl_files',{path,media});

export async function importFlProject(path: string, library: DiscoveredExternalPlugin[],
  projectsRoot: string, checkCurrent: () => void) {
  const paths = await list(path,false);
  checkCurrent();
  if(!paths.length) throw Error('No .flp files found. For a zipped FL Studio project, extract the pack and select its folder.');
  const file = paths.length===1 ? paths[0] : await chooseLogicProject(paths,'Choose an FL Studio project',paths);
  if(!file) return null;
  checkCurrent();
  const raw = await invoke<ArrayBuffer>('read_fl_project',{path:file});
  checkCurrent();
  const song = readFlp(new Uint8Array(raw));
  const options = song.arrangements.filter(a=>a.items.length);
  const warnings: string[] = [];
  let arrangement = options[0];
  if(options.length>1) {
    const selected = await chooseLogicProject(options.map((_,i)=>String(i)), 'Choose an FL arrangement',options.map(a=>a.name));
    if(selected===null) return null;
    checkCurrent();
    arrangement = options[Number(selected)];
  }
  if(!arrangement) {
    arrangement = {name:'Pattern bank',lanes:new Map(),items:[]};
    let beat=0;
    for(const [id,p] of song.patterns) {
      if(!p.notes.length) continue;
      const length = p.length || Math.ceil(p.notes.reduce((end,n)=>Math.max(end,n.startBeat+n.durationBeats),0));
      arrangement.items.push({lane:1,channel:false,id,start:beat,length,offset:0,muted:false});
      beat+=length;
    }
    warnings.push('The playlist is empty. Patterns containing notes will be laid out consecutively.');
  }
  const title = song.title.trim() || file.split(/[\\/]/).pop()!.replace(/\.flp$/i,'');
  const samples = new Set<string>();
  for(const item of arrangement.items) {
    const ref = item.channel && song.channels.get(item.id)?.sample;
    if(ref) samples.add(ref);
  }
  const files = samples.size ? await list(path,true) : [];
  checkCurrent();
  const resolved = new Map<string,string>();
  const resolve = () => {
    for(const ref of samples) {
      const found = findFlSample(ref,files,file);
      if(found) resolved.set(ref,found);
    }
  };
  resolve();
  if(resolved.size<samples.size) {
    const search = await confirm('Locate FL samples', 'Some samples could not be uniquely located. Search an additional sample folder?');
    checkCurrent();
    if(search) {
      const extra = await engineBridge.pickFolder('Choose an FL Studio samples folder');
      checkCurrent();
      if(extra) { files.push(...await list(extra,true)); checkCurrent(); resolve(); }
    }
  }
  const defaults = createInitialTracks();
  const tracks = new Map<string,Track>(), regions: TimelineRegion[] = [];
  const sources = new Map<string,string>();
  const mixerIds = new Map<string,number>();
  const getTrack = (lane: number, rackId: number, audio: boolean) => {
    const channel = audio ? undefined : rackId;
    const mixer = song.channels.get(rackId)?.mixer ?? 0;
    const key = lane+':'+(channel ?? 'audio')+':'+mixer;
    let t = tracks.get(key);
    if(t) return t;
    const kind = channel===undefined?'audio':'midi';
    const base = defaults.find(t=>t.kind===kind)!;
    const name = arrangement.lanes.get(lane)?.name || 'Track '+lane;
    t = {...base,id:crypto.randomUUID(),index:tracks.size,name:channel===undefined?name:name+' · '+(song.channels.get(channel)?.name || 'Channel '+(channel+1)),
      kind,groupId:null,outputBusId:'master',faderDb:0,trimDb:0,pan:0,mute:arrangement.lanes.get(lane)?.muted ?? false,
      solo:false,soloSafe:false,recordArm:false,inputMonitor:false,sends:[],inserts:[],automationLanes:[],
      synthPatch:kind==='midi'?'analog-pad':undefined,color:TRACK_COLOR_PALETTE[tracks.size%TRACK_COLOR_PALETTE.length]};
    mixerIds.set(t.id,mixer); tracks.set(key,t);return t;
  };
  const region = (t:Track,name:string,item:typeof arrangement.items[number]):TimelineRegion =>
    ({id:crypto.randomUUID(),trackId:t.id,name,kind:t.kind==='midi'?'midi':'audio',startBeat:item.start,durationBeats:item.length,offsetBeats:0,
      color:t.color,muted:item.muted,fadeInBeats:0,fadeOutBeats:0,fadeInCurve:0,fadeOutCurve:0,crossfadeOutBeats:0,clipGainDb:0});
  let skipped=0;
  for(const item of arrangement.items) {
    if(!item.length) continue;
    if(item.channel) {
      const ch=song.channels.get(item.id);
      if(!ch?.sample) {skipped++;continue;}
      const r=region(getTrack(item.lane,item.id,true),ch.name,item);
      r.offsetBeats=item.offset;
      const source=resolved.get(ch.sample);
      if(source) sources.set(r.id,source);
      else {r.muted=true;r.name='Missing · '+ch.sample;}
      regions.push(r);
    } else {
      const pattern=song.patterns.get(item.id);
      if(!pattern?.notes.length){skipped++;continue;}
      const clips = new Map<number,TimelineRegion>();
      for(const note of pattern.notes) {
        const start=Math.max(0,note.startBeat-item.offset);
        const end=Math.min(item.length,note.startBeat+note.durationBeats-item.offset);
        if(end<=start || note.pitch>127) continue;
        let clip=clips.get(note.channel);
        if(!clip) {
          clip=region(getTrack(item.lane,note.channel,false),pattern.name,item);
          clip.midiNotes=[];clips.set(note.channel,clip);regions.push(clip);
        }
        clip.midiNotes!.push({id:crypto.randomUUID(),pitch:note.pitch,velocity:note.velocity,startBeat:start,durationBeats:end-start});
      }
    }
  }
  if(!regions.length) throw Error('This project has no readable audio placements or piano-roll notes. Export stems from FL Studio for this arrangement.');
  if(skipped) warnings.push(skipped+' automation or unsupported playlist items will be skipped.');
  const missing=[...samples].filter(ref=>!resolved.has(ref));
  if(missing.length) warnings.push('Muted placeholders for missing or ambiguous samples:\n'+missing.join('\n'));
  warnings.push('FL instruments, effect states, mixer sends, automation and time stretching require manual setup. MIDI tracks use a MONOLITH preview instrument.');
  if(!await confirm('Import '+title+'?',regions.length+' clips on '+tracks.size+' tracks · '+song.bpm+' BPM\n\n'+warnings.join('\n\n'))) return null;
  checkCurrent();
  const master:Track={...defaults.find(t=>t.kind==='master')!,id:'master',inserts:[],faderDb:0};
  const ordered=[...tracks.values()];
  for(const [index, strip] of song.mixer.entries()) {
    const inputs=ordered.filter(t=>mixerIds.get(t.id)===index);
    if(index && !inputs.length && !strip.slots.length) continue;
    const bus:Track=index ? {...master,id:crypto.randomUUID(),kind:'aux',outputBusId:'master',name:strip.name} : master;
    bus.inserts=strip.slots.map(slot=>{
      let bytes='';
      for(let i=0;i<slot.state.length;i+=8192) bytes+=String.fromCharCode(...slot.state.subarray(i,i+8192));
      const fx:LogicInsertSource={Name:slot.name,Slot:slot.slot,Raw:btoa(bytes),Role:'Effect',Subtype:slot.name,
        Manufacturer:'FL Studio',Setting:'FL state · manual recall'};
      return mapLogicInsert(fx,autoLogicTarget(fx,library),library);
    });
    if(index) {ordered.push(bus);for(const track of inputs) track.outputBusId=bus.id;}
  }
  ordered.push(master);
  ordered.forEach((t,i)=>{t.index=i;});
  const reviewed=ordered.some(t=>t.inserts.length) ? await reviewLogicInserts(ordered,library,true,warnings) : ordered;
  if(!reviewed) return null;
  checkCurrent();
  const stage = await engineBridge.stageFlImport(title+' (FL import)', projectsRoot, [...new Set(sources.values())]);
  let published = false;
  try {
    checkCurrent();
    const bundle:MonoProjectBundle=JSON.parse(stage.project_json);
    bundle.tracks=reviewed;bundle.regions=regions;
    const meter={bpm:song.bpm,timeSigNum:song.numerator,timeSigDen:song.denominator};
    Object.assign(bundle.session,meter,{loopEnabled:false,tempoMap:[{beat:0,...meter}]});
    for(const clip of regions) {
      const source=sources.get(clip.id);
      if(!source) continue;
      const asset=stage.assets[source];
      if(!asset) throw new Error('Could not link the FL Studio audio for “'+clip.name+'”. Import it again.');
      Object.assign(clip,{wavPath:asset.wav_relative_path,peakCachePath:asset.peak_relative_path,
        ...importedAudioWindow(asset,song.bpm,clip.offsetBeats,clip.durationBeats)});
    }
    const assets=Object.values(stage.assets);
    bundle.directories={audio:assets.map(a=>a.wav_relative_path),peaks:assets.map(a=>a.peak_relative_path)};
    const raw=JSON.stringify(bundle);
    readProjectManifest(raw);
    checkCurrent();
    const saved=await engineBridge.publishProjectImport(stage.token,raw);
    published=true;
    if(!saved.bundle_dir || !saved.manifest_revision || !saved.media_revision) throw new Error('Could not verify the new FL Studio project.');
    return {dir:saved.bundle_dir,bundle:readProjectManifest(saved.project_json),revision:saved.manifest_revision,mediaRevision:saved.media_revision};
  } finally {
    if(!published) await engineBridge.discardProjectImport(stage.token).catch(error=>{
      console.warn('Could not clear the private FL Studio import stage', error);
    });
  }
}
