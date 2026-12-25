import React, { useEffect, useRef, useState } from 'react';
import { AudioLines, Cable, Command, Download, FolderOpen, Library, Map, Bookmark, Layers, Piano, Plus, Save, Search, Settings2, SlidersHorizontal, X } from 'lucide-react';
import { isAndroidTauriRuntime } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';
import { SessionNavigator } from './SessionNavigator';
import { SessionWorkspace } from './SessionWorkspace';

const state = useDawStore.getState;
const actions = [
  { label: 'Projects', group: 'Session', icon: FolderOpen, run: () => state().setWorkspaceModalOpen(true, 'hub') },
  { label: 'Import audio', group: 'Session', icon: AudioLines, run: () => state().importLocalAudioToTrack(undefined) },
  { label: 'Import BandLab stems', group: 'Session', icon: AudioLines, run: () => state().setBandLabModalOpen(true) },
  ...(!isAndroidTauriRuntime() ? [{ label: 'Plug-ins', group: 'Studio', icon: Library, run: () => state().setPluginManagerModalOpen(true) }] : []),
  { label: 'Save song', group: 'Session', icon: Download, run: () => state().setExportModalOpen(true) },
  { label: 'Export mix', group: 'Session', icon: Download, run: () => state().setExportModalOpen(true) },
  { label: 'Settings', group: 'Studio', icon: Settings2, run: () => state().setAudioSettingsModalOpen(true) },
  { label: 'Save project', group: 'Session', icon: Save, run: () => state().requestSaveProject() },
  { label: 'Add audio track', group: 'Tracks', icon: Plus, run: () => state().addTrack('audio') },
  { label: 'Prepare vocal recording', group: 'Tracks', icon: AudioLines, run: () => state().prepareRecordingTrack() },
  { label: 'Add effects bus', group: 'Tracks', icon: Cable, run: () => state().addTrack('aux') },
  { label: 'Add MIDI track', group: 'Tracks', icon: Piano, run: () => state().addTrack('midi') },
  { label: 'Open mixer', group: 'Editors', icon: SlidersHorizontal, run: () => state().setActiveEditorTab('desk') },
  { label: 'Open piano roll', group: 'Editors', icon: Piano, run: () => state().setActiveEditorTab('keymatrix') },
  { label: 'Open drum grid', group: 'Editors', icon: Piano, run: () => state().setActiveEditorTab('drums') },
  { label: 'Open loops', group: 'Editors', icon: AudioLines, run: () => state().setActiveEditorTab('loops') },
  { label: 'Open lyrics', group: 'Editors', icon: Library, run: () => state().setActiveEditorTab('lyrics') },
  { label: 'Edit waveform', group: 'Editors', icon: AudioLines, run: () => state().setActiveEditorTab('waveform') },
  { label: 'Open master rack', group: 'Editors', icon: Cable, run: () => state().setActiveEditorTab('master') },
];

export function StudioCommands() {
  const [tool, setTool] = useState<'map' | 'sections' | 'mixes' | null>(null);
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
  const results = [
    ...actions,
    { label: 'Session map', group: 'Session', icon: Map, run: () => setTool('map') },
    { label: 'Sections', group: 'Session', icon: Bookmark, run: () => setTool('sections') },
    { label: 'Mix versions', group: 'Session', icon: Layers, run: () => setTool('mixes') },
    ...(['arrange', 'record', 'mix', 'master'] as const).map(layout => ({
      label: layout[0].toUpperCase() + layout.slice(1) + ' workspace',
      group: 'Layouts', icon: SlidersHorizontal, run: () => state().focusWorkspace(layout),
    })),
  ].filter(a => (a.label + ' ' + a.group).toLowerCase().includes(query.trim().toLowerCase()));
  const execute = (run: () => unknown) => {
    dialog.current?.close();
    Promise.resolve().then(run).catch(err => state().showToast(String(err)));
  };
  return <>
    <button className="hw-keycap p-1.5 rounded" aria-label="Commands" onClick={open} title="Find a command (Ctrl+K)"><Command size={14}/></button>
    {tool === 'map' && <SessionNavigator onClose={() => setTool(null)} />}
    {(tool === 'sections' || tool === 'mixes') && <SessionWorkspace page={tool} onClose={() => setTool(null)} />}
    <dialog ref={dialog} className="studio-menu-surface command-search" aria-label="Find a studio command" onClick={e => { if (e.target === dialog.current) dialog.current.close(); }}>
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
      <div className="command-results">{results.map((action, i) => <button key={action.label} className="studio-menu-row studio-menu-row--icon" data-highlight={i === highlight} onClick={() => execute(action.run)}>
        <action.icon size={16}/><span>{action.label}</span><small>{action.group}</small></button>)}
        {!results.length && <p>No matching commands</p>}</div>
    </dialog>
  </>;
}
