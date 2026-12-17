import { createContext, useContext, useRef } from 'react';
import { useDawStore } from '../store/useDawStore';
import type { PluginInstance } from '../types/daw';
import { isStudioEffect, studioEffects } from '../data/studioEffects';

type Control = readonly [label: string, key: string, min: number, max: number, initial: number, step: number, unit: string];
export const FactoryControlContext = createContext<{plugin: PluginInstance; trackId: string} | null>(null);

// These are settings, never samples from a live waveform or meter.
const studioGraphics: Record<keyof typeof studioEffects, readonly string[]> = {
  'bpm-counter': [], 'voice-transform': ['semitones','formant'], 'twin-delay': ['lMs','rMs'],
  'platinum-room': ['preDelayMs','decaySec'], 'level-comp': ['thresholdDb','ratio'],
  'vox-level': ['gateDb','thresholdDb','outputDb'], 'noise-gate': ['attackMs','holdMs','releaseMs'],
  distortion: ['driveDb','toneHz'], overdrive: ['driveDb','toneHz'], 'air-exciter': ['toneHz','driveDb'],
  'double-track': ['lMs','rMs','detune'], pedalboard: ['driveDb','depthMs','echoMs'],
  'click-synth': ['bar','accent'], tremolo: ['rateHz','depthPct','phaseDeg'],
  bitcrusher: ['bits','hold'], 'sample-delay': ['leftSamples','rightSamples'],
};
const other: Partial<Record<PluginInstance['kind'], readonly Control[]>> = {
  'multiband-comp': [['Crossover 1','xover1Hz',60,320,140,1,'Hz'],['Crossover 2','xover2Hz',400,2400,1100,1,'Hz'],['Crossover 3','xover3Hz',2600,10000,5200,1,'Hz']],
  gain: [['Trim','gainDb',-96,24,0,.1,'dB']],
  chorus: [['Rate','rateHz',.1,5,.6,.05,'Hz'],['Depth','depthMs',0,9,3,.1,'ms']],
  'pitch-shift': [['Transpose','semitones',-12,12,0,1,'st'],['Fine','cents',-100,100,0,1,'ct']],
  'glue-comp': [['Threshold','thresholdDb',-48,0,-16,.5,'dB'],['Ratio','ratio',1,20,3.5,.5,':1']],
  'clamp-limiter': [['Sample ceiling','ceilingDbtp',-2,-.1,-1,.1,'dBFS']],
  stereofield: [['Low width','lowWidthPct',0,150,0,2,'%'],['Mid width','midWidthPct',0,200,106,2,'%'],['High width','highWidthPct',0,200,124,2,'%']],
  'vocal-tune': [['Correction','amountPct',0,100,100,1,'%'],['Retune speed','retuneSpeedMs',0,200,14,1,'ms']],
  warmth: [['Drive','drivePct',0,100,28,1,'%'],['Harmonic mix','mixPct',0,100,42,1,'%']],
  'de-esser': [['Frequency','freqHz',2000,12000,6850,50,'Hz'],['Threshold','thresholdDb',-48,0,-24,.5,'dB']],
  'horizon-reverb': [['Pre-delay','preDelayMs',0,150,24,1,'ms'],['Decay','decaySec',.2,10,2.15,.05,'s']],
  'echocraft-delay': [['Feedback','feedbackPct',0,92,36,1,'%'],['Mix','mixPct',0,100,32,1,'%']],
};
const bound = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));
function ControlLane({control:[label,key,min,max,initial,step,unit], trackId, plugin}: {control:Control; trackId:string; plugin:PluginInstance}) {
  const update = useDawStore(s => s.setPluginParam);
  const stored = Number(plugin.params[key] ?? initial);
  const value = bound(Number.isFinite(stored) ? stored : initial, min, max);
  const readout = value.toLocaleString('en-US',{maximumFractionDigits:3,useGrouping:false}) + (unit && ' ' + unit);
  return <label className="factory-graphic-lane" data-graphic-key={key}>
    <span>{label}</span>
    <input type="range" aria-label={label + ' graphic'} aria-valuetext={readout}
      min={min} max={max} step={step} value={value}
      style={{backgroundSize: `${(value-min)/(max-min)*100}% 100%`}}
      onChange={e => update(trackId,plugin.id,key,e.currentTarget.valueAsNumber)}
      onKeyDown={e => {
        const key=e.key.toLowerCase();
        if ((e.ctrlKey || e.metaKey) && !e.altKey && (key==='z' || key==='y')) {
          e.preventDefault();
          const state=useDawStore.getState();
          if (key==='y' || e.shiftKey) state.redo();
          else state.undo();
          return;
        }
        if (!e.shiftKey || !['ArrowRight','ArrowUp','ArrowLeft','ArrowDown'].includes(e.key)) return;
        e.preventDefault();
        const direction = ['ArrowRight','ArrowUp'].includes(e.key) ? 1 : -1;
        const next = bound(Number((value + direction*step*10).toFixed(6)),min,max);
        if (next !== value) update(trackId,plugin.id,key,next);
      }}/>
    <output aria-hidden="true">{readout}</output>
  </label>;
}
export function FactoryGraphicLanes() {
  const state = useContext(FactoryControlContext);
  if (!state) return null;
  const {trackId,plugin} = state;
  const kind = plugin.kind;
  const controls: readonly Control[] = isStudioEffect(kind)
    ? studioEffects[kind].controls.filter(c => studioGraphics[kind].includes(c[1]))
    : other[kind] ?? [];
  return controls.length ? <div className="factory-graphic-lanes" aria-label="Adjustable settings in this display">
    {controls.map(control => <ControlLane key={control[1]} control={control} trackId={trackId} plugin={plugin}/>)}
  </div> : null;
}

