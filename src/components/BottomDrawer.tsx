import React, { useRef } from 'react';
import { AudioWaveform, ChevronDown, NotebookPen, Maximize2, Minimize2, Gauge, Piano, Sliders } from 'lucide-react';
import { useDawStore } from '../store/useDawStore';
import type { EditorTab } from '../types/daw';
import { DeskMixer } from './DeskMixer';
import { KeyMatrixEditor } from './KeyMatrixEditor';
import { MasterRackView } from './MasterRackView';
import { WaveformEditor } from './WaveformEditor';

const TABS: Array<{ id: EditorTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'desk', label: 'Mixer', icon: Sliders },
  { id: 'waveform', label: 'Waveform', icon: AudioWaveform },
  { id: 'keymatrix', label: 'Piano roll', icon: Piano },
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

export const BottomDrawer: React.FC = () => {
  const expanded = useDawStore(s=>s.editorExpanded);
  const setExpanded = useDawStore(s=>s.setEditorExpanded);
  const activeTab = useDawStore((s) => s.activeEditorTab);
  const drawerOpen = useDawStore((s) => s.drawerOpen);
  const drawerHeightPx = useDawStore((s) => s.drawerHeightPx);
  const setActiveTab = useDawStore((s) => s.setActiveEditorTab);
  const setDrawerOpen = useDawStore((s) => s.setDrawerOpen);
  const setDrawerHeight = useDawStore((s) => s.setDrawerHeight);

  const drawerRef = useRef<HTMLElement>(null);
  const resizeRef = useRef<{ startY: number; startH: number } | null>(null);

  return (
    <section
      ref={drawerRef}
      data-expanded={drawerOpen && expanded}
      aria-label="Multi-Editor Drawer"
      style={{ height: drawerOpen ? drawerHeightPx : 38 }}
      className="studio-drawer w-full border-t border-white/[0.08] flex flex-col shrink-0 z-20"
    >
      {/* Precision Drag-to-Resize Handle */}
      {drawerOpen && !expanded && (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize bottom editor drawer"
          onPointerDown={(e) => {
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
            resizeRef.current = { startY: e.clientY, startH: drawerRef.current?.clientHeight ?? drawerHeightPx };
          }}
          onPointerMove={(e) => {
            if (!resizeRef.current) return;
            const dy = resizeRef.current.startY - e.clientY;
            setDrawerHeight(resizeRef.current.startH + dy);
          }}
          onPointerUp={() => {
            resizeRef.current = null;
          }}
          onPointerCancel={() => { resizeRef.current = null; }}
          className="group touch-none h-[5px] w-full flex items-center justify-center bg-transparent hover:bg-[#E59A3C]/15 cursor-ns-resize transition-colors shrink-0"
        >
          <span className="w-9 h-[2px] rounded-full bg-white/[0.1] group-hover:bg-[#E59A3C]/70 transition-colors" />
        </div>
      )}

      {/* Sleek Underline Tab Bar */}
      <div className="studio-editor-tabs studio-panel-bar h-[36px] border-b border-white/[0.06] px-3 flex items-center justify-between shrink-0">
        <div role="tablist" aria-label="Editor views" className="flex items-stretch gap-1 h-full min-w-0 overflow-x-auto">
          {TABS.map((tab) => {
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
          {drawerOpen && <button className="editor-expand" aria-label={expanded ? 'Restore split view' : 'Expand editor'} title={expanded ? 'Restore split view' : 'Expand editor'} onClick={() => setExpanded(!expanded)}>{expanded ? <Minimize2 size={14}/> : <Maximize2 size={14}/>}</button>}
        <button
          type="button"
          aria-label={drawerOpen ? 'Collapse Editor Drawer' : 'Expand Editor Drawer'}
          onClick={() => setDrawerOpen(!drawerOpen)}
          className="h-6 px-2 flex items-center gap-1 text-[10px] font-medium text-studio-muted hover:text-studio-ink hover:bg-white/[0.05] rounded-[4px] transition-colors"
        >
          <span>{drawerOpen ? 'Hide' : 'Show'}</span>
          <ChevronDown
            className={`w-3.5 h-3.5 transition-transform duration-150 ${drawerOpen ? '' : 'rotate-180'}`}
          />
        </button>
        </div>
      </div>

      {/* Active Editor Body */}
      {drawerOpen && (
        <div role="tabpanel" className="flex-1 min-h-0 overflow-hidden">
          {activeTab === 'lyrics' && <LyricsPage />}
          {activeTab === 'desk' && <DeskMixer />}
          {activeTab === 'waveform' && <WaveformEditor />}
          {activeTab === 'keymatrix' && <KeyMatrixEditor />}
          {activeTab === 'master' && <MasterRackView />}
        </div>
      )}
    </section>
  );
};
