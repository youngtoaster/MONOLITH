import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  Circle,
  CopyPlus,
  Download,
  FileAudio,
  FilePlus2,
  FolderArchive,
  FolderOpen,
  PanelBottom,
  PanelLeft,
  Play,
  Plug,
  RefreshCw,
  Repeat,
  Save,
  Settings,
  SkipBack,
  Square,
  Youtube,
  Zap,
} from 'lucide-react';
import brandEmblem from '../assets/brand/monolith-emblem.png';
import brandWordmark from '../assets/brand/monolith-wordmark.png';
import { engineBridge } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';
import { NOTE_NAMES, beatsToBarBeatTick, secondsToTimecode } from '../utils/dawMath';

export const TopControlBar: React.FC = () => {
  const projectTitle = useDawStore((s) => s.projectTitle);
  const bpm = useDawStore((s) => s.bpm);
  const timeSigNum = useDawStore((s) => s.timeSigNum);
  const timeSigDen = useDawStore((s) => s.timeSigDen);
  const keyRoot = useDawStore((s) => s.keyRoot);
  const keyScale = useDawStore((s) => s.keyScale);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const isRecording = useDawStore((s) => s.isRecording);
  const loopEnabled = useDawStore((s) => s.loopEnabled);
  const metronomeEnabled = useDawStore((s) => s.metronomeEnabled);
  const countInEnabled = useDawStore((s) => s.countInEnabled);
  const lowLatencyMode = useDawStore((s) => s.lowLatencyMode);
  const monoCheck = useDawStore((s) => s.monoCheck);
  const refActiveB = useDawStore((s) => s.referenceTrack.activeB);
  const inspectorOpen = useDawStore((s) => s.inspectorOpen);
  const drawerOpen = useDawStore((s) => s.drawerOpen);

  const togglePlay = useDawStore((s) => s.togglePlay);
  const stop = useDawStore((s) => s.stop);
  const rewind = useDawStore((s) => s.rewind);
  const toggleRecord = useDawStore((s) => s.toggleRecord);
  const toggleLoop = useDawStore((s) => s.toggleLoop);
  const toggleMetronome = useDawStore((s) => s.toggleMetronome);
  const toggleCountIn = useDawStore((s) => s.toggleCountIn);
  const toggleLowLatency = useDawStore((s) => s.toggleLowLatency);
  const toggleMonoCheck = useDawStore((s) => s.toggleMonoCheck);
  const toggleReferenceAB = useDawStore((s) => s.toggleReferenceAB);
  const setBpm = useDawStore((s) => s.setBpm);
  const tapTempo = useDawStore((s) => s.tapTempo);
  const setTimeSignature = useDawStore((s) => s.setTimeSignature);
  const setProjectKey = useDawStore((s) => s.setProjectKey);
  const setInspectorOpen = useDawStore((s) => s.setInspectorOpen);
  const setDrawerOpen = useDawStore((s) => s.setDrawerOpen);
  const setYoutubeModalOpen = useDawStore((s) => s.setYoutubeModalOpen);
  const setExportModalOpen = useDawStore((s) => s.setExportModalOpen);
  const setAudioSettingsModalOpen = useDawStore((s) => s.setAudioSettingsModalOpen);
  const setPluginManagerModalOpen = useDawStore((s) => s.setPluginManagerModalOpen);
  const setBundleModalOpen = useDawStore((s) => s.setBundleModalOpen);
  const setWorkspaceModalOpen = useDawStore((s) => s.setWorkspaceModalOpen);
  const requestSaveProject = useDawStore((s) => s.requestSaveProject);
  const openSaveModal = useDawStore((s) => s.openSaveModal);
  const importLocalAudioToTrack = useDawStore((s) => s.importLocalAudioToTrack);
  const hasUnsavedChanges = useDawStore((s) => s.hasUnsavedChanges);

  const [fileMenuOpen, setFileMenuOpen] = useState(false);
  const [editingBpm, setEditingBpm] = useState(false);
  const [bpmDraft, setBpmDraft] = useState(String(bpm));
  const menuRef = useRef<HTMLDivElement | null>(null);

  // Direct DOM refs updated from the 60Hz binary DataView channel (zero React re-renders)
  const bbtRef = useRef<HTMLSpanElement | null>(null);
  const tcRef = useRef<HTMLSpanElement | null>(null);
  const cpuRef = useRef<HTMLSpanElement | null>(null);
  const cpuBarRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setBpmDraft(bpm.toFixed(1));
  }, [bpm]);

  useEffect(() => {
    const unsub = engineBridge.subscribe((frame) => {
      if (bbtRef.current) {
        bbtRef.current.textContent = beatsToBarBeatTick(frame.playheadBeats, timeSigNum);
      }
      if (tcRef.current) {
        tcRef.current.textContent = secondsToTimecode(frame.playheadSeconds);
      }
      if (cpuRef.current) {
        cpuRef.current.textContent = `${frame.dspCpuPercent.toFixed(1)}%`;
      }
      if (cpuBarRef.current) {
        cpuBarRef.current.style.transform = `scaleX(${Math.min(1, frame.dspCpuPercent / 100)})`;
      }
    });
    return unsub;
  }, [timeSigNum]);

  useEffect(() => {
    if (!fileMenuOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setFileMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFileMenuOpen(false);
    };
    window.addEventListener('mousedown', onDocClick);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDocClick);
      window.removeEventListener('keydown', onKey);
    };
  }, [fileMenuOpen]);

  const commitBpm = () => {
    const n = parseFloat(bpmDraft);
    if (!Number.isNaN(n)) setBpm(n);
    setEditingBpm(false);
  };

  return (
    <header className="h-[52px] w-full bg-[#131417] border-b border-white/[0.07] px-3.5 flex items-center justify-between gap-2.5 shrink-0 z-30 shadow-[inset_0_1px_0_rgba(255,255,255,0.03)]">
      {/* Left Zone: Precision Brand, File Menu, Panel Toggles, Sculpted Transport */}
      <div className="flex items-center gap-2 min-w-0 shrink-0">
        <div className="flex items-center gap-2 pr-3 border-r border-white/[0.07]">
          <img
            src={brandEmblem}
            alt=""
            className="w-7 h-7 rounded-[6px] object-contain shrink-0"
          />
          <img
            src={brandWordmark}
            alt="MONOLITH"
            className="h-[14px] w-auto object-contain shrink-0 select-none"
          />
        </div>

        {/* File Dropdown Menu */}
        <div className="relative" ref={menuRef}>
          <button
            type="button"
            aria-haspopup="menu"
            aria-expanded={fileMenuOpen}
            onClick={() => setFileMenuOpen((v) => !v)}
            className="h-7 px-2.5 flex items-center gap-1 text-[11.5px] font-medium text-[#B4B8C4] hover:text-[#F1F2F4] hover:bg-white/[0.05] rounded-[5px] transition-colors whitespace-nowrap shrink-0"
          >
            <span>File</span>
            <ChevronDown className="w-3 h-3 text-[#6C707C]" />
          </button>
          {fileMenuOpen && (
            <div
              role="menu"
              aria-label="File menu"
              className="absolute left-0 top-full mt-1.5 w-72 bg-[#181A1F]/95 backdrop-blur-md border border-white/[0.1] rounded-[6px] py-1.5 shadow-[0_18px_48px_rgba(0,0,0,0.72)] z-50"
            >
              <div className="px-3 py-1.5 border-b border-white/[0.07] text-[10px] font-mono text-[#7E8391] truncate">
                {projectTitle}.mono
              </div>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setFileMenuOpen(false);
                  setWorkspaceModalOpen(true, 'hub');
                }}
                className="w-full px-3 py-1.5 text-left text-[11.5px] text-[#E8EAEF] hover:bg-white/[0.06] flex items-center justify-between transition-colors"
              >
                <span className="flex items-center gap-2.5">
                  <FolderOpen className="w-3.5 h-3.5 text-[#E59A3C]" />
                  Projects &amp; Templates Hub...
                </span>
                <span className="text-[10px] font-mono text-[#7E8391]">Ctrl+O</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setFileMenuOpen(false);
                  void requestSaveProject();
                }}
                className="w-full px-3 py-1.5 text-left text-[11.5px] text-[#E8EAEF] hover:bg-white/[0.06] flex items-center justify-between transition-colors"
              >
                <span className="flex items-center gap-2.5">
                  <Save className="w-3.5 h-3.5 text-[#45C486]" />
                  Save
                </span>
                <span className="text-[10px] font-mono text-[#7E8391]">Ctrl+S</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setFileMenuOpen(false);
                  openSaveModal('save-as');
                }}
                className="w-full px-3 py-1.5 text-left text-[11.5px] text-[#E8EAEF] hover:bg-white/[0.06] flex items-center justify-between transition-colors"
              >
                <span className="flex items-center gap-2.5">
                  <FilePlus2 className="w-3.5 h-3.5 text-[#38B2C4]" />
                  Save As...
                </span>
                <span className="text-[10px] font-mono text-[#7E8391]">Ctrl+Shift+S</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setFileMenuOpen(false);
                  openSaveModal('save-copy');
                }}
                className="w-full px-3 py-1.5 text-left text-[11.5px] text-[#E8EAEF] hover:bg-white/[0.06] flex items-center justify-between transition-colors"
              >
                <span className="flex items-center gap-2.5">
                  <CopyPlus className="w-3.5 h-3.5 text-[#E59A3C]" />
                  Save As Copy...
                </span>
                <span className="text-[10px] font-mono text-[#7E8391]">Ctrl+Alt+S</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setFileMenuOpen(false);
                  setBundleModalOpen(true);
                }}
                className="w-full px-3 py-1.5 text-left text-[11.5px] text-[#E8EAEF] hover:bg-white/[0.06] flex items-center gap-2.5 transition-colors"
              >
                <FolderArchive className="w-3.5 h-3.5 text-[#8E93A0]" />
                Import / Export .mono Manifest...
              </button>
              <div className="my-1 border-t border-white/[0.07]" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setFileMenuOpen(false);
                  void importLocalAudioToTrack();
                }}
                className="w-full px-3 py-1.5 text-left text-[11.5px] text-[#E8EAEF] hover:bg-white/[0.06] flex items-center justify-between transition-colors"
              >
                <span className="flex items-center gap-2.5">
                  <FileAudio className="w-3.5 h-3.5 text-[#38B2C4]" />
                  Import Local Audio File...
                </span>
                <span className="text-[10px] font-mono text-[#7E8391]">Ctrl+I</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setFileMenuOpen(false);
                  setYoutubeModalOpen(true);
                }}
                className="w-full px-3 py-1.5 text-left text-[11.5px] text-[#E8EAEF] hover:bg-white/[0.06] flex items-center gap-2.5 transition-colors"
              >
                <Youtube className="w-3.5 h-3.5 text-[#E59A3C]" />
                Import Beat from YouTube (Online)...
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setFileMenuOpen(false);
                  setExportModalOpen(true);
                }}
                className="w-full px-3 py-1.5 text-left text-[11.5px] text-[#E8EAEF] hover:bg-white/[0.06] flex items-center gap-2.5 transition-colors"
              >
                <Download className="w-3.5 h-3.5 text-[#38B2C4]" />
                Export / Bounce Mix &amp; Stems...
              </button>
              <div className="my-1 border-t border-white/[0.07]" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setFileMenuOpen(false);
                  setPluginManagerModalOpen(true);
                }}
                className="w-full px-3 py-1.5 text-left text-[11.5px] text-[#E8EAEF] hover:bg-white/[0.06] flex items-center gap-2.5 transition-colors"
              >
                <Plug className="w-3.5 h-3.5 text-[#8E93A0]" />
                VST3 / CLAP Plugin Host...
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setFileMenuOpen(false);
                  setAudioSettingsModalOpen(true);
                }}
                className="w-full px-3 py-1.5 text-left text-[11.5px] text-[#E8EAEF] hover:bg-white/[0.06] flex items-center gap-2.5 transition-colors"
              >
                <Settings className="w-3.5 h-3.5 text-[#8E93A0]" />
                Audio &amp; MIDI Settings (WASAPI)...
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setFileMenuOpen(false);
                  setWorkspaceModalOpen(true, 'setup');
                }}
                className="w-full px-3 py-1.5 text-left text-[11.5px] text-[#E8EAEF] hover:bg-white/[0.06] flex items-center gap-2.5 transition-colors"
              >
                <FolderOpen className="w-3.5 h-3.5 text-[#8E93A0]" />
                Change Projects Folder Location...
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setFileMenuOpen(false);
                  void useDawStore.getState().checkForAppUpdates(true);
                }}
                className="w-full px-3 py-1.5 text-left text-[11.5px] text-[#69CDDC] hover:bg-white/[0.06] flex items-center gap-2.5 transition-colors"
              >
                <RefreshCw className="w-3.5 h-3.5 text-[#38B2C4]" />
                Check for Updates (GitHub)...
              </button>
            </div>
          )}
        </div>

        {/* Workspace panel toggles in recessed hardware well */}
        <div className="hw-well flex items-center rounded-[5px] p-[2px] gap-[2px]">
          <button
            type="button"
            aria-label="Toggle Left Inspector"
            aria-pressed={inspectorOpen}
            title="Toggle Contextual Inspector"
            onClick={() => setInspectorOpen(!inspectorOpen)}
            className={`w-6 h-6 flex items-center justify-center rounded-[3px] transition-colors duration-150 ${
              inspectorOpen
                ? 'bg-[#23262D] text-[#5CC5D6] shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]'
                : 'text-[#6C707C] hover:text-[#D5D8E0]'
            }`}
          >
            <PanelLeft className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            aria-label="Toggle Bottom Editor Drawer"
            aria-pressed={drawerOpen}
            title="Toggle Multi-Editor Drawer"
            onClick={() => setDrawerOpen(!drawerOpen)}
            className={`w-6 h-6 flex items-center justify-center rounded-[3px] transition-colors duration-150 ${
              drawerOpen
                ? 'bg-[#23262D] text-[#5CC5D6] shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]'
                : 'text-[#6C707C] hover:text-[#D5D8E0]'
            }`}
          >
            <PanelBottom className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Unified Recessed Transport Deck */}
        <div className="hw-well flex items-center rounded-[6px] p-[2px] gap-[2px]">
          <button
            type="button"
            aria-label="Rewind to Start"
            title="Rewind (Return)"
            onClick={rewind}
            className="w-7 h-7 flex items-center justify-center rounded-[4px] text-[#B4B8C4] hover:bg-white/[0.06] hover:text-[#F1F2F4] active:scale-[0.95] transition-colors duration-150"
          >
            <SkipBack className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            aria-label="Stop"
            title="Stop"
            onClick={stop}
            className="w-7 h-7 flex items-center justify-center rounded-[4px] text-[#B4B8C4] hover:bg-white/[0.06] hover:text-[#F1F2F4] active:scale-[0.95] transition-colors duration-150"
          >
            <Square className="w-3 h-3 fill-current" />
          </button>
          <button
            type="button"
            aria-label={isPlaying ? 'Pause' : 'Play'}
            aria-pressed={isPlaying}
            title="Play / Pause (Space)"
            onClick={togglePlay}
            className={`w-7 h-7 flex items-center justify-center rounded-[4px] active:scale-[0.95] transition-colors duration-150 ${
              isPlaying
                ? 'bg-[#34B37E]/20 text-[#52D19A] shadow-[inset_0_0_0_1px_rgba(52,179,126,0.4)]'
                : 'text-[#C6CAD4] hover:bg-white/[0.06] hover:text-white'
            }`}
          >
            <Play className="w-3.5 h-3.5 fill-current" />
          </button>
          <button
            type="button"
            aria-label={isRecording ? 'Stop Recording' : 'Record'}
            aria-pressed={isRecording}
            title="Record Armed Track (R)"
            onClick={toggleRecord}
            className={`w-7 h-7 flex items-center justify-center rounded-[4px] active:scale-[0.95] transition-colors duration-150 ${
              isRecording
                ? 'bg-[#D64550]/25 text-[#F06C76] shadow-[inset_0_0_0_1px_rgba(214,69,80,0.5)]'
                : 'text-[#D64550]/75 hover:bg-white/[0.06] hover:text-[#F06C76]'
            }`}
          >
            <Circle className="w-3 h-3 fill-current" />
          </button>
          <div className="w-px h-4 bg-white/[0.07] mx-0.5" />
          <button
            type="button"
            aria-label="Loop Cycle"
            aria-pressed={loopEnabled}
            title="Toggle Loop Cycle (C)"
            onClick={toggleLoop}
            className={`w-7 h-7 flex items-center justify-center rounded-[4px] active:scale-[0.95] transition-colors duration-150 ${
              loopEnabled
                ? 'bg-[#E59A3C]/20 text-[#F2B15B] shadow-[inset_0_0_0_1px_rgba(229,154,60,0.38)]'
                : 'text-[#6C707C] hover:bg-white/[0.06] hover:text-[#D5D8E0]'
            }`}
          >
            <Repeat className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            aria-label="Count-In"
            aria-pressed={countInEnabled}
            title="1-Bar Count-In"
            onClick={toggleCountIn}
            className={`h-7 px-1.5 text-[10px] font-mono tabular-nums rounded-[4px] transition-colors duration-150 whitespace-nowrap shrink-0 ${
              countInEnabled
                ? 'bg-[#38B2C4]/18 text-[#69CDDC] shadow-[inset_0_0_0_1px_rgba(56,178,196,0.35)]'
                : 'text-[#6C707C] hover:text-[#D5D8E0]'
            }`}
          >
            1234
          </button>
          <button
            type="button"
            aria-label="Metronome Click"
            aria-pressed={metronomeEnabled}
            title="Toggle Metronome Click (K)"
            onClick={toggleMetronome}
            className={`h-7 px-2 text-[10px] font-medium rounded-[4px] transition-colors duration-150 whitespace-nowrap shrink-0 ${
              metronomeEnabled
                ? 'bg-[#38B2C4]/18 text-[#69CDDC] shadow-[inset_0_0_0_1px_rgba(56,178,196,0.35)]'
                : 'text-[#6C707C] hover:text-[#D5D8E0]'
            }`}
          >
            Click
          </button>
        </div>
      </div>

      {/* Center Zone: Smoked-Glass Studio Hardware LCD Readout */}
      <div
        data-testid="transport-lcd"
        className="hardware-lcd border border-white/[0.08] rounded-[6px] h-[38px] px-3.5 flex items-center gap-3.5 shrink min-w-0 overflow-hidden"
      >
        {/* Bar.Beat.Tick & Timecode */}
        <div className="flex flex-col justify-center pr-3.5 border-r border-white/[0.06] shrink-0">
          <span
            ref={bbtRef}
            data-testid="lcd-bbt"
            className="font-mono tabular-nums text-[14px] font-semibold tracking-[0.06em] text-[#66CCDC] leading-none"
          >
            001.1.000
          </span>
          <span
            ref={tcRef}
            data-testid="lcd-timecode"
            className="font-mono tabular-nums text-[9.5px] text-[#757A87] leading-tight mt-0.5"
          >
            00:00:00.000
          </span>
        </div>

        {/* BPM + Tap Tempo */}
        <div className="flex items-center gap-2 pr-3.5 border-r border-white/[0.06] shrink-0">
          <div className="flex flex-col items-end">
            {editingBpm ? (
              <input
                aria-label="Project BPM"
                type="number"
                step="0.1"
                min="40"
                max="260"
                autoFocus
                value={bpmDraft}
                onChange={(e) => setBpmDraft(e.target.value)}
                onBlur={commitBpm}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitBpm();
                  if (e.key === 'Escape') setEditingBpm(false);
                }}
                className="w-14 bg-[#16181D] border border-[#E59A3C]/60 text-[#F2B15B] font-mono tabular-nums text-[12px] px-1 py-0 rounded-[3px] text-right"
              />
            ) : (
              <button
                type="button"
                aria-label={`Tempo ${bpm.toFixed(1)} BPM, click to edit`}
                onClick={() => setEditingBpm(true)}
                className="font-mono tabular-nums text-[13px] font-semibold text-[#F0AD54] hover:text-[#F8C47B] leading-none whitespace-nowrap transition-colors"
              >
                {bpm.toFixed(1)}
              </button>
            )}
            <span className="text-[8.5px] font-medium text-[#6C707C] leading-tight mt-0.5">BPM</span>
          </div>
          <button
            type="button"
            aria-label="Tap Tempo"
            onClick={tapTempo}
            className="hw-keycap h-6 px-2 rounded-[4px] border border-white/[0.06] text-[9.5px] font-medium text-[#C8CCD6] hover:text-white active:scale-[0.95] active:text-[#F0AD54] whitespace-nowrap shrink-0 transition-colors"
          >
            Tap
          </button>
        </div>

        {/* Time Signature */}
        <div className="flex flex-col items-center pr-3.5 border-r border-white/[0.06] shrink-0">
          <select
            aria-label="Time Signature"
            value={`${timeSigNum}/${timeSigDen}`}
            onChange={(e) => {
              const [n, d] = e.target.value.split('/').map(Number);
              setTimeSignature(n, d);
            }}
            className="bg-transparent font-mono tabular-nums text-[12px] font-medium text-[#ECEEF2] leading-none cursor-pointer focus:bg-[#16181D]"
          >
            <option value="4/4">4/4</option>
            <option value="3/4">3/4</option>
            <option value="6/8">6/8</option>
            <option value="5/4">5/4</option>
            <option value="7/8">7/8</option>
          </select>
          <span className="text-[8.5px] font-medium text-[#6C707C] leading-tight mt-0.5">Meter</span>
        </div>

        {/* Project Key */}
        <div className="hidden xl:flex flex-col items-center pr-3.5 border-r border-white/[0.06] shrink-0">
          <div className="flex items-center gap-0.5">
            <select
              aria-label="Project Key Root"
              value={keyRoot}
              onChange={(e) => setProjectKey(e.target.value, keyScale)}
              className="bg-transparent font-mono text-[11.5px] font-medium text-[#ECEEF2] leading-none cursor-pointer focus:bg-[#16181D]"
            >
              {NOTE_NAMES.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
            <select
              aria-label="Project Key Scale"
              value={keyScale}
              onChange={(e) =>
                setProjectKey(
                  keyRoot,
                  e.target.value as 'Major' | 'Minor' | 'Dorian' | 'Phrygian' | 'Harmonic Minor',
                )
              }
              className="bg-transparent text-[11px] text-[#8E93A0] leading-none cursor-pointer focus:bg-[#16181D]"
            >
              <option value="Minor">min</option>
              <option value="Major">maj</option>
              <option value="Dorian">dor</option>
              <option value="Phrygian">phr</option>
              <option value="Harmonic Minor">hmin</option>
            </select>
          </div>
          <span className="text-[8.5px] font-medium text-[#6C707C] leading-tight mt-0.5">Key</span>
        </div>

        {/* DSP CPU % */}
        <div className="hidden lg:flex flex-col justify-center w-16 shrink-0">
          <div className="flex items-center justify-between text-[9.5px] leading-none">
            <span className="text-[#6C707C] font-medium">DSP</span>
            <span ref={cpuRef} className="font-mono tabular-nums text-[#C8CCD6]">
              4.2%
            </span>
          </div>
          <div className="w-full h-1.5 bg-[#15171C] rounded-full overflow-hidden mt-1.5">
            <div
              ref={cpuBarRef}
              className="h-full w-full bg-[#38B2C4] origin-left transition-transform duration-75"
              style={{ transform: 'scaleX(0.08)' }}
            />
          </div>
        </div>
      </div>

      {/* Right Zone: Cohesive Monitor Controller + YT Beat + Export */}
      <div className="flex items-center gap-2 shrink-0">
        <div className="hw-well flex items-center rounded-[6px] p-[2px] gap-[2px]">
          <button
            type="button"
            aria-label="Low-Latency Mode"
            aria-pressed={lowLatencyMode}
            title="Low-Latency Monitoring (bypasses linear-phase/lookahead plugins)"
            onClick={toggleLowLatency}
            className={`h-7 px-2 flex items-center gap-1 text-[10.5px] font-medium rounded-[4px] transition-colors duration-150 whitespace-nowrap shrink-0 ${
              lowLatencyMode
                ? 'bg-[#E59A3C]/20 text-[#F2B15B] shadow-[inset_0_0_0_1px_rgba(229,154,60,0.4)]'
                : 'text-[#8E93A0] hover:text-[#ECEEF2] hover:bg-white/[0.05]'
            }`}
          >
            <Zap className="w-3 h-3" />
            <span className="hidden 2xl:inline">Low-Lat</span>
            <span className="2xl:hidden">LL</span>
          </button>

          <button
            type="button"
            aria-label="Master Mono Check"
            aria-pressed={monoCheck}
            title="Collapse Master Bus to Mono (phase translation check)"
            onClick={toggleMonoCheck}
            className={`h-7 px-2 text-[10.5px] font-medium rounded-[4px] transition-colors duration-150 whitespace-nowrap shrink-0 ${
              monoCheck
                ? 'bg-[#38B2C4]/20 text-[#69CDDC] shadow-[inset_0_0_0_1px_rgba(56,178,196,0.4)]'
                : 'text-[#8E93A0] hover:text-[#ECEEF2] hover:bg-white/[0.05]'
            }`}
          >
            Mono
          </button>

          <button
            type="button"
            aria-label="Reference Track A/B Toggle"
            aria-pressed={refActiveB}
            title="Switch between Active Mix (A) and Commercial Reference Track (B)"
            onClick={toggleReferenceAB}
            className={`h-7 px-2 font-mono text-[10.5px] font-medium rounded-[4px] transition-colors duration-150 whitespace-nowrap shrink-0 ${
              refActiveB
                ? 'bg-[#E59A3C]/22 text-[#F2B15B] shadow-[inset_0_0_0_1px_rgba(229,154,60,0.45)]'
                : 'text-[#C6CAD4] hover:text-white hover:bg-white/[0.05]'
            }`}
          >
            {refActiveB ? 'Ref: B' : 'Mix: A'}
          </button>
        </div>

        <button
          type="button"
          title="Projects & Templates Hub (Ctrl+O)"
          onClick={() => setWorkspaceModalOpen(true, 'hub')}
          className="hw-keycap h-7 px-2.5 flex items-center gap-1.5 text-[11px] font-medium rounded-[5px] border border-white/[0.07] text-[#E8EAEF] active:scale-[0.97] transition-colors whitespace-nowrap shrink-0"
        >
          <FolderOpen className="w-3.5 h-3.5 text-[#E59A3C]" />
          <span>Projects</span>
          {hasUnsavedChanges && (
            <span className="w-1.5 h-1.5 rounded-full bg-[#E59A3C]" title="Unsaved changes" />
          )}
        </button>

        <button
          type="button"
          title="Save Project (Ctrl+S)"
          onClick={() => void requestSaveProject()}
          className="hw-keycap h-7 px-2 flex items-center gap-1 text-[11px] font-medium rounded-[5px] border border-white/[0.07] text-[#D8DCE6] hover:text-white active:scale-[0.97] transition-colors whitespace-nowrap shrink-0"
        >
          <Save className="w-3.5 h-3.5 text-[#45C486]" />
          <span className="hidden xl:inline">Save</span>
        </button>

        <button
          type="button"
          title="Import Offline Local Audio File (Ctrl+I)"
          onClick={() => void importLocalAudioToTrack()}
          className="hw-keycap h-7 px-2.5 flex items-center gap-1.5 text-[11px] font-medium rounded-[5px] border border-white/[0.07] text-[#E8EAEF] active:scale-[0.97] transition-colors whitespace-nowrap shrink-0"
        >
          <FileAudio className="w-3.5 h-3.5 text-[#38B2C4]" />
          <span className="hidden lg:inline">Import Audio</span>
        </button>

        <button
          type="button"
          onClick={() => setYoutubeModalOpen(true)}
          className="hw-keycap h-7 px-2.5 flex items-center gap-1.5 text-[11px] font-medium rounded-[5px] border border-white/[0.07] text-[#E8EAEF] active:scale-[0.97] transition-colors whitespace-nowrap shrink-0"
        >
          <Youtube className="w-3.5 h-3.5 text-[#E59A3C]" />
          <span>YT Beat</span>
        </button>

        <button
          type="button"
          onClick={() => setExportModalOpen(true)}
          className="h-7 px-3 flex items-center gap-1.5 text-[11px] font-semibold rounded-[5px] bg-[#E59A3C] hover:bg-[#EEAA52] active:scale-[0.97] text-[#0C0C0E] shadow-[inset_0_1px_0_rgba(255,255,255,0.28),0_1px_3px_rgba(0,0,0,0.45)] transition-colors whitespace-nowrap shrink-0"
        >
          <Download className="w-3.5 h-3.5" />
          <span>Export</span>
        </button>

        <button
          type="button"
          aria-label="Studio Settings"
          title="Studio Settings (Audio, MIDI & Updates)"
          onClick={() => setAudioSettingsModalOpen(true)}
          className="hw-keycap w-7 h-7 flex items-center justify-center rounded-[5px] border border-white/[0.07] text-[#B4B8C4] hover:text-white active:scale-[0.96] transition-colors shrink-0"
        >
          <Settings className="w-3.5 h-3.5" />
        </button>
      </div>
    </header>
  );
};
