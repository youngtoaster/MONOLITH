import React, { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { createRoot } from 'react-dom/client';
import { STOCK_PLUGIN_CATALOG } from '../data/defaultSession';
import { linkMissingRemakes, importedPluginKey, needsImportedPluginAssignment, replaceLogicAssignments, restoreImportedPluginPresets } from '../engine/logicMapping';
import { engineBridge } from '../engine/tauriBridge';
import type { Track, DiscoveredExternalPlugin } from '../types/daw';

type Props = { tracks: Track[]; library: DiscoveredExternalPlugin[]; importing: boolean; warnings: string[]; finish: (tracks: Track[] | null) => void };

const FILTERS = [
  ['all', 'Show all'],
  ['fixed', 'Fixed'],
  ['issues', 'Needs fixing'],
  ['skipped', 'Skipped'],
] as const;

function Review({ tracks, library, importing, warnings, finish }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState(()=>linkMissingRemakes(tracks));
  const [active, setActive] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<(typeof FILTERS)[number][0]>('all');
  const [showResults, setShowResults] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState('');
  const [notice,setNotice] = useState('');
  useEffect(() => { dialog.current?.showModal(); }, []);
  const rows = draft.flatMap(track => track.inserts.flatMap(insert => {
    const source = insert.logicSource;
    return source ? [{ track, insert, source, key: importedPluginKey(source), needsFix: needsImportedPluginAssignment(insert) }] : [];
  }));
  const issues = rows.filter(row => row.needsFix);
  const groups = new Map<string, typeof rows>();
  for (const row of issues) {
    const group = groups.get(row.key);
    if (group) group.push(row);
    else groups.set(row.key, [row]);
  }
  const current = rows.find(row => row.insert.id === active);
  const fx = current?.source;
  const assignments = current ? rows.filter(row => row.key === current.key) : [];
  const presets = assignments.filter(row => row.source.WavesState);
  const options = [...library.map(p => ({ id: p.id, name: p.name, vendor: p.vendor + ' · ' + p.format })),
    ...STOCK_PLUGIN_CATALOG.map(p => ({ id: 'stock:' + p.kind, name: p.name, vendor: 'Monolith DSP' }))];
  const choose = (id: string) => {
    setActive(id);
    setQuery('');
    setNotice('');
    setShowResults(false);
  };
  const searchTerms = query.trim().toLowerCase().split(/\s+/);
  const matches = options.filter(o => searchTerms.every(term => (o.name + ' ' + o.vendor).toLowerCase().includes(term)));
  const assign = (target: string) => {
    if (!fx) return;
    setDraft(replaceLogicAssignments(draft, fx, target, library));
    choose('');
    setNotice(target === 'skip' ? `Skipped ${assignments.length} matching slots. You can assign them later.` : target === 'missing'
      ? `Left ${assignments.length} matching slots unmatched.`
      : `Assigned ${assignments.length} matching slots. Each slot retains its own source preset.`);
  };
  const exportPreset = async (preset: string) => {
    try {
      const data = atob(preset);
      const start = data.indexOf('<PresetChunkXMLTree');
      const end = data.indexOf('</PresetChunkXMLTree>', start);
      if (start < 0 || end < 0) throw new Error('This preset has no exportable Waves XML.');
      const bytes = Uint8Array.from(data.slice(start, end + '</PresetChunkXMLTree>'.length), c => c.charCodeAt(0));
      const saved = await invoke<boolean>('save_logic_waves_preset', { xml: new TextDecoder().decode(bytes) });
      if (saved) setNotice('Preset exported. Open it from the Waves editor’s Load menu.');
    } catch (err) { setNotice(String(err)); }
  };
  const commit = async () => {
    setBusy('Applying assignments…');
    try {
      const result = await restoreImportedPluginPresets(draft, tracks, importing, (insert, preset, nativeState) => {
        setBusy('Checking preset · ' + insert.name);
        return engineBridge.convertLogicPreset(insert, preset, nativeState);
      });
      finish(result);
    } finally { setBusy(''); }
  };
  const skipped = rows.filter(row => row.insert.logicRecall === 'skipped');
  const fixed = rows.filter(row => !row.needsFix && row.insert.logicRecall !== 'skipped');
  const counts = { all: rows.length, fixed: fixed.length, issues: issues.length, skipped: skipped.length };
  const visible = filter === 'fixed' ? fixed : filter === 'skipped' ? skipped : rows;
  return <dialog ref={dialog} aria-label="Imported plug-in assignments" onCancel={e => {e.preventDefault(); if (!busy) finish(null);}}
    className="logic-review studio-dialog m-auto w-[min(850px,95vw)] max-h-[90vh] overflow-y-auto rounded-xl border border-white/15 bg-studio-surface p-5 text-studio-ink backdrop:bg-black/70">
    <header className="assignment-header"><h2>Imported plug-in assignments</h2>
    <p className="my-2 text-sm">{counts.fixed} assigned · {counts.issues} need a plug-in · {counts.skipped} skipped</p></header>
    <p className="assignment-note">Recognized Logic and Waves inserts link to MONOLITH equivalents. Review their settings or choose an installed plug-in to recall a compatible preset.</p>
    {warnings.length > 0 && <details className="my-2 text-xs"><summary>Import notes ({warnings.length})</summary>{warnings.map((w,n) => <p key={n}>{w}</p>)}</details>}
    <fieldset disabled={!!busy}><div className="flex flex-wrap gap-2" role="group" aria-label="Filter assignments">
      {FILTERS.map(([value, label]) => (
        <button key={value} type="button" aria-pressed={filter === value} onClick={() => { setFilter(value); choose(''); }}>
          {label} ({counts[value]})
        </button>
      ))}
    </div>
    <div className="assignment-workspace"><div className="assignment-list my-3 max-h-[38vh] space-y-1 overflow-y-auto">
      {counts[filter] === 0 && <p className="p-2 text-sm">{filter === 'issues' ? 'No slots need a replacement.' : 'No assignments to show.'}</p>}
      {filter === 'issues' ? Array.from(groups, ([key, group]) => {
        const first = group[0];
        const names = [...new Set(group.map(row => row.track.name))];
        return <button type="button" key={key} aria-pressed={current?.key === key}
          onClick={() => choose(first.insert.id)} className="grid w-full grid-cols-2 gap-2 p-2 text-left text-sm">
          <span>{first.source.WavesName || first.source.Name}<small className="block">{names.join(', ')}</small></span>
          <span>{group.length} {group.length === 1 ? 'slot needs' : 'slots need'} a plug-in<small className="block">Choose replacement…</small></span>
        </button>;
      }) : visible.map(({track, insert, source, needsFix}) => (
        <button type="button" key={insert.id} aria-pressed={insert.id === active}
          onClick={() => choose(insert.id)} className="grid w-full grid-cols-2 gap-2 p-2 text-left text-sm">
          <span>{source.WavesName || source.Name}<small className="block">{track.name} · {source.Role} Slot {source.Slot} · {source.Setting}</small></span>
          <span>{insert.logicRecall === 'skipped' ? 'Skipped' : needsFix ? 'Choose installed plug-in…' : insert.name}<small className="block">
            {insert.logicRecall === 'skipped' ? 'Excluded from processing' : needsFix ? 'Missing assignment' : insert.logicRecall === 'restored' ? 'Preset restored' : 'Assigned · original preset retained for manual recall'}
          </small></span>
        </button>
      ))}
    </div>
    {current ? <section className="mb-3"><h3 className="font-semibold">Assign {current.source.WavesName || current.source.Name}</h3>
      <p className="my-1 text-sm">Replacement applies to all {assignments.length} matching {assignments.length === 1 ? 'slot' : 'slots'} in this project.</p>
      {filter === 'issues' && presets.length > 0 && <details className="my-2 text-sm">
        <summary>Export original Waves presets by slot</summary>
        {presets.map(({ track, insert, source }) => <button className="m-1" type="button" key={insert.id}
          onClick={() => void exportPreset(source.WavesState!)}>{track.name} · Slot {source.Slot}</button>)}
      </details>}
      {filter !== 'issues' && current.source.WavesState && <button type="button" className="my-1"
        onClick={() => void exportPreset(current.source.WavesState!)}>Export original Waves preset…</button>}
      <form className="my-2 flex gap-2" onSubmit={e=>{e.preventDefault(); setShowResults(true); searchInput.current?.focus();}}>
        <input ref={searchInput} aria-label="Search installed plug-ins" placeholder="Plug-in name or vendor" className="min-w-0 flex-1 p-2" value={query} onChange={e=>{setQuery(e.target.value);setShowResults(true);}}/>
        <button type="submit">Search</button>
      </form>
      {showResults && <div className="logic-results" aria-label="Installed plug-in results">
        {matches.length === 0 && <p className="p-2 text-sm">No installed plug-ins match this search.</p>}
        {matches.map(o=><button type="button" key={o.id} onClick={()=>assign(o.id)}>{o.name}<small>{o.vendor}</small></button>)}
      </div>}
      <button type="button" className="my-2" onClick={()=>assign('skip')}>Don’t assign</button></section> :
      <section className="assignment-empty"><h3>Replacement</h3><p>Select a source plug-in to match or skip its slots.</p></section>}
    </div>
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
