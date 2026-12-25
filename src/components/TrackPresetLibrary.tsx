import React,{useEffect,useRef,useState} from 'react';
import {useDawStore} from '../store/useDawStore';
import {engineBridge} from '../engine/tauriBridge';
import {deleteTrackPreset,listTrackPresets,makeTrackPreset,presetChannels,saveTrackPreset,type TrackPreset} from '../engine/trackPresets';
import type {Track} from '../types/daw';

export function TrackPresetLibrary({track}:{track:Track}) {
  const dialog=useRef<HTMLDialogElement>(null);
  const [all,setAll]=useState<TrackPreset[]>([]);
  const [selected,select]=useState('');
  const [name,setName]=useState('');
  const [busy,setBusy]=useState(false);
  const [applying,setApplying]=useState<AbortController|null>(null);
  useEffect(()=>()=>applying?.abort(),[applying]);
  const [status,setStatus]=useState('');
  const preset=all.find(p=>p.id===selected);
  const run=async(action:()=>Promise<void>)=>{
    setBusy(true);setStatus('');
    try {await action();} catch(e){setStatus(e instanceof Error?e.message:String(e));} finally {setBusy(false);}
  };
  const refresh=async()=>setAll((await listTrackPresets()).sort((a,b)=>a.name.localeCompare(b.name)));
  const open=()=>{dialog.current?.showModal();setName(track.name);select('');void run(refresh);};
  const save=async()=>{
    const state=useDawStore.getState();
    const project=state.exportMonoBundleJson();
    const channels=presetChannels(project.tracks,track.id);
    const snapshot=await engineBridge.snapshotProjectPlugins({...project,tracks:channels});
    const saved=makeTrackPreset(name,snapshot.tracks,project.tracks);
    await saveTrackPreset(saved);await refresh();select(saved.id);setStatus('Saved for use in any project.');
  };
  const apply=async(preset:TrackPreset)=>{
    const request=new AbortController();
    setApplying(request);
    try {
      const notes=await useDawStore.getState().loadTrackPreset(track.id,preset,request.signal);
      setStatus(['Applied to '+track.name+'.',...notes].join(' '));
    } finally {setApplying(null);}
  };
  const cancelApply=()=>{
    applying?.abort();
    setStatus('Canceling…');
  };
  return <>
    <button className="hw-keycap track-presets-open px-1 mt-1 text-[10px]" onClick={open}>Track presets…</button>
    <dialog ref={dialog} className="track-presets" aria-label="Track presets" onCancel={e=>{
      if(busy){e.preventDefault();if(applying)cancelApply();}
    }}>
      <header><h2>Track presets</h2>
        <button disabled={busy && (!applying || applying.signal.aborted)}
          onClick={applying?cancelApply:()=>dialog.current?.close()}>{applying?'Cancel apply':'Close'}</button>
      </header>
      <fieldset disabled={busy}><form onSubmit={e=>{e.preventDefault();void run(save);}}>
        <label>Save settings from {track.name}<input aria-label="Track preset name" value={name} maxLength={90} onChange={e=>setName(e.target.value)}/></label>
        <button disabled={!name.trim()}>Save new preset</button>
      </form>
      <label>Saved track presets<select value={selected} onChange={e=>{select(e.target.value);setStatus('');}}>
        <option value="">Choose a preset…</option>{all.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
      {preset && <section><strong>{preset.name}</strong><p>{preset.source.inserts.map(p=>p.name).join(' → ') || 'No inserts'}</p>
        <p>{preset.buses.length?'Creates dedicated buses: '+preset.buses.map(b=>b.name).join(', '):'Routes to the project master.'}</p>
        <p>Apply replaces this track’s inserts, mix settings, automation, sends and output. Its clips and recording input stay in place.</p>
        <button onClick={()=>void run(()=>apply(preset))}>Apply to {track.name}</button>
        <button onClick={()=>void run(async()=>{
          await deleteTrackPreset(preset.id);await refresh();select('');setStatus('Deleted from saved track presets.');
        })}>Delete preset</button></section>}
      </fieldset><p role="status">{busy && !applying?.signal.aborted ? applying?'Checking plug-in settings…':'Working…' : status}</p>
    </dialog>
  </>;
}
