import React, { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { createRoot } from 'react-dom/client';
import { STOCK_PLUGIN_CATALOG } from '../data/defaultSession';
import { mapLogicInsert } from '../engine/logicMapping';
import { engineBridge } from '../engine/tauriBridge';
import type { Track, DiscoveredExternalPlugin, PluginInstance } from '../types/daw';

type Props = { tracks: Track[]; library: DiscoveredExternalPlugin[]; importing: boolean; warnings: string[]; finish: (tracks: Track[] | null) => void };

function Review({ tracks, library, importing, warnings, finish }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState(tracks);
  const [active, setActive] = useState('');
  const [query, setQuery] = useState('');
  const [onlyIssues, setOnlyIssues] = useState(false);
  const [group, setGroup] = useState(true);
  const [busy, setBusy] = useState('');
  const [notice,setNotice] = useState('');
  useEffect(() => { dialog.current?.showModal(); }, []);
  const rows = draft.flatMap(t => t.inserts.filter(i => i.logicSource).map(i => ({ t, i })));
  const unmatched = rows.filter(({ i }) => i.logicRecall === 'unmatched').length;
  const selected = rows.find(({ i }) => i.id === active)?.i;
  const fx = selected?.logicSource;
  const options = [...library.map(p => ({ id: p.id, name: p.name, vendor: p.vendor + ' · ' + p.format })),
    ...STOCK_PLUGIN_CATALOG.map(p => ({ id: 'stock:' + p.kind, name: p.name, vendor: 'Monolith DSP' }))];
  const assign = (target: string) => {
    if (!fx) return;
    setDraft(draft.map(t => ({...t, inserts: t.inserts.map(i => {
      const src = i.logicSource;
      if (!src || (i.id !== active && !(group && src.Name === fx.Name && src.Manufacturer === fx.Manufacturer && src.Subtype === fx.Subtype))) return i;
      return mapLogicInsert(src, target, library);
    })})));
    setActive(''); setQuery('');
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
  return <dialog ref={dialog} aria-label="Logic plug-in assignments" onCancel={e => {e.preventDefault(); if (!busy) finish(null);}}
    className="studio-dialog m-auto w-[min(850px,95vw)] max-h-[90vh] overflow-y-auto rounded-xl border border-white/15 bg-studio-surface p-5 text-studio-ink backdrop:bg-black/70">
    <h2 className="text-lg font-semibold">Logic plug-in assignments</h2>
    <p className="my-2 text-sm">{rows.length - unmatched} matched · {unmatched} need a plug-in. Original settings stay with every slot.</p>
    {warnings.length > 0 && <details className="my-2 text-xs"><summary>Import notes ({warnings.length})</summary>{warnings.map((w,n) => <p key={n}>{w}</p>)}</details>}
    <fieldset disabled={!!busy}><label className="text-xs"><input type="checkbox" checked={onlyIssues} onChange={e=>setOnlyIssues(e.target.checked)}/> Show assignments needing attention</label>
    <div className="my-3 max-h-[38vh] overflow-y-auto">{rows.filter(({i}) => !onlyIssues || i.logicRecall !== 'restored').map(({t,i}) =>
      <button type="button" key={i.id} onClick={()=>{setActive(i.id);setQuery('');}} className={'grid w-full grid-cols-2 gap-2 border-b border-white/10 p-2 text-left text-sm hover:bg-white/10 '+(i.id===active?'bg-white/10':'')}>
        <span>{i.logicSource!.WavesName || i.logicSource!.Name}<small className="block text-studio-muted">{t.name} · {i.logicSource!.Role} Slot {i.logicSource!.Slot} · {i.logicSource!.Setting}</small></span>
        <span>{i.logicRecall==='unmatched'?'Choose installed plug-in…':i.name}<small className="block text-studio-muted">{i.logicRecall==='restored'?'Preset verified':i.logicRecall==='unmatched'?'Missing assignment':'Matched · check settings'}</small></span>
      </button>)}</div>
    {selected && <section className="mb-3"><h3 className="font-semibold">Assign {fx?.Name}</h3>
      {fx?.WavesState && <button type="button" onClick={()=>void exportPreset()} className="my-1 hw-keycap px-2 py-1">Export original Waves preset…</button>}
      <input aria-label="Search installed plug-ins" placeholder="Search installed plug-ins" className="my-2 w-full rounded bg-black/30 p-2" value={query} onChange={e=>setQuery(e.target.value)}/>
      <select aria-label="Installed plug-in" className="w-full bg-studio-base p-2" value="" onChange={e=>assign(e.target.value)}><option value="" disabled>Select replacement…</option><option value="missing">Leave unmatched</option>
      {options.filter(o=>(o.name+' '+o.vendor).toLowerCase().includes(query.toLowerCase())).map(o=><option key={o.id} value={o.id}>{o.name} · {o.vendor}</option>)}</select>
      <label className="text-xs"><input type="checkbox" checked={group} onChange={e=>setGroup(e.target.checked)}/> Apply to all instances of this Logic plug-in</label></section>}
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
