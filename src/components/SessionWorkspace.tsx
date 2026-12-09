import React, { useRef, useState } from 'react';
import { Bookmark, Layers, X, Trash2 } from 'lucide-react';
import { useDawStore } from '../store/useDawStore';

const state = useDawStore.getState;

export function SessionWorkspace() {
  const notebook = useDawStore(s => s.notebook);
  const meter = useDawStore(s => s.timeSigNum);
  const selected = useDawStore(s => s.selectedRegionIds.length);
  const recording = useDawStore(s => s.isRecording);
  const [page, setPage] = useState<'sections' | 'mixes'>('sections');
  const [name, setName] = useState('');
  const [source, setSource] = useState('cycle');
  const dialog = useRef<HTMLDialogElement>(null);
  const open = (which: typeof page) => {
    setPage(which); setName(''); dialog.current?.showModal();
  };
  const sections = page === 'sections';
  const position = (beat: number) => `${Math.floor(beat / meter) + 1}.${+(beat % meter + 1).toFixed(2)}`;
  return <>
    <button onClick={() => open('sections')} title="Song sections"><Bookmark size={18}/><span>Sections</span></button>
    <button onClick={() => open('mixes')} title="Mix versions"><Layers size={18}/><span>Mix versions</span></button>
    <dialog ref={dialog} className="session-workbook" aria-label={sections ? 'Song sections' : 'Mix versions'}>
      <header><h2>{sections ? 'Song sections' : 'Mix versions'}</h2><button aria-label="Close" onClick={()=>dialog.current?.close()}><X size={18}/></button></header>
      <p>{sections ? 'Save a verse, chorus or take range. Jump to it or cycle it during playback.' : 'Capture fader levels, pan, mute and solo across the mixer. Recall a version to compare balances.'}</p>
      <form onSubmit={e => { e.preventDefault(); if (sections) state().captureSection(name, source === 'clips'); else state().snapshotMix(name); setName(''); }}>
        <input aria-label="Name" maxLength={80} placeholder={sections ? 'Section name' : 'Mix name'} value={name} onChange={e=>setName(e.target.value)}/>
        {sections && <select aria-label="Section range" value={source} onChange={e=>setSource(e.target.value)}>
          <option value="cycle">Cycle range</option><option value="clips">Selected clips</option></select>}
        <button className="capture-button" disabled={sections && source === 'clips' && !selected}>Capture</button>
      </form>
      <ul>{sections ? notebook.sections.map(s=><li key={s.id}>
        <div><strong>{s.name}</strong><small>Bars {position(s.start)} – {position(s.end)}</small></div>
        <button disabled={recording} onClick={()=>{state().launchSection(s,false);dialog.current?.close();}}>Jump</button>
        <button disabled={recording} onClick={()=>{state().launchSection(s,true);dialog.current?.close();}}>Cycle</button>
        <button aria-label={'Remove '+s.name} onClick={()=>state().removeNotebookItem('sections',s.id)}><Trash2 size={14}/></button>
      </li>) : notebook.mixes.map(m=><li key={m.id}>
        <div><strong>{m.name}</strong><small>{m.channels.length} channels</small></div>
        <button onClick={()=>state().recallMix(m.id)}>Recall</button>
        <button aria-label={'Remove '+m.name} onClick={()=>state().removeNotebookItem('mixes',m.id)}><Trash2 size={14}/></button>
      </li>)}</ul>
      {!notebook[page].length && <p className="empty-list">{sections ? 'No sections saved in this song.' : 'No mix versions saved in this song.'}</p>}
    </dialog>
  </>;
}
