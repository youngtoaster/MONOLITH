import React, { useRef } from 'react';
import { AudioWaveform, ChevronDown, Gauge, Piano, Sliders } from 'lucide-react';
import { useDawStore } from '../store/useDawStore';
import type { EditorTab } from '../types/daw';
import { DeskMixer } from './DeskMixer';
import { KeyMatrixEditor } from './KeyMatrixEditor';
import { MasterRackView } from './MasterRackView';
import { WaveformEditor } from './WaveformEditor';

const TABS: Array<{ id: EditorTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'desk', label: 'The Desk', icon: Sliders },
  { id: 'waveform', label: 'Waveform', icon: AudioWaveform },
  { id: 'keymatrix', label: 'KeyMatrix', icon: Piano },
  { id: 'master', label: 'Master Rack', icon: Gauge },
];

export const BottomDrawer: React.FC = () => {
  const activeTab = useDawStore((s) => s.activeEditorTab);
  const drawerOpen = useDawStore((s) => s.drawerOpen);
  const drawerHeightPx = useDawStore((s) => s.drawerHeightPx);
  const setActiveTab = useDawStore((s) => s.setActiveEditorTab);
  const setDrawerOpen = useDawStore((s) => s.setDrawerOpen);
  const setDrawerHeight = useDawStore((s) => s.setDrawerHeight);

  const resizeRef = useRef<{ startY: number; startH: number } | null>(null);

  return (
    <section
      aria-label="Multi-Editor Drawer"
      style={{ height: drawerOpen ? drawerHeightPx : 34 }}
      className="studio-drawer w-full border-t border-white/[0.08] flex flex-col shrink-0 z-20"
    >
      {/* Precision Drag-to-Resize Handle */}
      {drawerOpen && (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize bottom editor drawer"
          onPointerDown={(e) => {
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
            resizeRef.current = { startY: e.clientY, startH: drawerHeightPx };
          }}
          onPointerMove={(e) => {
            if (!resizeRef.current) return;
            const dy = resizeRef.current.startY - e.clientY;
            setDrawerHeight(resizeRef.current.startH + dy);
          }}
          onPointerUp={() => {
            resizeRef.current = null;
          }}
          className="group h-[5px] w-full flex items-center justify-center bg-transparent hover:bg-[#E59A3C]/15 cursor-ns-resize transition-colors shrink-0"
        >
          <span className="w-9 h-[2px] rounded-full bg-white/[0.1] group-hover:bg-[#E59A3C]/70 transition-colors" />
        </div>
      )}

      {/* Sleek Underline Tab Bar */}
      <div className="studio-panel-bar h-[36px] border-b border-white/[0.06] px-3 flex items-center justify-between shrink-0">
        <div role="tablist" aria-label="Editor views" className="flex items-stretch gap-1 h-full">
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
                    ? 'text-[#F1F2F4]'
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

        <button
          type="button"
          aria-label={drawerOpen ? 'Collapse Editor Drawer' : 'Expand Editor Drawer'}
          onClick={() => setDrawerOpen(!drawerOpen)}
          className="h-6 px-2 flex items-center gap-1 text-[10px] font-medium text-[#7A7F8C] hover:text-[#ECEEF2] hover:bg-white/[0.05] rounded-[4px] transition-colors"
        >
          <span>{drawerOpen ? 'Hide' : 'Show'}</span>
          <ChevronDown
            className={`w-3.5 h-3.5 transition-transform duration-150 ${drawerOpen ? '' : 'rotate-180'}`}
          />
        </button>
      </div>

      {/* Active Editor Body */}
      {drawerOpen && (
        <div role="tabpanel" className="flex-1 min-h-0 overflow-hidden">
          {activeTab === 'desk' && <DeskMixer />}
          {activeTab === 'waveform' && <WaveformEditor />}
          {activeTab === 'keymatrix' && <KeyMatrixEditor />}
          {activeTab === 'master' && <MasterRackView />}
        </div>
      )}
    </section>
  );
};
