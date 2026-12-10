import React, { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { createRoot } from 'react-dom/client';
import { STOCK_PLUGIN_CATALOG } from '../data/defaultSession';
import { replaceLogicAssignments, sameLogicPlugin } from '../engine/logicMapping';
import { engineBridge } from '../engine/tauriBridge';
import type { Track, DiscoveredExternalPlugin, PluginInstance } from '../types/daw';

type Props = { tracks: Track[]; library: DiscoveredExternalPlugin[]; importing: boolean; warnings: string[]; finish: (tracks: Track[] | null) => void };

function Review({ tracks, library, importing, warnings, finish }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState(tracks);
  const [active, setActive] = useState('');
  const [query, setQuery] = useState('');
  const [onlyIssues, setOnlyIssues] = useState(false);
  const [showResults, setShowResults] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState('');
  const [notice,setNotice] = useState('');
  useEffect(() => { dialog.current?.showModal(); }, []);
  const rows = draft.flatMap(t => t.inserts.filter(i => i.logicSource).map(i => ({ t, i })));
  const unmatched = rows.filter(({ i }) => i.logicRecall === 'unmatched').length;
  const selected = rows.find(({ i }) => i.id === active)?.i;
  const fx = selected?.logicSource;
  const options = [...library.map(p => ({ id: p.id, name: p.name, vendor: p.vendor + ' · ' + p.format })),
    ...STOCK_PLUGIN_CATALOG.map(p => ({ id: 'stock:' + p.kind, name: p.name, vendor: 'Monolith DSP' }))];
  const instances = fx ? rows.filter(({ i }) => sameLogicPlugin(i.logicSource!, fx)).length : 0;
  const searchTerms = query.trim().toLowerCase().split(/\s+/);
  const matches = options.filter(o => searchTerms.every(term => (o.name + ' ' + o.vendor).toLowerCase().includes(term)));
  const assign = (target: string) => {
    if (!fx) return;
    setDraft(replaceLogicAssignments(draft, fx, target, library));
    setNotice(`Updated ${instances} matching ${instances === 1 ? 'slot' : 'slots'}. Each keeps its original settings.`);
    setActive(''); setQuery(''); setShowResults(false);
  };
  const exportPreset = async () => {
    if (!fx?.WavesState) return;
    try {
      const data = atob(fx.WavesState);
      const start = data.indexOf('<PresetChunkXMLTree');
      const end = data.indexOf('</PresetChunkXMLTree>', start);
      if (start < 0 || end < 0) throw new Error('This preset has no exportable Waves XML.');
      const bytes = Uint8Array.from(data.slice(start, end + '</PresetChunkXMLTree>'.length), c => c.charCodeAt(0));
      const saved = await invoke<boolean>('save_logic_waves_preset', { xml: new TextDecoder().decode(bytes) });
      if (saved) setNotice('Preset exported. Open it from the Waves editor’s Load menu.');
    } catch (err) { setNotice(String(err)); }
  };
  const commit = async () => {
    const result: Track[] = [];
    const original = new Set(tracks.flatMap(t => t.inserts.map(i => i.id)));
    try {
      for (const track of draft) {
        const inserts: PluginInstance[] = [];
        for (const i of track.inserts) {
          const preset = i.logicSource?.WavesState;
          if (preset && i.externalFormat === 'VST3' && /waves/i.test(i.vendor) && i.logicRecall === 'review' && (importing || !original.has(i.id))) {
            setBusy('Checking preset · ' + i.name);
            const state = await engineBridge.convertLogicPreset(i, preset).catch(() => null);
            inserts.push(state ? {...i, stateChunkB64: state, logicRecall:'restored'} : i);
          } else inserts.push(i);
        }
        result.push({...track, inserts});
      }
      finish(result);
    } finally { setBusy(''); }
  };
  return <dialog ref={dialog} aria-label="Imported plug-in assignments" onCancel={e => {e.preventDefault(); if (!busy) finish(null);}}
    className="logic-review studio-dialog m-auto w-[min(850px,95vw)] max-h-[90vh] overflow-y-auto rounded-xl border border-white/15 bg-studio-surface p-5 text-studio-ink backdrop:bg-black/70">
    <h2 className="text-lg font-semibold">Imported plug-in assignments</h2>
    <p className="my-2 text-sm">{rows.length - unmatched} matched · {unmatched} need a plug-in. Original settings stay with every slot.</p>
    {warnings.length > 0 && <details className="my-2 text-xs"><summary>Import notes ({warnings.length})</summary>{warnings.map((w,n) => <p key={n}>{w}</p>)}</details>}
    <fieldset disabled={!!busy}><div className="flex flex-wrap gap-2" role="group" aria-label="Filter assignments">
      <button type="button" aria-pressed={!onlyIssues} onClick={()=>{setOnlyIssues(false);setActive('');}}>All slots ({rows.length})</button>
      <button type="button" aria-pressed={onlyIssues} onClick={()=>{setOnlyIssues(true);setActive('');}}>Needs fixing ({rows.filter(({i})=>i.logicRecall !== 'restored').length})</button>
    </div>
    <div className="my-3 max-h-[38vh] overflow-y-auto">{rows.filter(({i}) => !onlyIssues || i.logicRecall !== 'restored').map(({t,i}) =>
      <button type="button" key={i.id} onClick={()=>{setActive(i.id);setQuery('');setNotice('');setShowResults(false);}} className={'grid w-full grid-cols-2 gap-2 border-b border-white/10 p-2 text-left text-sm hover:bg-white/10 '+(i.id===active?'bg-white/10':'')}>
        <span>{i.logicSource!.WavesName || i.logicSource!.Name}<small className="block text-studio-muted">{t.name} · {i.logicSource!.Role} Slot {i.logicSource!.Slot} · {i.logicSource!.Setting}</small></span>
        <span>{i.logicRecall==='unmatched'?'Choose installed plug-in…':i.name}<small className="block text-studio-muted">{i.logicRecall==='restored'?'Preset verified':i.logicRecall==='unmatched'?'Missing assignment':'Matched · check settings'}</small></span>
      </button>)}</div>
    {selected && <section className="mb-3"><h3 className="font-semibold">Assign {fx?.Name}</h3>
      {fx?.WavesState && <button type="button" onClick={()=>void exportPreset()} className="my-1 hw-keycap px-2 py-1">Export original Waves preset…</button>}
      <p className="my-1 text-sm">Replacement applies to {instances} matching {instances === 1 ? 'slot' : 'slots'} in this project.</p>
      <form className="my-2 flex gap-2" onSubmit={e=>{e.preventDefault(); setShowResults(true); searchInput.current?.focus();}}>
        <input ref={searchInput} aria-label="Search installed plug-ins" placeholder="Plug-in name or vendor" className="min-w-0 flex-1 p-2" value={query} onChange={e=>{setQuery(e.target.value);setShowResults(true);}}/>
        <button type="submit">Search</button>
      </form>
      {showResults && <div className="logic-results" aria-label="Installed plug-in results">
        {matches.length === 0 && <p className="p-2 text-sm">No installed plug-ins match this search.</p>}
        {matches.map(o=><button type="button" key={o.id} onClick={()=>assign(o.id)}>{o.name}<small>{o.vendor}</small></button>)}
      </div>}
      <button type="button" className="my-2" onClick={()=>assign('missing')}>Leave unmatched</button></section>}
    {notice && <p role="status" className="text-sm">{notice}</p>}
    <div className="flex justify-end gap-3"><button onClick={()=>finish(null)}>Cancel</button><button className="hw-keycap px-3 py-2" onClick={()=>void commit()}>{busy || (importing?'Import project':'Apply assignments')}</button></div></fieldset>
  </dialog>;
}
export function reviewLogicInserts(tracks: Track[], library: DiscoveredExternalPlugin[], importing: boolean, warnings: string[] = []) {
  return new Promise<Track[] | null>(resolve => {
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    const finish = (value: Track[] | null) => { root.unmount(); host.remove(); resolve(value); };
    root.render(<Review {...{tracks,library,importing,warnings,finish}}/>);
  });
}
