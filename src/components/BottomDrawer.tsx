import React, { useRef } from 'react';
import { AudioWaveform, ChevronDown, NotebookPen, Maximize2, Minimize2, ExternalLink, PanelBottom, Gauge, Piano, Sliders, Grid3x3, AudioLines, Wand2 } from 'lucide-react';
import { AiMixPanel } from './AiMixPanel';
import { DrumGrid } from './DrumGrid';
import { LoopBrowser } from './LoopBrowser';
import './song-starters.css';
import { useDawStore } from '../store/useDawStore';
import type { EditorTab } from '../types/daw';
import { DockSplitter, useDockHeight } from './DockSplitter';
import { DeskMixer } from './DeskMixer';
import { KeyMatrixEditor } from './KeyMatrixEditor';
import { MasterRackView } from './MasterRackView';
import { WaveformEditor } from './WaveformEditor';

const TABS: Array<{ id: EditorTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'desk', label: 'Mixer', icon: Sliders },
  { id: 'waveform', label: 'Waveform', icon: AudioWaveform },
  { id: 'keymatrix', label: 'Piano roll', icon: Piano },
  { id: 'drums', label: 'Drums', icon: Grid3x3 },
  { id: 'loops', label: 'Loops', icon: AudioLines },
  { id: 'lyrics', label: 'Lyrics', icon: NotebookPen },
  { id: 'master', label: 'Master Rack', icon: Gauge },
];

function LyricsPage() {
  const lyrics = useDawStore(s => s.notebook.lyrics ?? '');
  const setLyrics = useDawStore(s => s.setLyrics);
  return <div className="lyrics-sheet"><textarea aria-label="Project lyrics" placeholder="Write your lyrics…" value={lyrics}
    onChange={event => setLyrics(event.target.value)}
    className="w-full h-full resize-none text-studio-ink px-6 py-4 text-sm leading-7" />
    <footer>{lyrics.trim() ? lyrics.trim().split(/\s+/).length : 0} words</footer></div>;
}

export const BottomDrawer: React.FC<{ detached: boolean; openingWindow: boolean; onWindowToggle: () => void }> = ({ detached, openingWindow, onWindowToggle }) => {
  const expanded = useDawStore(s=>s.editorExpanded);
  const setExpanded = useDawStore(s=>s.setEditorExpanded);
  const activeTab = useDawStore((s) => s.activeEditorTab);
  const dockedOpen = useDawStore((s) => s.drawerOpen);
  const drawerOpen = detached || dockedOpen;
  const drawerHeightPx = useDawStore((s) => s.drawerHeightPx);
  const setActiveTab = useDawStore((s) => s.setActiveEditorTab);
  const setDrawerOpen = useDawStore((s) => s.setDrawerOpen);
  const setDrawerHeight = useDawStore((s) => s.setDrawerHeight);
  const aiMixEnabled = useDawStore((s) => s.aiMixConfig.enabled);
  const visibleTabs = aiMixEnabled
    ? [...TABS, { id: 'ai-mix' as EditorTab, label: 'AI Mix', icon: Wand2 }]
    : TABS;

  const drawerRef = useRef<HTMLElement>(null);
  const dock = useDockHeight(drawerRef, drawerHeightPx, !detached);

  return (
    <section
      ref={drawerRef}
      data-expanded={!detached && drawerOpen && expanded}
      aria-label="Multi-Editor Drawer"
      style={{ height: detached ? '100%' : drawerOpen ? dock.height : 'var(--studio-collapsed-drawer-height, 38px)' }}
      className="studio-drawer w-full border-t border-white/[0.08] flex flex-col shrink-0 z-20"
    >
      {drawerOpen && !expanded && !detached && <DockSplitter {...dock} setHeight={setDrawerHeight} />}

      {/* Sleek Underline Tab Bar */}
      <div className="studio-editor-tabs studio-panel-bar h-[36px] border-b border-white/[0.06] px-3 flex items-center justify-between shrink-0">
        <div role="tablist" aria-label="Editor views" className="flex items-stretch gap-1 h-full min-w-0 overflow-x-auto">
          {visibleTabs.map((tab) => {
            const Icon = tab.icon;
            const active = drawerOpen && activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveTab(tab.id)}
                className={`relative px-3 flex items-center gap-1.5 text-[11px] font-medium transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'text-studio-ink'
                    : 'text-[#7E8391] hover:text-[#D5D8E0]'
                }`}
              >
                <Icon className={`w-3.5 h-3.5 transition-colors ${active ? 'text-[#E59A3C]' : ''}`} />
                <span>{tab.label}</span>
                {active && (
                  <span
                    aria-hidden="true"
                    className="absolute left-2 right-2 bottom-0 h-[2px] rounded-t-full bg-[#E59A3C]"
                  />
                )}
              </button>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button type="button" className="editor-expand" disabled={openingWindow} onClick={onWindowToggle}
            aria-label={detached ? "Dock editors" : "Pop out editors"} title={detached ? "Dock editors" : "Pop out editors"}>
            {detached ? <PanelBottom size={14}/> : <ExternalLink size={14}/>}
          </button>
          {drawerOpen && !detached && <button className="editor-expand" aria-label={expanded ? 'Restore split view' : 'Expand editor'} title={expanded ? 'Restore split view' : 'Expand editor'} onClick={() => setExpanded(!expanded)}>{expanded ? <Minimize2 size={14}/> : <Maximize2 size={14}/>}</button>}
        {!detached && <button
          type="button"
          aria-label={drawerOpen ? 'Collapse Editor Drawer' : 'Expand Editor Drawer'}
          onClick={() => setDrawerOpen(!drawerOpen)}
          className="h-6 px-2 flex items-center gap-1 text-[10px] font-medium text-studio-muted hover:text-studio-ink hover:bg-white/[0.05] rounded-[4px] transition-colors"
        >
          <span>{drawerOpen ? 'Hide' : 'Show'}</span>
          <ChevronDown
            className={`w-3.5 h-3.5 transition-transform duration-150 ${drawerOpen ? '' : 'rotate-180'}`}
          />
        </button>}
        </div>
      </div>

      {/* Active Editor Body */}
      {drawerOpen && (
        <div role="tabpanel" className="flex-1 min-h-0 overflow-hidden">
          {activeTab === 'lyrics' && <LyricsPage />}
          {activeTab === 'desk' && <DeskMixer />}
          {activeTab === 'waveform' && <WaveformEditor />}
          {activeTab === 'keymatrix' && <KeyMatrixEditor />}
          {activeTab === 'drums' && <DrumGrid />}
          {activeTab === 'loops' && <LoopBrowser />}
          {activeTab === 'master' && <MasterRackView />}
          {activeTab === 'ai-mix' && aiMixEnabled && <AiMixPanel />}
        </div>
      )}
    </section>
  );
};
