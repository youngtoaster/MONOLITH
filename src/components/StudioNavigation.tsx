import React, { useEffect, useRef, useState } from 'react';
import { AudioLines, Cable, Command, Download, FolderOpen, Library, Menu, Piano, Plus, Save, Search, Settings2, SlidersHorizontal, X } from 'lucide-react';
import { useDawStore } from '../store/useDawStore';
import { SessionNavigator } from './SessionNavigator';
import { SessionWorkspace } from './SessionWorkspace';
import emblem from '../assets/brand/monolith-emblem.png';

const state = useDawStore.getState;
const actions = [
  { label: 'Projects', group: 'Session', icon: FolderOpen, run: () => state().setWorkspaceModalOpen(true, 'hub') },
  { label: 'Import audio', group: 'Session', icon: AudioLines, run: () => state().importLocalAudioToTrack(undefined) },
  { label: 'Plug-ins', group: 'Studio', icon: Library, run: () => state().setPluginManagerModalOpen(true) },
  { label: 'Export mix', group: 'Session', icon: Download, run: () => state().setExportModalOpen(true) },
  { label: 'Settings', group: 'Studio', icon: Settings2, run: () => state().setAudioSettingsModalOpen(true) },
  { label: 'Save project', group: 'Session', icon: Save, run: () => state().requestSaveProject() },
  { label: 'Add audio track', group: 'Tracks', icon: Plus, run: () => state().addTrack('audio') },
  { label: 'Prepare vocal recording', group: 'Tracks', icon: AudioLines, run: () => state().prepareRecordingTrack() },
  { label: 'Add effects bus', group: 'Tracks', icon: Cable, run: () => state().addTrack('aux') },
  { label: 'Add MIDI track', group: 'Tracks', icon: Piano, run: () => state().addTrack('midi') },
  { label: 'Open mixer', group: 'Editors', icon: SlidersHorizontal, run: () => state().setActiveEditorTab('desk') },
  { label: 'Open piano roll', group: 'Editors', icon: Piano, run: () => state().setActiveEditorTab('keymatrix') },
  { label: 'Open lyrics', group: 'Editors', icon: Library, run: () => state().setActiveEditorTab('lyrics') },
  { label: 'Edit waveform', group: 'Editors', icon: AudioLines, run: () => state().setActiveEditorTab('waveform') },
  { label: 'Open master rack', group: 'Editors', icon: Cable, run: () => state().setActiveEditorTab('master') },
];

export function StudioNavigation() {
  const [menuOpen, setMenuOpen] = useState(false);
  const expanded = useDawStore(s=>s.editorExpanded && s.drawerOpen);
  const drawer = useDawStore(s=>s.drawerOpen);
  const inspector = useDawStore(s=>s.inspectorOpen);
  const tab = useDawStore(s=>s.activeEditorTab);
  const view = expanded ? (tab === 'desk' ? 'mix' : tab === 'master' ? 'master' : '') : drawer ? '' : inspector ? 'record' : 'arrange';
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState(0);
  const open = () => {
    if (document.querySelector('dialog[open], [aria-modal="true"]') || dialog.current?.open) return;
    setQuery(''); setHighlight(0); dialog.current?.showModal();
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); open(); }
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, []);
  const results = actions.filter(a => (a.label + ' ' + a.group).toLowerCase().includes(query.trim().toLowerCase()));
  const execute = (run: () => unknown) => {
    dialog.current?.close();
    Promise.resolve().then(run).catch(err => state().showToast(String(err)));
  };
  return <>
    <nav className="studio-nav" aria-label="Studio navigation">
      <button type="button" aria-expanded={menuOpen} aria-controls="studio-menu" aria-label={menuOpen ? 'Collapse studio menu' : 'Expand studio menu'} title={menuOpen ? 'Collapse studio menu' : 'Expand studio menu'} onClick={() => setMenuOpen(!menuOpen)}><Menu size={18}/>{menuOpen && <span>Studio menu</span>}</button>
      <div id="studio-menu" className="studio-menu" hidden={!menuOpen}>
        <div className="rail-brand"><img src={emblem} alt=""/><strong>MONOLITH</strong></div>
        <div className="workspace-presets" role="group" aria-label="Workspace layouts">
          {(['arrange','record','mix','master'] as const).map(key=><button key={key} aria-label={key+' workspace'} aria-pressed={view===key}
            onClick={()=>state().focusWorkspace(key)}><span aria-hidden="true">{key === 'arrange' ? <AudioLines size={16}/> : key === 'record' ? <Piano size={16}/> : key === 'mix' ? <SlidersHorizontal size={16}/> : <Cable size={16}/>}</span>{key}</button>)}
        </div>
        {[actions[0], ...actions.filter(a => a.label === 'Prepare vocal recording'), ...actions.slice(1, 5)].map(({label, icon: Icon, run}) => <button key={label} onClick={() => execute(run)} title={label} aria-label={label}><Icon size={18}/><span>{label === 'Prepare vocal recording' ? 'Vocal track' : label}</span></button>)}
        <SessionNavigator />
        <SessionWorkspace />
        <button className="command-trigger" onClick={open} title="Find a command (Ctrl+K)"><Command size={18}/><span>Commands</span></button>
      </div>
    </nav>
    <dialog ref={dialog} className="command-search" aria-label="Find a studio command" onClick={e => { if (e.target === dialog.current) dialog.current.close(); }}>
      <div className="command-input"><Search size={18}/><input autoFocus placeholder="Find a studio command…" aria-label="Search commands" value={query}
        onChange={e => { setQuery(e.target.value); setHighlight(0); }}
        onKeyDown={e => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setHighlight(h => Math.max(0, Math.min(results.length - 1, h + (e.key === 'ArrowDown' ? 1 : -1)))); }
          if (e.key === 'Enter' && results[highlight]) {
            e.preventDefault();
            e.stopPropagation();
            execute(results[highlight].run);
          }
        }}/><button aria-label="Close commands" onClick={() => dialog.current?.close()}><X size={16}/></button></div>
      <div className="command-results">{results.map((action, i) => <button key={action.label} data-highlight={i === highlight} onClick={() => execute(action.run)}>
        <action.icon size={16}/><span>{action.label}</span><small>{action.group}</small></button>)}
        {!results.length && <p>No matching commands</p>}</div>
    </dialog>
  </>;
}