type Axis = 'x' | 'y';
export function FactoryPlotHandle({controlKey,x,y,axis='x',span=432,decode}: {
  controlKey:string; x:number; y:number; axis?:Axis; span?:number;
  decode?:(x:number) => number;
}) {
  const scope = useContext(FactoryControlContext);
  const update = useDawStore(s => s.setPluginParam);
  const grab = useRef<{id:number; start:number; initial:number; origin:number; decode?: (x:number)=>number; last:number; rect:DOMRect} | null>(null);
  if (!scope) return null;
  const {trackId,plugin} = scope;
  const control = (isStudioEffect(plugin.kind) ? studioEffects[plugin.kind].controls : other[plugin.kind])?.find(c => c[1] === controlKey);
  if (!control) return null;
  const [label,key,min,max,initial,step,unit] = control;
  const stored = Number(plugin.params[key] ?? initial);
  const current = bound(Number.isFinite(stored) ? stored : initial,min,max);
  const commit = (raw:number, previous=current) => {
    const n = bound(Number((min + Math.round((raw-min)/step)*step).toFixed(6)),min,max);
    if (n !== previous) update(trackId,plugin.id,key,n);
    return n;
  };
  return <circle
    cx={x} cy={y} r={8} className="factory-plot-handle"
    data-graphic-handle={key} role="slider" tabIndex={0}
    aria-label={label + ' plot handle'} aria-valuemin={min} aria-valuemax={max}
    aria-valuenow={current} aria-valuetext={current + (unit && ' ' + unit)}
    onPointerDown={e=>{
      if (!e.isPrimary || e.button !== 0 || grab.current) return;
      const rect = e.currentTarget.ownerSVGElement?.getBoundingClientRect();
      if (!rect?.width || !rect.height) return;
      grab.current={id:e.pointerId,start:axis==='x'?e.clientX:e.clientY,initial:current,origin:x,decode,last:current,rect};
      e.currentTarget.setPointerCapture(e.pointerId);
      e.currentTarget.focus();
      e.preventDefault();
    }}
    onPointerMove={e=>{
      const g=grab.current;
      if (!g || g.id !== e.pointerId) return;
      const d = ((axis==='x'?e.clientX:e.clientY)-g.start)*(axis==='x'?480/g.rect.width:106/g.rect.height);
      const fine=e.shiftKey ? .1 : 1;
      const raw=g.decode ? g.decode(g.origin + d*fine) : g.initial+d/span*(max-min)*fine;
      g.last=commit(raw,g.last);
    }}
    onLostPointerCapture={()=>{grab.current=null}}
    onPointerCancel={()=>{grab.current=null}}
    onKeyDown={e=>{
      const delta = ['ArrowRight','ArrowUp'].includes(e.key) ? 1 : ['ArrowLeft','ArrowDown'].includes(e.key) ? -1 : 0;
      if (!delta && e.key!=='Home' && e.key!=='End') return;
      e.preventDefault();
      commit(e.key==='Home'?min:e.key==='End'?max:current+delta*step*(e.shiftKey?10:1));
    }}>
    <title>{label}: drag to adjust. Hold Shift for fine drag.</title>
  </circle>;
}
