import {MAX_TELEMETRY_TRACKS} from '../utils/telemetryProtocol';
import type {DiscoveredExternalPlugin, Track} from '../types/daw';

export interface TrackPreset {
  id: string;
  name: string;
  source: Track;
  buses: Track[];
  sidechains: Pick<Track,'id'|'kind'|'name'>[];
}

// Follow only downstream returns and aux sidechains. The master belongs to the destination song.
export function presetChannels(tracks: Track[], id: string): Track[] {
  const source = tracks.find(t => t.id === id && t.kind === 'audio');
  if (!source) throw new Error('Select an audio track.');
  const byId = new Map(tracks.map(t=>[t.id,t]));
  const result = [source], seen = new Set([source.id]);
  for (const t of result) {
    const routes = [t.outputBusId, ...t.sends.map(s=>s.targetBusId), ...t.inserts.map(p=>p.sidechainSourceId)];
    for (const route of routes) {
      const next = route && byId.get(route);
      if (next && next.kind === 'aux' && !seen.has(next.id)) {
        seen.add(next.id); result.push(next);
      }
    }
  }
  return [source,...tracks.filter(t=>t.kind==='aux' && seen.has(t.id))];
}

export function makeTrackPreset(name:string, channels:Track[], tracks:Track[]):TrackPreset {
  const [source,...buses]=structuredClone(channels);
  for (const t of [source,...buses]) delete t.logicProjectData;
  const refs=new Set(channels.flatMap(t=>t.inserts.map(p=>p.sidechainSourceId)));
  return {id:crypto.randomUUID(),name:name.trim(),source,buses,
    sidechains:tracks.filter(t=>refs.has(t.id)).map(({id,kind,name})=>({id,kind,name}))};
}

export function applyTrackPreset(preset:TrackPreset, tracks:Track[], targetId:string, library:DiscoveredExternalPlugin[]) {
  const target=tracks.find(t=>t.id===targetId && t.kind==='audio');
  if (!target) throw new Error('The destination audio track is unavailable.');
  if (preset.buses.length && tracks.length+preset.buses.length>MAX_TELEMETRY_TRACKS) throw new Error('These buses exceed the mixer channel limit. Free channels before applying this preset.');
  const ids=new Map([[preset.source.id,targetId]]);
  const notes=new Set<string>();
  for (const bus of preset.buses) ids.set(bus.id,crypto.randomUUID());
  for (const ref of preset.sidechains) {
    if (ids.has(ref.id)) continue;
    const matches=tracks.filter(t=>t.kind===ref.kind && t.name===ref.name && t.id!==targetId);
    if(matches.length===1) ids.set(ref.id,matches[0].id);
    else notes.add('Choose a sidechain source for '+ref.name+'.');
  }
  const master=tracks.find(t=>t.kind==='master');
  const channel=(src:Track,base:Track):Track=>{
    const t=structuredClone(src);
    return {...base,mute:t.mute,solo:t.solo,soloSafe:t.soloSafe,trimDb:t.trimDb,faderDb:t.faderDb,pan:t.pan,phaseInvert:t.phaseInvert,color:t.color,
      automationMode:t.automationMode,automationLanes:t.automationLanes.map(l=>({...l,points:l.points.map(p=>({...p,id:crypto.randomUUID()}))})),
      outputBusId:ids.get(t.outputBusId) ?? master?.id ?? 'master',
      sends:t.sends.map(s=>({...s,id:crypto.randomUUID(),targetBusId:ids.get(s.targetBusId) ?? master?.id ?? 'master'})),
      inserts:t.inserts.map(p=>{
        const copied={...p,id:crypto.randomUUID(),sidechainSourceId:p.sidechainSourceId ? ids.get(p.sidechainSourceId) ?? null : null};
        if(p.kind==='external' && p.externalUid) {
          const matches=library.filter(v=>v.uid===p.externalUid && v.format===p.externalFormat);
          const installed=matches.find(v=>v.path===p.externalPath) ?? (matches.length===1?matches[0]:undefined);
          if(installed) copied.externalPath=installed.path;
          else notes.add('Check the installation of '+p.name+'.');
        }
        return copied;
      })};
  };
  const updated=channel(preset.source,target);
  const buses=preset.buses.map(bus=>channel(bus,{...bus,id:ids.get(bus.id)!,groupId:null,recordArm:false,inputMonitor:false}));
  const ordered=tracks.filter(t=>t.kind!=='master').map(t=>t.id===targetId?updated:t);
  return {tracks:[...ordered,...buses,...tracks.filter(t=>t.kind==='master')].map((t,index)=>({...t,index})),notes:[...notes]};
}

// IndexedDB keeps binary plug-in state and presets outside individual projects.
async function access<T>(mode:IDBTransactionMode, operation:(store:IDBObjectStore)=>IDBRequest<T>) {
  const db=await new Promise<IDBDatabase>((resolve,reject)=>{
    const open=indexedDB.open('monolith-track-presets',1);
    open.onupgradeneeded=()=>open.result.createObjectStore('presets',{keyPath:'id'});
    open.onerror=()=>reject(open.error);open.onsuccess=()=>resolve(open.result);
  });
  try {return await new Promise<T>((resolve,reject)=>{
    const tx=db.transaction('presets',mode);
    const request=operation(tx.objectStore('presets'));
    tx.oncomplete=()=>resolve(request.result);
    tx.onabort=()=>reject(tx.error ?? request.error);
  });} finally {db.close();}
}
export const listTrackPresets=()=>access<TrackPreset[]>('readonly',s=>s.getAll());
export const saveTrackPreset=(p:TrackPreset)=>access('readwrite',s=>s.put(p));
export const deleteTrackPreset=(id:string)=>access('readwrite',s=>s.delete(id));
