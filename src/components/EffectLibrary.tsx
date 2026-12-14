import {isStudioEffect, studioEffects} from '../data/studioEffects';
import React, {useState} from 'react';
import type {PluginInstance} from '../types/daw';
import {useDawStore} from '../store/useDawStore';

type Values = PluginInstance['params'];
type Preset = {name:string; values:Values};
const factory:Record<string,Preset[]> = {
  'vocal-tune': [
    {name:'Natural lead',values:{retuneSpeedMs:64,humanizePct:68,amountPct:75,mixPct:100}},
    {name:'Hard lock',values:{retuneSpeedMs:4,humanizePct:0,amountPct:100,mixPct:100}},
    {name:'Light touch',values:{retuneSpeedMs:98,humanizePct:80,amountPct:45,mixPct:100}}],
  'chorus': [{name:'Vocal double',values:{rateHz:0.45,depthMs:2.5,mixPct:32}},{name:'Slow ensemble',values:{rateHz:0.25,depthMs:6,mixPct:45}}],
  'pitch-shift': [
    {name:'Octave up',values:{semitones:12,cents:0,mixPct:100}},
    {name:'Low octave layer',values:{semitones:-12,cents:0,mixPct:45}},
    {name:'Detuned double',values:{semitones:0,cents:9,mixPct:45}}],
  'echocraft-delay': [
    {name:'Slapback',values:{syncDiv:'Free',timeMs:95,style:'Tape',feedbackPct:12,lowCutHz:160,highCutHz:4800,mixPct:24}},
    {name:'Dotted throw',values:{syncDiv:'1/8D',style:'Ping-Pong',feedbackPct:47,lowCutHz:200,highCutHz:5800,mixPct:32}}],
  'horizon-reverb': [
    {name:'Short room',values:{algorithm:'Room',preDelayMs:8,decaySec:0.7,dampingHz:5300,widthPct:86,mixPct:22}},
    {name:'Vocal plate',values:{algorithm:'Plate',preDelayMs:38,decaySec:2.3,dampingHz:6900,widthPct:125,mixPct:28}},
    {name:'Dark hall',values:{algorithm:'Hall',preDelayMs:52,decaySec:4.6,dampingHz:3200,widthPct:140,mixPct:32}}]
};
function read(key:string):Preset[] {
  try {const data=JSON.parse(localStorage.getItem(key) || '[]'); return Array.isArray(data)?data.filter(p=>p && typeof p.name==='string' && p.values && typeof p.values==='object'):[];} catch {return [];}
}
export function EffectLibrary({plugin,trackId}:{plugin:PluginInstance;trackId:string}) {
  const key='monolith.presets.'+plugin.kind;
  const [saving,setSaving]=useState(false);
  const [name,setName]=useState('');
  const [,refresh]=useState(0);
  const builtins=factory[plugin.kind] ?? (isStudioEffect(plugin.kind) && plugin.kind!=='bpm-counter'
    ? [{name:'Factory default',values:Object.fromEntries(studioEffects[plugin.kind].controls.map(c=>[c[1],c[4]]))}]
    : undefined);
  if (!builtins) return null;
  const all=[...builtins,...read(key)];
  const apply=(p:Preset)=>{
    const s=useDawStore.getState(); s.beginHistoryTransaction('Load '+p.name);
    try { for (const [k,v] of Object.entries(p.values)) s.setPluginParam(trackId,plugin.id,k,v); } finally {s.commitHistoryTransaction();}
  };
  return <div className="effect-library">
    <select aria-label="Effect presets" value="" onChange={e=>apply(all[Number(e.target.value)])}>
      <option value="" disabled>Load preset…</option>
      {all.map((p,i)=><option key={i} value={i}>{i>=builtins.length?'User · ':''}{p.name}</option>)}
    </select>
    {saving?<form onSubmit={e=>{e.preventDefault();if(!name.trim())return;
      try {const presets=read(key).filter(p=>p.name!==name.trim());localStorage.setItem(key,JSON.stringify([...presets,{name:name.trim(),values:plugin.params}]));
        refresh(n=>n+1);setName('');setSaving(false);} catch {useDawStore.getState().showToast('Preset storage is unavailable.');}
    }}><input autoFocus aria-label="Preset name" placeholder="Preset name" value={name} onChange={e=>setName(e.target.value)} maxLength={64} required/>
    <button>Save</button><button type="button" onClick={()=>setSaving(false)}>Cancel</button></form>:<button onClick={()=>setSaving(true)}>Save preset…</button>}
  </div>;
}
