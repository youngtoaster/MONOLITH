import React, {useEffect, useRef, useState} from 'react';
import {useDawStore} from '../store/useDawStore';
import type {TimelineRegion} from '../types/daw';

function edge(r: TimelineRegion, incoming: boolean) {
  return incoming ? {mode:r.fadeInMode ?? 'level',beats:r.fadeInBeats,curve:r.fadeInCurve,rate:r.fadeInRate ?? 1,pitch:r.fadeInPitch ?? 0}
    : {mode:r.fadeOutMode ?? 'level',beats:r.fadeOutBeats,curve:r.fadeOutCurve,rate:r.fadeOutRate ?? 1,pitch:r.fadeOutPitch ?? 0};
}
export function FadeEditor({clips,close,side}: {side?: 'in'|'out'; clips: TimelineRegion[]; close:()=>void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(()=>{dialog.current?.showModal();},[]);
  const pair = clips.length === 2;
  const [swap,setSwap] = useState(false);
  const outgoing = clips[swap ? 1 : 0], incoming = clips[swap ? 0 : 1];
  const [attack,setAttack] = useState(edge(clips[0],true));
  const [release,setRelease] = useState(edge(clips[0],false));
  const max = pair ? Math.min(outgoing.durationBeats,incoming.durationBeats) : outgoing.durationBeats;
  const end = outgoing.startBeat + outgoing.durationBeats;
  const overlap = pair ? end-incoming.startBeat : 0;
  const [length,setLength] = useState(overlap>0 && overlap<=max ? overlap : Math.min(1,max));
  const [power,setPower] = useState<'power'|'linear'|'sCurve'>('power');
  const apply = () => {
    const s = useDawStore.getState();
    if (pair) s.crossfadeClips(outgoing.id,incoming.id,length,power === 'sCurve' ? power : power === 'power');
    else s.updateRegion(outgoing.id,{fadeInBeats:attack.beats,fadeOutBeats:release.beats,
      fadeInMode:attack.mode,fadeOutMode:release.mode,fadeInCurve:attack.curve,fadeOutCurve:release.curve,fadeInPitch:attack.pitch,fadeOutPitch:release.pitch,fadeInRate:attack.rate,fadeOutRate:release.rate});
    close();
  };
  return <dialog ref={dialog} className="fade-editor" aria-label={pair?'Crossfade stems':'Clip fades'} onCancel={close}
    onKeyDown={e=>e.stopPropagation()}>
    <form onSubmit={e=>{e.preventDefault();apply();}}>
      <h2>{pair?'Crossfade stems':'Clip fades'}</h2>
      {pair ? <>
        <p>Fade out <strong>{outgoing.name}</strong> and fade in <strong>{incoming.name}</strong>.</p>
        <button type="button" onClick={()=>setSwap(!swap)}>Swap stem order</button>
        <label>Overlap (beats)<input type="number" step="any" min={0.000001} max={max} required value={length} onChange={e=>setLength(Number(e.target.value))}/></label>
        <label>Crossfade curve<select value={power} onChange={e=>setPower(e.target.value as typeof power)}><option value="power">Equal power</option><option value="linear">Linear</option><option value="sCurve">S-curve</option></select></label>
        <p>{Math.abs(end-length-incoming.startBeat)<0.000001 ? 'Both stems keep their timeline positions.' :
          'The incoming stem will move from beat '+(incoming.startBeat+1).toFixed(2)+' to beat '+(end-length+1).toFixed(2)+'.'}</p>
      </> : <>
        <p>{outgoing.name}</p>
        <div className="fade-columns">{(['Fade in','Fade out'] as const).map((label,i)=>{
          if (side && side!==(i?'out':'in')) return null;
          const value = i?release:attack, set = i?setRelease:setAttack;
          return <fieldset key={label}><legend>{label}</legend>
            <label>Fade type<select value={value.mode} onChange={e=>set({...value,mode:e.target.value as typeof value.mode})}>
              <option value="level">{label}</option><option value="speed">{i?'Slow down':'Speed up'}</option><option value="sCurve">S-curve</option>
            </select></label>
            <label>Length (beats)<input type="number" min={0} max={max} step="any" required value={value.beats} onChange={e=>set({...value,beats:Number(e.target.value)})}/></label>
            <label>Curve · {value.curve.toFixed(2)}<input type="range" min={-1} max={1} step={0.01} value={value.curve} onChange={e=>set({...value,curve:Number(e.target.value)})}/></label>
            <label>Edge pitch (semitones)<input type="number" min={-12} max={12} step="any" required value={value.pitch} onChange={e=>set({...value,pitch:Number(e.target.value)})}/></label>
            {value.mode !== 'speed' && <label>Edge speed · {value.rate.toFixed(2)}×<input type="range" min={0.5} max={2} step={0.01} value={value.rate} onChange={e=>set({...value,rate:Number(e.target.value)})}/></label>}
          </fieldset>;
        })}</div>
        <p>Pitch shifts the fade without moving the clip. Speed adds a tape-style bend and returns to the original timing at the inner edge.</p>
        {!side && <button type="button" onClick={()=>{setAttack(release);setRelease(attack);}}>Reverse fades · swap ends</button>}
      </>}
      <footer><button type="button" onClick={close}>Cancel</button><button type="submit">Apply {pair?'crossfade':'fades'}</button></footer>
    </form>
  </dialog>;
}
