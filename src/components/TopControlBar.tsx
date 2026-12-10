import {FadeEditor} from './FadeEditor';
import { MULTIPLAYER_ENABLED } from '../utils/features';
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Activity,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Circle,
  Copy,
  CopyPlus,
  Download,
  FileAudio,
  FilePlus2,
  FolderArchive,
  FolderOpen,
  History,
  Magnet,
  Moon,
  Palette,
  PanelBottom,
  PanelLeft,
  Play,
  Plug,
  Plus,
  Redo2,
  RefreshCw,
  Repeat,
  Save,
  Scissors,
  Settings,
  SkipBack,
  SlidersHorizontal,
  Square,
  Sun,
  Trash2,
  Undo2,
  Users,
  VolumeX,
  Youtube,
  Zap,
} from 'lucide-react';
import brandWordmark from '../assets/brand/monolith-wordmark.png';
import { engineBridge, isTauriRuntime } from '../engine/tauriBridge';
import { projectImportFormats } from '../engine/projectImportFormats';
import { useDawStore } from '../store/useDawStore';
import type { SnapResolution } from '../types/daw';
import { NOTE_NAMES, beatsToBarBeatTick, secondsToTimecode } from '../utils/dawMath';
import { getStudioThemeSpec } from '../utils/themes';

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
  const tracks = useDawStore((s) => s.tracks);
  const regions = useDawStore((s) => s.regions);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const selectedRegionId = useDawStore((s) => s.selectedRegionId);
  const selectedRegionIds = useDawStore((s) => s.selectedRegionIds);
  const snap = useDawStore((s) => s.snap);
  const commandHistory = useDawStore((s) => s.commandHistory);
  const canUndo = useDawStore((s) => s.canUndo);
  const canRedo = useDawStore((s) => s.canRedo);
  const undoLabel = useDawStore((s) => s.undoLabel);
  const redoLabel = useDawStore((s) => s.redoLabel);
  const collabStatus = useDawStore((s) => s.collabStatus);
  const collabPeers = useDawStore((s) => s.collabPeers);
  const collabRoomCode = useDawStore((s) => s.collabRoomCode);
  const themeMode = useDawStore((s) => s.themeMode);
  const studioTheme = useDawStore((s) => s.studioTheme);

  const togglePlay = useDawStore((s) => s.togglePlay);
  const stop = useDawStore((s) => s.stop);
  const rewind = useDawStore((s) => s.rewind);
  const toggleRecord = useDawStore((s) => s.toggleRecord);
  const toggleLoop = useDawStore((s) => s.toggleLoop);
  const toggleMetronome = useDawStore((s) => s.toggleMetronome);
  const countInBars = useDawStore(s => s.countInBars);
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
  const splitRegionAtBeat = useDawStore((s) => s.splitRegionAtBeat);
  const duplicateSelectedRegions = useDawStore((s) => s.duplicateSelectedRegions);
  const deleteSelectedRegions = useDawStore((s) => s.deleteSelectedRegions);
  const nudgeSelectedRegions = useDawStore((s) => s.nudgeSelectedRegions);
  const [fadeClipId,setFadeClipId] = useState<string | null>(null);
  const fadeClip = useDawStore(s=>s.regions.find(r=>r.id===fadeClipId));
  const toggleMuteSelectedRegions = useDawStore((s) => s.toggleMuteSelectedRegions);
  const applyStripSilence = useDawStore((s) => s.applyStripSilence);
  const undo = useDawStore((s) => s.undo);
  const redo = useDawStore((s) => s.redo);
  const jumpHistoryTo = useDawStore((s) => s.jumpHistoryTo);
  const clearCommandHistory = useDawStore((s) => s.clearCommandHistory);
  const createRegionOnTrack = useDawStore((s) => s.createRegionOnTrack);
  const setSnap = useDawStore((s) => s.setSnap);
  const toggleThemeMode = useDawStore((s) => s.toggleThemeMode);

  const [fileMenuOpen, setFileMenuOpen] = useState(false);
  const [fileMenuPos, setFileMenuPos] = useState<{ left: number; top: number }>({
    left: 14,
    top: 56,
  });
  const [historyMenuOpen, setHistoryMenuOpen] = useState(false);
  const [historyMenuPos, setHistoryMenuPos] = useState<{ left: number; top: number }>({
    left: 14,
    top: 84,
  });
  const [editingBpm, setEditingBpm] = useState(false);
  const [bpmDraft, setBpmDraft] = useState(String(bpm));
  const menuRef = useRef<HTMLDivElement | null>(null);
  const dropdownRef = useRef<HTMLDivElement | null>(null);
  const historyBtnRef = useRef<HTMLDivElement | null>(null);
  const historyDropdownRef = useRef<HTMLDivElement | null>(null);

  // Direct DOM refs updated from the 60Hz binary DataView channel (zero React re-renders)
  const bbtRef = useRef<HTMLSpanElement | null>(null);
  const tcRef = useRef<HTMLSpanElement | null>(null);
  const cpuRef = useRef<HTMLSpanElement | null>(null);
  const cpuBarRef = useRef<HTMLDivElement | null>(null);
  const countInHudRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    setBpmDraft(bpm.toFixed(1));
  }, [bpm]);

  useEffect(() => {
    const unsub = engineBridge.subscribe((frame) => {
      if (bbtRef.current) {
        bbtRef.current.textContent = beatsToBarBeatTick(frame.playheadBeats, timeSigNum);
      }
      if (tcRef.current) {
        if (frame.isCountingIn) {
          const totalCi = Math.max(1, Math.round(frame.countInTotalBeats || timeSigNum));
          const curCi = Math.min(totalCi, Math.max(1, Math.floor(totalCi - frame.countInBeatsLeft) + 1));
          tcRef.current.textContent = `COUNT-IN BEAT ${curCi}/${totalCi}`;
          tcRef.current.style.color = '#F2B15B';
        } else {
          tcRef.current.textContent = secondsToTimecode(frame.playheadSeconds);
          tcRef.current.style.color = '#757A87';
        }
      }
      if (countInHudRef.current) {
        if (frame.isCountingIn) {
          const totalCi = Math.max(1, Math.round(frame.countInTotalBeats || timeSigNum));
          const curCi = Math.min(totalCi, Math.max(1, Math.floor(totalCi - frame.countInBeatsLeft) + 1));
          countInHudRef.current.textContent = `COUNT ${curCi}/${totalCi}`;
          countInHudRef.current.style.display = 'inline-flex';
          countInHudRef.current.style.borderColor = 'rgba(229, 154, 60, 0.55)';
          countInHudRef.current.style.color = '#F2B15B';
          countInHudRef.current.style.backgroundColor = 'rgba(229, 154, 60, 0.14)';
        } else if (frame.isRecording) {
          const inDb =
            frame.inputPeak > 1e-4 ? `${Math.round(20 * Math.log10(frame.inputPeak))} dB` : 'MIC SILENT';
          countInHudRef.current.textContent = `REC ${frame.recordedSeconds.toFixed(1)}s · ${inDb}`;
          countInHudRef.current.style.display = 'inline-flex';
          countInHudRef.current.style.borderColor = 'rgba(240, 82, 82, 0.55)';
          countInHudRef.current.style.color = '#FCA5A5';
          countInHudRef.current.style.backgroundColor = 'rgba(214, 69, 80, 0.18)';
        } else {
          countInHudRef.current.style.display = 'none';
        }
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
    const syncMenuRect = () => {
      const rect = menuRef.current?.getBoundingClientRect();
      if (rect) {
        setFileMenuPos({
          left: Math.max(8, Math.min(rect.left, window.innerWidth - Math.min(360, window.innerWidth - 16) - 8)),
          top: rect.bottom + 6,
        });
      }
    };
    syncMenuRect();
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        menuRef.current?.contains(target) ||
        dropdownRef.current?.contains(target)
      ) {
        return;
      }
      setFileMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFileMenuOpen(false);
    };
    window.addEventListener('mousedown', onDocClick);
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', syncMenuRect);
    return () => {
      window.removeEventListener('mousedown', onDocClick);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', syncMenuRect);
    };
  }, [fileMenuOpen]);

  useEffect(() => {
    if (!historyMenuOpen) return;
    const syncRect = () => {
      const rect = historyBtnRef.current?.getBoundingClientRect();
      if (rect) {
        setHistoryMenuPos({
          left: Math.max(8, Math.min(rect.left, window.innerWidth - 310)),
          top: rect.bottom + 6,
        });
      }
    };
    syncRect();
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        historyBtnRef.current?.contains(target) ||
        historyDropdownRef.current?.contains(target)
      ) {
        return;
      }
      setHistoryMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setHistoryMenuOpen(false);
    };
    window.addEventListener('mousedown', onDocClick);
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', syncRect);
    return () => {
      window.removeEventListener('mousedown', onDocClick);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', syncRect);
    };
  }, [historyMenuOpen]);

  const commitBpm = () => {
    const n = parseFloat(bpmDraft);
    if (!Number.isNaN(n)) setBpm(n);
    setEditingBpm(false);
  };

  const selectedRegion = regions.find((r) => r.id === selectedRegionId) ?? null;
  const activeSelectionCount =
    selectedRegionIds.length > 0 ? selectedRegionIds.length : selectedRegion ? 1 : 0;
  const selectedTrack = tracks.find((t) => t.id === selectedTrackId) ?? null;
  const canCreateClip =
    selectedTrack !== null && (selectedTrack.kind === 'audio' || selectedTrack.kind === 'midi');
  const activeThemeSpec = getStudioThemeSpec(studioTheme);

  return (
    <header className="studio-transport w-full border-b border-white/[0.08] flex flex-col shrink-0 relative z-40 shadow-[inset_0_1px_0_rgba(255,255,255,0.03)]">
      {/* Row 1: Brand, File/Save Menu, Transport & Hardware LCD */}
      <div className="studio-transport-row h-[52px] px-4 flex items-center justify-between gap-2.5">
      {/* Left Zone: Precision Brand, Portalized File Menu, Panel Toggles, Sculpted Transport */}
      <div className="flex items-center gap-2 min-w-0 shrink-0">
        <div className="flex items-center gap-2 pr-3 border-r border-white/[0.07]">
          <div className="session-nameplate">
            <img src={brandWordmark} alt="MONOLITH" />
            <span title={projectTitle}>{projectTitle}</span>
          </div>
        </div>

        {/* File Dropdown Menu + Quick Save / Save As Strip */}
        <div className="flex items-center gap-1.5 shrink-0">
          <div className="relative" ref={menuRef}>
            <button
              type="button"
              aria-haspopup="menu"
              aria-expanded={fileMenuOpen}
              onClick={() => setFileMenuOpen((v) => !v)}
              className={`h-7 px-2.5 flex items-center gap-1.5 text-[11.5px] font-medium rounded-[5px] transition-colors whitespace-nowrap shrink-0 ${
                fileMenuOpen
                  ? 'bg-white/[0.09] text-studio-ink'
                  : 'text-[#C8CDD6] hover:text-studio-ink hover:bg-white/[0.06]'
              }`}
            >
              <span>File</span>
              {hasUnsavedChanges && (
                <span className="w-1.5 h-1.5 rounded-full bg-[#E59A3C]" title="Unsaved changes" />
              )}
              <ChevronDown className="w-3 h-3 text-studio-muted" />
            </button>
            {fileMenuOpen &&
              typeof document !== 'undefined' &&
              createPortal(
              <div
                ref={dropdownRef}
                role="menu"
                aria-label="File menu"
                style={{
                  position: 'fixed',
                  left: fileMenuPos.left,
                  top: fileMenuPos.top,
                  maxHeight: `calc(100dvh - ${fileMenuPos.top + 8}px)`,
                }}
                className="studio-file-menu w-[360px] max-w-[calc(100vw-16px)] overflow-y-auto rounded-[10px] bg-gradient-to-b from-[#1A1D24] to-[#121419] border border-white/[0.14] py-2 shadow-[0_28px_72px_rgba(0,0,0,0.92),inset_0_1px_0_rgba(255,255,255,0.08)] z-[9990]"
              >
                <div className="mx-3 mb-1.5 px-2.5 py-2 rounded-[6px] hw-well border border-white/[0.06] flex items-center justify-between gap-2 text-[10.5px] font-mono text-[#9098AA]">
                  <span className="truncate font-semibold text-[#E8ECF4]">{projectTitle}.mono</span>
                  {hasUnsavedChanges ? (
                    <span className="px-1.5 py-0.5 rounded bg-[#E59A3C]/20 text-[#F2B15B] text-[9px] uppercase shrink-0">
                      Modified
                    </span>
                  ) : (
                    <span className="text-[9.5px] text-[#45C486] shrink-0">Saved</span>
                  )}
                </div>

                <div className="px-3.5 pt-1 pb-1 text-[9.5px] font-bold uppercase tracking-[0.1em] text-[#6F7788]">
                  Session &amp; Projects
                </div>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setFileMenuOpen(false);
                    setWorkspaceModalOpen(true, 'hub');
                  }}
                  className="w-[calc(100%-12px)] mx-1.5 px-2.5 py-1.5 rounded-[6px] text-left text-[11.5px] text-[#EEF1F6] hover:bg-white/[0.07] flex items-center justify-between transition-colors"
                >
                  <span className="flex items-center gap-2.5">
                    <FolderOpen className="w-3.5 h-3.5 text-[#E59A3C]" />
                    Project library…
                  </span>
                  <span className="px-1.5 py-0.5 rounded bg-white/[0.06] text-[9.5px] font-mono text-studio-muted">
                    Ctrl+O
                  </span>
                </button>
                {tracks.some(t => t.logicProjectData || t.inserts.some(i => i.logicSource)) && (
                  <button type="button" role="menuitem" className="w-full px-4 py-2 text-left text-[11.5px] hover:bg-white/10"
                    onClick={async () => {
                      setFileMenuOpen(false);
                      const st = useDawStore.getState();
                      const { reviewLogicInserts } = await import('./LogicInsertReview');
                      const edited = await reviewLogicInserts(st.tracks, st.externalPlugins, false);
                      for (const t of edited ?? []) {
                        if (t.inserts !== st.tracks.find(before => before.id === t.id)?.inserts) st.updateTrack(t.id, {inserts:t.inserts});
                      }
                    }}>Review Imported plug-in assignments…</button>
                )}
                {Object.entries(projectImportFormats).map(([format, { name, icon, fileType }]) => (
                  <button
                    key={format}
                    type="button"
                    role="menuitem"
                    disabled={!isTauriRuntime()}
                    className="w-[calc(100%-12px)] mx-1.5 flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-[11.5px] text-[#EEF1F6] hover:bg-white/[0.07] disabled:opacity-50"
                    onClick={async () => {
                      setFileMenuOpen(false);
                      try {
                        const { chooseLogicProject } = await import('../engine/chooseLogicProject');
                        const kind = await chooseLogicProject(
                          ['file', 'folder'],
                          'Import ' + name + ' project',
                          ['Choose project file (' + fileType + ')…', 'Choose project folder…'],
                        );
                        if (!kind) return;
                        const fl = format === 'fl';
                        const path = kind === 'file'
                          ? await engineBridge.pickProjectFile(!fl, fl)
                          : await engineBridge.pickFolder('Choose the ' + name + ' project folder');
                        if (path) await useDawStore.getState().openProjectPath(path, fl ? 'fl' : true);
                      } catch (error) {
                        useDawStore.getState().showToast(String(error));
                      }
                    }}
                  >
                    <img src={icon} alt="" className="size-5 shrink-0 object-cover object-left" />
                    Import {name} project…
                  </button>
                ))}
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setFileMenuOpen(false);
                    void requestSaveProject();
                  }}
                  className="w-[calc(100%-12px)] mx-1.5 px-2.5 py-1.5 rounded-[6px] text-left text-[11.5px] text-[#EEF1F6] hover:bg-white/[0.07] flex items-center justify-between transition-colors"
                >
                  <span className="flex items-center gap-2.5">
                    <Save className="w-3.5 h-3.5 text-[#45C486]" />
                    Save
                  </span>
                  <span className="px-1.5 py-0.5 rounded bg-white/[0.06] text-[9.5px] font-mono text-studio-muted">
                    Ctrl+S
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setFileMenuOpen(false);
                    openSaveModal('save-as');
                  }}
                  className="w-[calc(100%-12px)] mx-1.5 px-2.5 py-1.5 rounded-[6px] text-left text-[11.5px] text-[#EEF1F6] hover:bg-white/[0.07] flex items-center justify-between transition-colors"
                >
                  <span className="flex items-center gap-2.5">
                    <FilePlus2 className="w-3.5 h-3.5 text-[#38B2C4]" />
                    Save As...
                  </span>
                  <span className="px-1.5 py-0.5 rounded bg-white/[0.06] text-[9.5px] font-mono text-studio-muted">
                    Ctrl+Shift+S
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setFileMenuOpen(false);
                    openSaveModal('save-copy');
                  }}
                  className="w-[calc(100%-12px)] mx-1.5 px-2.5 py-1.5 rounded-[6px] text-left text-[11.5px] text-[#EEF1F6] hover:bg-white/[0.07] flex items-center justify-between transition-colors"
                >
                  <span className="flex items-center gap-2.5">
                    <CopyPlus className="w-3.5 h-3.5 text-[#E59A3C]" />
                    Save As Copy...
                  </span>
                  <span className="px-1.5 py-0.5 rounded bg-white/[0.06] text-[9.5px] font-mono text-studio-muted">
                    Ctrl+Alt+S
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setFileMenuOpen(false);
                    setBundleModalOpen(true);
                  }}
                  className="w-[calc(100%-12px)] mx-1.5 px-2.5 py-1.5 rounded-[6px] text-left text-[11.5px] text-[#D8DEE8] hover:bg-white/[0.07] flex items-center gap-2.5 transition-colors"
                >
                  <FolderArchive className="w-3.5 h-3.5 text-[#9098AA]" />
                  Import / Export .mono Manifest...
                </button>

                <div className="my-1.5 mx-3 border-t border-white/[0.07]" />
                <div className="px-3.5 pb-1 text-[9.5px] font-bold uppercase tracking-[0.1em] text-[#6F7788]">
                  Audio &amp; Rendering
                </div>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setFileMenuOpen(false);
                    void importLocalAudioToTrack();
                  }}
                  className="w-[calc(100%-12px)] mx-1.5 px-2.5 py-1.5 rounded-[6px] text-left text-[11.5px] text-[#EEF1F6] hover:bg-white/[0.07] flex items-center justify-between transition-colors"
                >
                  <span className="flex items-center gap-2.5">
                    <FileAudio className="w-3.5 h-3.5 text-[#38B2C4]" />
                    Import Audio (WAV/MP3)...
                  </span>
                  <span className="px-1.5 py-0.5 rounded bg-white/[0.06] text-[9.5px] font-mono text-studio-muted">
                    Ctrl+I
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setFileMenuOpen(false);
                    setYoutubeModalOpen(true);
                  }}
                  className="w-[calc(100%-12px)] mx-1.5 px-2.5 py-1.5 rounded-[6px] text-left text-[11.5px] text-[#EEF1F6] hover:bg-white/[0.07] flex items-center gap-2.5 transition-colors"
                >
                  <Youtube className="w-3.5 h-3.5 text-[#E59A3C]" />
                  YT Beat Importer (Online)...
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setFileMenuOpen(false);
                    setExportModalOpen(true);
                  }}
                  className="w-[calc(100%-12px)] mx-1.5 px-2.5 py-1.5 rounded-[6px] text-left text-[11.5px] font-semibold text-[#F2B15B] hover:bg-[#E59A3C]/14 flex items-center gap-2.5 transition-colors"
                >
                  <Download className="w-3.5 h-3.5 text-[#E59A3C]" />
                  Export / Bounce Mix &amp; Stems...
                </button>

                <div className="my-1.5 mx-3 border-t border-white/[0.07]" />
                <div className="px-3.5 pb-1 text-[9.5px] font-bold uppercase tracking-[0.1em] text-[#6F7788]">
                  Engine &amp; System
                </div>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setFileMenuOpen(false);
                    setPluginManagerModalOpen(true);
                  }}
                  className="w-[calc(100%-12px)] mx-1.5 px-2.5 py-1.5 rounded-[6px] text-left text-[11.5px] text-[#EEF1F6] hover:bg-white/[0.07] flex items-center gap-2.5 transition-colors"
                >
                  <Plug className="w-3.5 h-3.5 text-[#9098AA]" />
                  VST3 / CLAP Plugin Host...
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setFileMenuOpen(false);
                    setAudioSettingsModalOpen(true);
                  }}
                  className="w-[calc(100%-12px)] mx-1.5 px-2.5 py-1.5 rounded-[6px] text-left text-[11.5px] text-[#EEF1F6] hover:bg-white/[0.07] flex items-center gap-2.5 transition-colors"
                >
                  <Settings className="w-3.5 h-3.5 text-[#9098AA]" />
                  Studio Settings (Audio, MIDI &amp; Updates)...
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setFileMenuOpen(false);
                    setWorkspaceModalOpen(true, 'setup');
                  }}
                  className="w-[calc(100%-12px)] mx-1.5 px-2.5 py-1.5 rounded-[6px] text-left text-[11.5px] text-[#EEF1F6] hover:bg-white/[0.07] flex items-center gap-2.5 transition-colors"
                >
                  <FolderOpen className="w-3.5 h-3.5 text-[#9098AA]" />
                  Change Projects Folder Location...
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setFileMenuOpen(false);
                    void useDawStore.getState().checkForAppUpdates(true);
                  }}
                  className="w-[calc(100%-12px)] mx-1.5 px-2.5 py-1.5 rounded-[6px] text-left text-[11.5px] text-[#69CDDC] hover:bg-[#38B2C4]/10 flex items-center gap-2.5 transition-colors"
                >
                  <RefreshCw className="w-3.5 h-3.5 text-[#38B2C4]" />
                  Check for Updates (GitHub)...
                </button>
              </div>,
              document.body,
            )}
          </div>

          <div className="hw-well flex items-center rounded-[5px] p-[2px] gap-[2px] shrink-0">
            <button
              type="button"
              aria-label="Save Project"
              title="Save Project (Ctrl+S)"
              onClick={() => void requestSaveProject()}
              className="h-6 px-2 flex items-center gap-1 rounded-[3px] text-[10.5px] font-medium text-[#D8DCE6] hover:bg-white/[0.07] hover:text-white active:scale-[0.96] transition-colors whitespace-nowrap"
            >
              <Save className="w-3 h-3 text-[#45C486]" />
              <span>Save</span>
              {hasUnsavedChanges && (
                <span className="w-1.5 h-1.5 rounded-full bg-[#E59A3C]" title="Unsaved changes" />
              )}
            </button>
            <button
              type="button"
              aria-label="Save Project As"
              title="Save Project As... (Ctrl+Shift+S)"
              onClick={() => openSaveModal('save-as')}
              className="h-6 px-2 flex items-center gap-1 rounded-[3px] text-[10.5px] font-medium text-[#C8CDD6] hover:bg-white/[0.07] hover:text-white active:scale-[0.96] transition-colors whitespace-nowrap"
            >
              <FilePlus2 className="w-3 h-3 text-[#38B2C4]" />
              <span>Save As</span>
            </button>
          </div>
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
                ? 'bg-studio-raised text-[#5CC5D6] shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]'
                : 'text-studio-muted hover:text-[#D5D8E0]'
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
                ? 'bg-studio-raised text-[#5CC5D6] shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]'
                : 'text-studio-muted hover:text-[#D5D8E0]'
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
            className="w-7 h-7 flex items-center justify-center rounded-[4px] text-[#B4B8C4] hover:bg-white/[0.06] hover:text-studio-ink active:scale-[0.95] transition-colors duration-150"
          >
            <SkipBack className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            aria-label="Stop"
            title="Stop"
            onClick={stop}
            className="w-7 h-7 flex items-center justify-center rounded-[4px] text-[#B4B8C4] hover:bg-white/[0.06] hover:text-studio-ink active:scale-[0.95] transition-colors duration-150"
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
                : 'text-studio-muted hover:bg-white/[0.06] hover:text-[#D5D8E0]'
            }`}
          >
            <Repeat className="w-3.5 h-3.5" />
          </button>
          <select aria-label="Audio recording count-in" title="Count-in before audio recording"
            className="hw-well rounded px-1 h-7 text-[10px]" value={countInEnabled ? countInBars : 0}
            onChange={e=>useDawStore.getState().setCountInBars(Number(e.target.value))}>
            <option value={0}>Count off</option>
            {[1,2,4].map(bars=><option key={bars} value={bars}>Count {bars} {bars === 1 ? 'bar' : 'bars'}</option>)}
          </select>
          <button
            type="button"
            aria-label="Metronome Click"
            aria-pressed={metronomeEnabled}
            title="Toggle Metronome Click (K)"
            onClick={toggleMetronome}
            className={`h-7 px-2 text-[10px] font-medium rounded-[4px] transition-colors duration-150 whitespace-nowrap shrink-0 ${
              metronomeEnabled
                ? 'bg-[#38B2C4]/18 text-[#69CDDC] shadow-[inset_0_0_0_1px_rgba(56,178,196,0.35)]'
                : 'text-studio-muted hover:text-[#D5D8E0]'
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
                className="w-14 bg-studio-surface border border-[#E59A3C]/60 text-[#F2B15B] font-mono tabular-nums text-[12px] px-1 py-0 rounded-[3px] text-right"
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
            <span className="text-[8.5px] font-medium text-studio-muted leading-tight mt-0.5">BPM</span>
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
            className="bg-transparent font-mono tabular-nums text-[12px] font-medium text-studio-ink leading-none cursor-pointer focus:bg-studio-surface"
          >
            <option value="4/4">4/4</option>
            <option value="3/4">3/4</option>
            <option value="6/8">6/8</option>
            <option value="5/4">5/4</option>
            <option value="7/8">7/8</option>
          </select>
          <span className="text-[8.5px] font-medium text-studio-muted leading-tight mt-0.5">Meter</span>
        </div>

        {/* Project Key */}
        <div className="hidden xl:flex flex-col items-center pr-3.5 border-r border-white/[0.06] shrink-0">
          <div className="flex items-center gap-0.5">
            <select
              aria-label="Project Key Root"
              value={keyRoot}
              onChange={(e) => setProjectKey(e.target.value, keyScale)}
              className="bg-transparent font-mono text-[11.5px] font-medium text-studio-ink leading-none cursor-pointer focus:bg-studio-surface"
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
              className="bg-transparent text-[11px] text-studio-muted leading-none cursor-pointer focus:bg-studio-surface"
            >
              <option value="Minor">min</option>
              <option value="Major">maj</option>
              <option value="Dorian">dor</option>
              <option value="Phrygian">phr</option>
              <option value="Harmonic Minor">hmin</option>
            </select>
          </div>
          <span className="text-[8.5px] font-medium text-studio-muted leading-tight mt-0.5">Key</span>
        </div>

        {/* DSP CPU % */}
        <div className="hidden lg:flex flex-col justify-center w-16 shrink-0">
          <div className="flex items-center justify-between text-[9.5px] leading-none">
            <span className="text-studio-muted font-medium">DSP</span>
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

      {/* Right Zone: Live Count-In / Recording HUD + Monitor Controller */}
      <div className="flex items-center gap-2 shrink-0">
        <span
          ref={countInHudRef}
          style={{ display: 'none' }}
          className="h-7 px-2.5 items-center rounded-[5px] border font-mono tabular-nums text-[10.5px] font-bold tracking-wide whitespace-nowrap shrink-0"
        />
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
                : 'text-studio-muted hover:text-studio-ink hover:bg-white/[0.05]'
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
                : 'text-studio-muted hover:text-studio-ink hover:bg-white/[0.05]'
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
          aria-label={themeMode === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
          title={`Toggle Light / Dark Mode (currently ${themeMode === 'dark' ? 'Dark' : 'Light'})`}
          onClick={toggleThemeMode}
          className="hw-keycap w-7 h-7 flex items-center justify-center rounded-[5px] border border-white/[0.08] text-[#D8DCE6] hover:text-white active:scale-[0.95] transition-colors shrink-0"
        >
          {themeMode === 'dark' ? (
            <Sun className="w-3.5 h-3.5 text-[#E59A3C]" />
          ) : (
            <Moon className="w-3.5 h-3.5 text-[#3B82F6]" />
          )}
        </button>
      </div>
      </div>

      {/* Row 2: Main Menu Timeline Quick-Edit Ribbon */}
      <div
        data-testid="main-menu-quick-edit"
        className="h-[34px] px-3.5 bg-studio-base border-t border-white/[0.06] flex items-center justify-between gap-2 overflow-x-auto"
      >
        <div className="flex items-center gap-2 shrink-0">
          {/* Recessed Undo / Redo / Command History Cluster */}
          <div className="hw-well flex items-center rounded-[5px] p-[2px] gap-[2px]" ref={historyBtnRef}>
            <button
              type="button"
              data-testid="undo-btn"
              aria-label="Undo"
              title={undoLabel ? `Undo: ${undoLabel} (Ctrl+Z)` : 'Nothing to Undo (Ctrl+Z)'}
              disabled={!canUndo}
              onClick={undo}
              className="h-5 px-2 flex items-center gap-1 rounded-[3px] text-[10px] font-medium text-[#DCE0EA] hover:bg-white/[0.08] hover:text-white active:scale-[0.96] disabled:opacity-35 disabled:pointer-events-none transition-colors whitespace-nowrap"
            >
              <Undo2 className="w-3 h-3 text-[#38B2C4]" />
              <span>Undo</span>
            </button>
            <button
              type="button"
              data-testid="redo-btn"
              aria-label="Redo"
              title={redoLabel ? `Redo: ${redoLabel} (Ctrl+Shift+Z)` : 'Nothing to Redo (Ctrl+Shift+Z)'}
              disabled={!canRedo}
              onClick={redo}
              className="h-5 px-2 flex items-center gap-1 rounded-[3px] text-[10px] font-medium text-[#DCE0EA] hover:bg-white/[0.08] hover:text-white active:scale-[0.96] disabled:opacity-35 disabled:pointer-events-none transition-colors whitespace-nowrap"
            >
              <Redo2 className="w-3 h-3 text-[#E59A3C]" />
              <span>Redo</span>
            </button>
            <div className="w-px h-3.5 bg-white/[0.07]" />
            <button
              type="button"
              data-testid="history-menu-btn"
              aria-label="Command History"
              aria-haspopup="menu"
              aria-expanded={historyMenuOpen}
              title={`Command History (${commandHistory.past.length} undo · ${commandHistory.future.length} redo)`}
              onClick={() => setHistoryMenuOpen((v) => !v)}
              className={`h-5 px-1.5 flex items-center gap-1 rounded-[3px] text-[10px] font-mono tabular-nums transition-colors whitespace-nowrap ${
                historyMenuOpen
                  ? 'bg-studio-raised text-[#69CDDC]'
                  : 'text-studio-muted hover:bg-white/[0.08] hover:text-white'
              }`}
            >
              <History className="w-3 h-3" />
              {commandHistory.past.length + commandHistory.future.length > 0 && (
                <span>{commandHistory.past.length}</span>
              )}
            </button>
            {historyMenuOpen &&
              typeof document !== 'undefined' &&
              createPortal(
                <div
                  ref={historyDropdownRef}
                  role="menu"
                  aria-label="Command History"
                  data-testid="history-popover"
                  style={{
                    position: 'fixed',
                    left: historyMenuPos.left,
                    top: historyMenuPos.top,
                    maxHeight: 'min(360px, calc(100vh - 104px))',
                  }}
                  className="w-[296px] flex flex-col rounded-[10px] bg-gradient-to-b from-[#1A1D24] to-[#121419] border border-white/[0.14] py-2 shadow-[0_28px_72px_rgba(0,0,0,0.92),inset_0_1px_0_rgba(255,255,255,0.08)] z-[9990]"
                >
                  <div className="px-3 pb-1.5 mb-1 border-b border-white/[0.07] flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <History className="w-3.5 h-3.5 text-[#38B2C4]" />
                      <span className="text-[10px] font-bold uppercase tracking-[0.1em] text-[#C8CDD6]">
                        Edit History
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="font-mono tabular-nums text-[9.5px] text-[#7D8494]">
                        {commandHistory.past.length}/{commandHistory.past.length + commandHistory.future.length}
                      </span>
                      {(commandHistory.past.length > 0 || commandHistory.future.length > 0) && (
                        <button
                          type="button"
                          onClick={() => {
                            clearCommandHistory();
                            setHistoryMenuOpen(false);
                          }}
                          className="text-[9.5px] text-studio-muted hover:text-[#F47F88] transition-colors"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                  </div>

                  {commandHistory.past.length === 0 && commandHistory.future.length === 0 ? (
                    <div className="px-3.5 py-4 text-center text-[11px] text-[#7D8494]">
                      No edits recorded yet.
                      <div className="mt-1 font-mono text-[9.5px] text-[#5F6676]">
                        Ctrl+Z Undo · Ctrl+Shift+Z Redo
                      </div>
                    </div>
                  ) : (
                    <div className="overflow-y-auto px-1.5 space-y-0.5">
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          jumpHistoryTo(0);
                          setHistoryMenuOpen(false);
                        }}
                        className={`w-full px-2.5 py-1.5 rounded-[6px] text-left text-[11px] flex items-center justify-between gap-2 transition-colors ${
                          commandHistory.past.length === 0
                            ? 'bg-[#38B2C4]/16 text-[#8EE2EE] border border-[#38B2C4]/30'
                            : 'text-studio-muted hover:bg-white/[0.06] hover:text-[#EEF1F6]'
                        }`}
                      >
                        <span className="truncate font-medium">Initial Session State</span>
                        <span className="font-mono text-[9px] text-[#6F7788] shrink-0">#0</span>
                      </button>

                      {commandHistory.past.map((entry, idx) => {
                        const cursor = idx + 1;
                        const isCurrent = idx === commandHistory.past.length - 1;
                        return (
                          <button
                            key={entry.id}
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              jumpHistoryTo(cursor);
                              setHistoryMenuOpen(false);
                            }}
                            className={`w-full px-2.5 py-1.5 rounded-[6px] text-left text-[11px] flex items-center justify-between gap-2 transition-colors ${
                              isCurrent
                                ? 'bg-[#38B2C4]/16 text-[#8EE2EE] border border-[#38B2C4]/30 font-semibold'
                                : 'text-[#DCE0EA] hover:bg-white/[0.06]'
                            }`}
                          >
                            <span className="truncate">{entry.label}</span>
                            <span className="font-mono tabular-nums text-[9px] text-[#7D8494] shrink-0">
                              #{cursor}
                            </span>
                          </button>
                        );
                      })}

                      {commandHistory.future.map((entry, idx) => {
                        const cursor = commandHistory.past.length + idx + 1;
                        return (
                          <button
                            key={entry.id}
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              jumpHistoryTo(cursor);
                              setHistoryMenuOpen(false);
                            }}
                            className="w-full px-2.5 py-1.5 rounded-[6px] text-left text-[11px] italic text-[#757C8C] hover:bg-white/[0.06] hover:text-[#E59A3C] flex items-center justify-between gap-2 transition-colors"
                          >
                            <span className="truncate">{entry.label}</span>
                            <span className="font-mono tabular-nums text-[9px] text-[#5F6676] shrink-0">
                              Redo #{cursor}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  <div className="mt-1.5 pt-1.5 px-3 border-t border-white/[0.07] flex items-center justify-between text-[9.5px] font-mono text-[#6F7788]">
                    <span>Undo: Ctrl+Z</span>
                    <span>Redo: Ctrl+Shift+Z</span>
                  </div>
                </div>,
                document.body,
              )}
          </div>

          <div className="hw-well flex items-center rounded-[5px] p-[2px] gap-[2px]">
            <button
              type="button"
              aria-label="Quick Split Clip at Playhead"
              title="Split selected clip at playhead (Ctrl+T)"
              disabled={!selectedRegion}
              onClick={() =>
                selectedRegion &&
                splitRegionAtBeat(selectedRegion.id, engineBridge.getLatestFrame().playheadBeats)
              }
              className="h-5 px-2 flex items-center gap-1 rounded-[3px] text-[10px] font-medium text-[#DCE0EA] hover:bg-white/[0.08] hover:text-white disabled:opacity-35 transition-colors whitespace-nowrap"
            >
              <Scissors className="w-3 h-3 text-[#E59A3C]" />
              <span>Split</span>
            </button>

            <button
              type="button"
              aria-label="Quick Duplicate Selected Clips"
              title="Duplicate selected clip(s)"
              disabled={activeSelectionCount === 0}
              onClick={duplicateSelectedRegions}
              className="h-5 px-2 flex items-center gap-1 rounded-[3px] text-[10px] font-medium text-[#DCE0EA] hover:bg-white/[0.08] hover:text-white disabled:opacity-35 transition-colors whitespace-nowrap"
            >
              <Copy className="w-3 h-3 text-[#38B2C4]" />
              <span>Dup</span>
            </button>

            <button
              type="button"
              aria-label="Nudge Clips Left"
              title={`Nudge selected clip(s) earlier by ${snap}`}
              disabled={activeSelectionCount === 0}
              onClick={() => nudgeSelectedRegions(-1)}
              className="h-5 px-1.5 flex items-center gap-0.5 rounded-[3px] text-[10px] font-mono text-[#C8CCD6] hover:bg-white/[0.08] hover:text-white disabled:opacity-35 transition-colors whitespace-nowrap"
            >
              <ChevronLeft className="w-3 h-3" />
              <span>Nudge</span>
            </button>

            <button
              type="button"
              aria-label="Nudge Clips Right"
              title={`Nudge selected clip(s) later by ${snap}`}
              disabled={activeSelectionCount === 0}
              onClick={() => nudgeSelectedRegions(1)}
              className="h-5 px-1.5 flex items-center gap-0.5 rounded-[3px] text-[10px] font-mono text-[#C8CCD6] hover:bg-white/[0.08] hover:text-white disabled:opacity-35 transition-colors whitespace-nowrap"
            >
              <span>Nudge</span>
              <ChevronRight className="w-3 h-3" />
            </button>

            <button
              type="button"
              aria-label="Edit clip fades"
              title="Edit either end of the selected audio clip"
              disabled={selectedRegion?.kind !== 'audio'}
              onClick={()=>setFadeClipId(selectedRegion?.id ?? null)}
              className="h-5 px-2 flex items-center gap-1 rounded-[3px] text-[10px] font-medium text-[#C8CCD6] hover:bg-white/[0.08] hover:text-white disabled:opacity-35 transition-colors whitespace-nowrap"
            >
              <Activity className="w-3 h-3 text-[#E59A3C]" />
              <span>Fade</span>
            </button>

            <button
              type="button"
              aria-label="Mute Selected Clips"
              title="Toggle Mute on selected clip(s)"
              disabled={activeSelectionCount === 0}
              onClick={toggleMuteSelectedRegions}
              className="h-5 px-2 flex items-center gap-1 rounded-[3px] text-[10px] font-medium text-[#C8CCD6] hover:bg-white/[0.08] hover:text-white disabled:opacity-35 transition-colors whitespace-nowrap"
            >
              <VolumeX className="w-3 h-3 text-[#F2B15B]" />
              <span>Mute</span>
            </button>

            <button
              type="button"
              aria-label="Quick Strip Silence"
              title="Strip Silence gate (-32 dB) on active audio clip"
              disabled={!selectedRegion || selectedRegion.kind !== 'audio'}
              onClick={() => selectedRegion && applyStripSilence(selectedRegion.id, -32)}
              className="h-5 px-2 flex items-center gap-1 rounded-[3px] text-[10px] font-medium text-[#C8CCD6] hover:bg-white/[0.08] hover:text-white disabled:opacity-35 transition-colors whitespace-nowrap"
            >
              <SlidersHorizontal className="w-3 h-3 text-[#38B2C4]" />
              <span>Strip Silence</span>
            </button>

            <button
              type="button"
              aria-label="Delete Selected Clips"
              title="Delete selected clip(s) (Del)"
              disabled={activeSelectionCount === 0}
              onClick={deleteSelectedRegions}
              className="h-5 px-2 flex items-center gap-1 rounded-[3px] text-[10px] font-medium text-[#F47F88] hover:bg-[#D64550]/20 disabled:opacity-35 transition-colors whitespace-nowrap"
            >
              <Trash2 className="w-3 h-3" />
              <span>Del</span>
            </button>
          </div>

          <div className="hw-well flex items-center rounded-[5px] p-[2px] gap-1">
            <button
              type="button"
              aria-label="Create Clip at Playhead"
              title="Create new Audio/MIDI clip at current playhead on selected track"
              disabled={!canCreateClip}
              onClick={() =>
                selectedTrack &&
                createRegionOnTrack(selectedTrack.id, engineBridge.getLatestFrame().playheadBeats)
              }
              className="h-5 px-2 flex items-center gap-1 rounded-[3px] text-[10px] font-medium text-[#7CE7B2] hover:bg-[#45C486]/15 disabled:opacity-35 transition-colors whitespace-nowrap"
            >
              <Plus className="w-3 h-3" />
              <span>New Clip</span>
            </button>

            <div className="w-px h-3.5 bg-white/[0.07]" />

            <label className="flex items-center gap-1 px-1 text-[10px] text-studio-muted">
              <Magnet className={`w-2.5 h-2.5 ${snap === 'Off' ? 'text-[#5C6270]' : 'text-[#E59A3C]'}`} />
              <select
                aria-label="Quick Edit Snap Grid"
                value={snap}
                onChange={(e) => setSnap(e.target.value as SnapResolution)}
                className="bg-transparent font-mono text-[10px] text-[#E8EAEF] cursor-pointer focus:bg-studio-surface"
              >
                {(['Bar', '1/2', '1/4', '1/8', '1/16', 'Off'] as SnapResolution[]).map((opt) => (
                  <option key={opt} value={opt}>
                    {opt}
                  </option>
                ))}
              </select>
            </label>


          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <span className="hidden md:inline font-mono text-[10px] text-studio-muted truncate max-w-[200px]">
            {activeSelectionCount > 1
              ? `${activeSelectionCount} clips selected`
              : selectedRegion
                ? `${selectedRegion.name} (${selectedRegion.durationBeats.toFixed(1)}b)`
                : 'No clip selected'}
          </span>

          {MULTIPLAYER_ENABLED && <button
            type="button"
            data-testid="multiplayer-status-btn"
            onClick={() => setAudioSettingsModalOpen(true)}
            title={
              collabStatus === 'connected'
                ? `Live Multiplayer Session ${collabRoomCode ?? ''} (${collabPeers.length} online) — Click to manage or copy invite`
                : 'Invite Collaborators to Live Multiplayer Session (Studio Settings)'
            }
            className={`h-6 px-2.5 rounded-[4px] border flex items-center gap-1.5 text-[10px] font-medium transition-colors whitespace-nowrap ${
              collabStatus === 'connected'
                ? 'bg-[#45C486]/15 border-[#45C486]/40 text-[#7CE7B2] hover:bg-[#45C486]/22'
                : 'hw-well border-white/[0.08] hover:border-[#38B2C4]/45 text-[#C8CDD6] hover:text-white'
            }`}
          >
            <Users className={`w-3 h-3 ${collabStatus === 'connected' ? 'text-[#45C486]' : 'text-[#38B2C4]'}`} />
            {collabStatus === 'connected' ? (
              <>
                <span className="font-mono">Live ({collabPeers.length})</span>
                <span className="flex items-center -space-x-1 ml-0.5">
                  {collabPeers.slice(0, 3).map((peer) => (
                    <span
                      key={peer.id}
                      className="w-2 h-2 rounded-full ring-1 ring-[#0F1014]"
                      style={{ backgroundColor: peer.color }}
                    />
                  ))}
                </span>
              </>
            ) : (
              <span>Invite</span>
            )}
          </button>}

          <button
            type="button"
            onClick={() => setAudioSettingsModalOpen(true)}
            title="Open Studio Settings to customize Theme & Appearance"
            className="hw-well h-6 px-2.5 rounded-[4px] border border-white/[0.08] hover:border-white/[0.18] flex items-center gap-1.5 text-[10px] font-medium text-[#D5DAE4] hover:text-white transition-colors whitespace-nowrap"
          >
            <Palette className="w-3 h-3 theme-accent-badge" />
            <span>{activeThemeSpec.name}</span>
          </button>
        </div>
      </div>
      {fadeClip && <FadeEditor clips={[fadeClip]} close={()=>setFadeClipId(null)}/>}
    </header>
  );
};
