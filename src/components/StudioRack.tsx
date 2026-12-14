import React, { useEffect, useState } from 'react';
import { studioEffects } from '../data/studioEffects';
import { engineBridge } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';
import type { PluginInstance } from '../types/daw';
import { RotaryKnob } from './HardwareControls';

function TempoDisplay({trackId, bypass}: {trackId:string; bypass:boolean}) {
  const index = useDawStore(s=>s.tracks.findIndex(t=>t.id===trackId));
  const [tempo,setTempo] = useState(0);
  const [factor,setFactor] = useState(1);
  const [reset,setReset] = useState(0);
  useEffect(()=>{
    setTempo(0);
    if (bypass) return;
    let previous = -96, last = -1, position = -1;
    const intervals:number[] = [];
    return engineBridge.subscribe(frame=>{
      const meter = frame.tracks[index];
      if (!frame.isPlaying || !meter) { last=-1; previous=-96; return; }
      const time = frame.playheadSeconds;
      if (time<position || time-position>0.2) {last=-1; intervals.length=0;}
      position=time;
      const level = Math.max(meter.peakL,meter.peakR);
      if (level>-55 && level-previous>5 && time-last>0.22) {
        if (last>=0 && time-last<1.5) {
          intervals.push(time-last);
          if (intervals.length>12) intervals.shift();
          if (intervals.length>=3) {
            const sorted=[...intervals].sort((a,b)=>a-b);
            const median=sorted[Math.floor(sorted.length/2)];
            const consistent=sorted.filter(v=>Math.abs(v-median)<0.09);
            if (consistent.length>=3) setTempo(60*consistent.length/consistent.reduce((a,b)=>a+b,0));
          }
        }
        last=time;
      }
      previous=level;
    });
  },[index,reset,bypass]);
  return <section className="tempo-readout">
    <output>{tempo?(tempo*factor).toFixed(1):'— — —'} <small>BPM</small></output>
    <p>{bypass?'Bypassed':tempo?'Track tempo estimate':'Play a steady beat to measure tempo'}</p>
    {[0.5,1,2].map(v=><button key={v} aria-pressed={v===factor} onClick={()=>setFactor(v)}>{v}×</button>)}
    <button onClick={()=>setReset(n=>n+1)}>Reset</button>
  </section>;
}

function StereoLevels({trackId}:{trackId:string}) {
  const index=useDawStore(s=>s.tracks.findIndex(t=>t.id===trackId));
  const ref=React.useRef<HTMLDivElement>(null);
  useEffect(()=>engineBridge.subscribe(frame=>{
    const meter=frame.tracks[index];
    if (!ref.current || !meter) return;
    for (const [channel,db] of [['L',meter.peakL],['R',meter.peakR]] as const) {
      ref.current.style.setProperty('--'+channel,String(Math.min(1,Math.max(0,(db+60)/60))));
    }
  }),[index]);
  return <div ref={ref} className="rack-levels" aria-label="Track output levels"><span>L</span><i/><i/><span>R</span></div>;
}

type Kind=keyof typeof studioEffects;
type Control=readonly [string,string,number,number,number,number,string];
export function StudioRack({kind,trackId,plugin}:{kind:Kind;trackId:string;plugin:PluginInstance}) {
  const set=useDawStore(s=>s.setPluginParam);
  if (kind==='bpm-counter') return <TempoDisplay trackId={trackId} bypass={plugin.bypass}/>;
  const spec=studioEffects[kind];
  const controls:readonly Control[]=spec.controls;
  const value=(key:string,initial:number)=>Number(plugin.params[key]??initial);
  const render=([label,key,min,max,initial,step,unit]:Control)=>{
    const current=value(key,initial);
    const update=(v:number)=>set(trackId,plugin.id,key,v);
    if (key.endsWith('On')) return <button key={key} aria-pressed={!!current} onClick={()=>update(current?0:1)}>{label}</button>;
    if (kind==='vox-level' || (kind==='noise-gate' && ['thresholdDb','reductionDb'].includes(key))) {
      return <label key={key}>{label}<input type="range" min={min} max={max} step={step} value={current}
        onChange={e=>update(Number(e.target.value))}/><output>{current} {unit}</output></label>;
    }
    return <RotaryKnob key={key} label={label} size={kind==='voice-transform'?64:46}
      min={min} max={max} step={step} bipolar={min<0} accent={key==='mixPct'?'amber':'cyan'}
      value={current} defaultValue={initial} displayValue={Number(current.toFixed(2))+' '+unit} onChange={update}/>;
  };
  const groups:Partial<Record<Kind,[string,number][]>>={
    'twin-delay':[['Left',4],['Right',4]],
    'platinum-room':[['Early reflections',2],['Reverb tail',3],['Blend',1]],
    'noise-gate':[['Level',2],['Envelope',4]],
    'double-track':[['Voice timing',2],['Stereo image',3]],
    'pedalboard':[['',2],['',2],['',2]],
    'level-comp':[['Compression',2],['Envelope',2],['Output',2]],
  };
  const response=(x:number)=>{
    const drive=10**(value('driveDb',12)/20);
    const mix=value('mixPct',100)/100;
    if (kind==='distortion' || kind==='overdrive') {
      const sample=2*x-1;
      const clipped=kind==='distortion'?Math.max(-1,Math.min(1,sample*drive)):Math.tanh(sample*drive+.15)-Math.tanh(.15);
      return .5+.4*(sample+mix*(clipped-sample));
    }
    if (kind==='platinum-room') {
      const t=x*3-value('preDelayMs',18)/1000;
      return t<0?0:Math.exp(-6.91*t/value('decaySec',2.2));
    }
    if (kind==='level-comp') {
      const input=x*60-60;
      const reduction=Math.max(0,input-value('thresholdDb',-18))*(1-1/value('ratio',3));
      return x+mix*(value('makeupDb',3)-reduction)/60;
    }
    return 0;
  };
  let start=0;
  return <section className="studio-rack">
    <StereoLevels trackId={trackId}/>
    {['distortion','overdrive','level-comp','platinum-room'].includes(kind) &&
      <svg className="rack-response" viewBox="0 0 480 76" preserveAspectRatio="none" aria-label={kind==='platinum-room'?'Tail decay':'Transfer curve'}>
        <path d="M0 72 L480 4" stroke="#acb7be55" strokeDasharray="5 5" visibility={kind==='platinum-room'?'hidden':'visible'}/>
        <polyline fill="none" stroke="#63dce6" strokeWidth="2" points={Array.from({length:241},(_,i)=>[i*2,72-68*response(i/240)].join(',')).join(' ')}/>
      </svg>}
    <div className="rack-groups">{(groups[kind]??[['',controls.length]]).map(([name,count],i)=>{
      const row=controls.slice(start,start+count);
      start+=count;
      return <fieldset key={i}>{name && <legend>{name}</legend>}<div>{row.map(render)}</div></fieldset>;
    })}</div>
    <p>{spec.summary}</p>
  </section>;
}
