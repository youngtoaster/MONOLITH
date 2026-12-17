import React, { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { createRoot } from 'react-dom/client';
import { STOCK_PLUGIN_CATALOG } from '../data/defaultSession';
import { linkMissingImports, importedPluginKey, needsImportedPluginAssignment, replaceLogicAssignments, restoreImportedPluginPresets } from '../engine/logicMapping';
import { engineBridge } from '../engine/tauriBridge';
import type { Track, DiscoveredExternalPlugin } from '../types/daw';

type ApplyReview = (tracks: Track[], signal: AbortSignal) => Promise<void>;
type Props = {
  tracks: Track[];
  library: DiscoveredExternalPlugin[];
  importing: boolean;
  warnings: string[];
  finish: (tracks: Track[] | null) => void;
  applyReview?: ApplyReview;
};

const FILTERS = [
  ['all', 'All slots'],
  ['fixed', 'Assigned'],
  ['issues', 'Unresolved'],
  ['skipped', 'Skipped'],
] as const;

function Review({ tracks, library, importing, warnings, finish, applyReview }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState(() => importing ? tracks : linkMissingImports(tracks, library));
  const [active, setActive] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<(typeof FILTERS)[number][0]>('all');
  const [busy, setBusy] = useState('');
  const [pending, setPending] = useState<AbortController | null>(null);
  useEffect(() => () => pending?.abort(), [pending]);
  const [notice,setNotice] = useState('');
  useEffect(() => { dialog.current?.showModal(); }, []);
  const [search, setSearch] = useState('');
  const [history, setHistory] = useState<Track[][]>([]);
  const [meter, setMeter] = useState({ done: 0, total: 1 });
  const rows = React.useMemo(() => draft.flatMap(track => track.inserts.flatMap(insert => {
    const source = insert.logicSource;
    if (!source) return [];
    const status: Exclude<typeof filter, 'all'> = needsImportedPluginAssignment(insert) ? 'issues' : insert.logicRecall === 'skipped' ? 'skipped' : 'fixed';
    return [{ track, insert, source, key: importedPluginKey(source), status }];
  })), [draft]);
  const counts = { all: rows.length, fixed: 0, issues: 0, skipped: 0 };
  const groups = new Map<string, typeof rows>();
  const visible = new Set<string>();
  const needle = search.trim().toLowerCase();
  for (const row of rows) {
    counts[row.status]++;
    const group = groups.get(row.key);
    if (group) group.push(row);
    else groups.set(row.key, [row]);
    if ((filter === 'all' || filter === row.status) &&
      [row.track.name, row.source.Name, row.source.WavesName, row.source.Setting, row.insert.name]
        .some(value => value?.toLowerCase().includes(needle))) visible.add(row.key);
  }
  const keys = [...visible].sort((a,b) => Number(groups.get(b)!.some(r => r.status === 'issues'))
    - Number(groups.get(a)!.some(r => r.status === 'issues')));
  const selected = visible.has(active) ? active : keys[0];
  const assignments = groups.get(selected) ?? [];
  const fx = assignments[0]?.source;
  const options = React.useMemo(() => [
    ...STOCK_PLUGIN_CATALOG.map(p => ({ id: 'stock:' + p.kind, name: p.name, vendor: 'MONOLITH DSP' })),
    ...library.map(p => ({ id: p.id, name: p.name, vendor: p.vendor + ' · ' + p.format })),
  ], [library]);
  const choose = (key: string) => {
    setActive(key);
    setQuery('');
    setNotice('');
  };
  const terms = query.trim().toLowerCase().split(/\s+/);
  const matches = options.filter(o => terms.every(term => (o.name + ' ' + o.vendor).toLowerCase().includes(term)));
  const assign = (target: string) => {
    if (!fx) return;
    const next = replaceLogicAssignments(draft, fx, target, library);
    if (next.every((track,i) => track === draft[i])) {
      setNotice('All matching slots already use this choice.');
      return;
    }
    setHistory(previous => [...previous.slice(-19), draft]);
    setDraft(next);
    choose(keys[keys.indexOf(selected) + 1] ?? selected);
    setNotice(`${fx.WavesName || fx.Name} · ${target === 'skip' ? 'Skipped' : options.find(o => o.id === target)?.name} · ${assignments.length} matching ${assignments.length === 1 ? 'slot' : 'slots'}`);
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
  const cancel = () => {
    if (pending) {
      pending.abort();
      setBusy('Canceling…');
    } else if (!busy) finish(null);
  };
  const commit = async () => {
    const request = applyReview ? new AbortController() : null;
    setPending(request);
    setBusy('Applying assignments…');
    try {
      const result = await restoreImportedPluginPresets(draft, tracks, importing,
        (insert, preset, native) => engineBridge.convertLogicPreset(insert, preset, native),
        (done, total, name) => {
          if (request?.signal.aborted) throw new Error('Apply canceled.');
          setMeter({ done, total });
          setBusy(`Checking slot ${done + 1} of ${total} · ${name}`);
        });
      if (request && applyReview) {
        setBusy('Reading current plug-in settings for Undo…');
        await applyReview(result, request.signal);
      }
      finish(result);
    } catch (error) {
      setBusy('');
      setPending(null);
      setNotice(error instanceof Error ? error.message : String(error));
    }
  };
  return <dialog ref={dialog} aria-label="Imported plug-in assignments" onCancel={e => {e.preventDefault(); cancel();}}
    className="logic-review studio-dialog">
    <header className="assignment-header">
      <small>MONOLITH &nbsp; / &nbsp; {importing ? 'PROJECT IMPORT' : 'MIXER'}</small>
      <h2>Imported plug-in assignments</h2>
      <p>{groups.size} source plug-ins · {rows.length} slots across {new Set(rows.map(r => r.track.id)).size} tracks</p>
      {rows.length > 0 && <div className="assignment-strip" aria-hidden="true">
        {(['fixed','issues','skipped'] as const).map(status => <i key={status} data-state={status} style={{flex: counts[status]}}/>)}
      </div>}
    </header>
    {warnings.length > 0 && <details className="assignment-notes"><summary>Import notes ({warnings.length})</summary>{warnings.map((w,n) => <p key={n}>{w}</p>)}</details>}
    <fieldset disabled={!!busy && !pending}>
      <div className="assignment-tools" inert={!!pending}>
        <div role="group" aria-label="Filter assignments">
          {FILTERS.map(([value, label]) => <button key={value} aria-pressed={filter === value}
            onClick={() => { setFilter(value); choose(''); }}>{label} {counts[value]}</button>)}
        </div>
        <input type="search" aria-label="Find source or track" placeholder="Find a track, plug-in or preset" value={search}
          onChange={e => {setSearch(e.target.value); choose('');}}/>
      </div>
      <div className="assignment-workspace" inert={!!pending}>
        <div className="assignment-list">
          {!keys.length && <p>{!rows.length ? 'No plug-ins in this project.' : 'No groups match these filters.'}</p>}
          {keys.map(key => {
            const group = groups.get(key)!;
            const first = group[0];
            const targets = new Set(group.map(r => r.status === 'fixed' ? r.insert.name : r.status === 'issues' ? 'Needs assignment' : 'Skipped'));
            const status = group.some(r => r.status === 'issues') ? 'issues' : first.status;
            return <button key={key} aria-pressed={key === selected} onClick={() => choose(key)}>
              <span>{first.source.WavesName || first.source.Name}<small>{group.length} {group.length === 1 ? 'slot' : 'slots'} · {first.track.name}{group.length > 1 ? ' …' : ''}</small></span>
              <span data-state={status}>{targets.size > 1 ? 'Mixed assignments' : [...targets][0]}</span>
            </button>;
          })}
        </div>
        {fx && <section key={selected}>
          <h3>{fx.WavesName || fx.Name}</h3>
          <p>{assignments.length === 1 ? 'Changes affect this slot only.' : `Changes affect all ${assignments.length} matching slots, including any hidden by filters.`}</p>
          <details><summary>Tracks and original presets</summary>
            {assignments.map(({track, insert, source, status}) => <div key={insert.id} className="assignment-slot">
              {track.name} · {source.Role} {source.Slot} · {source.Setting}
              <small>{status === 'fixed' ? insert.name : status === 'issues' ? 'Unassigned' : 'Skipped'}{insert.logicRecall === 'restored' && ' · Preset restored'}{status === 'fixed' && insert.bypass && ' · Bypassed'}</small>
              {source.WavesState && <button onClick={() => void exportPreset(source.WavesState!)}>Export Waves preset</button>}
            </div>)}
          </details>
          <input type="search" aria-label="Search installed plug-ins" placeholder="Search replacements by name or vendor" value={query} onChange={e => setQuery(e.target.value)}/>
          <div className="logic-results" aria-label="Replacement plug-ins" key={query}>
            {!matches.length && <p>No matching replacements.</p>}
            {matches.map(o => <button key={o.id} onClick={() => assign(o.id)}>{o.name}<small>{o.vendor}</small></button>)}
          </div>
          <button onClick={() => assign('skip')}>Skip matching slots</button>
        </section>}
      </div>
      {busy && <progress aria-label="Checking plug-in slots" value={meter.done} max={meter.total}/>}
      <p role="status">{busy || notice || 'MONOLITH replacements may use default settings. Check the sound after import.'}</p>
      <footer>
        <button disabled={!!busy || !history.length} onClick={() => {
          setDraft(history[history.length - 1]);
          setHistory(history.slice(0,-1));
          choose('');
          setNotice('Last assignment undone.');
        }}>Undo</button>
        <span>{counts.issues > 0 && `${counts.issues} unresolved · bypassed`}</span>
        <button disabled={pending?.signal.aborted} onClick={cancel}>{pending ? 'Cancel apply' : 'Cancel'}</button>
        <button disabled={!!busy} onClick={() => void commit()}>{importing ? 'Import project' : 'Apply assignments'}</button>
      </footer>
    </fieldset>
  </dialog>;
}
export function reviewLogicInserts(tracks: Track[], library: DiscoveredExternalPlugin[], importing: boolean, warnings: string[] = [], applyReview?: ApplyReview) {
  return new Promise<Track[] | null>(resolve => {
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    const finish = (value: Track[] | null) => { root.unmount(); host.remove(); resolve(value); };
    root.render(<Review {...{tracks,library,importing,warnings,finish,applyReview}}/>);
  });
}
