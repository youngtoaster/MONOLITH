import { create } from 'zustand';
import {
  DEFAULT_AUDIO_SETTINGS,
  DEFAULT_EXTERNAL_PLUGINS,
  DEFAULT_REFERENCE_TRACK,
  DEFAULT_SOURCE_BEATS,
  TRACK_COLOR_PALETTE,
  createInitialRegions,
  createInitialTracks,
  createStockPlugin,
} from '../data/defaultSession';
import { engineBridge } from '../engine/tauriBridge';
import type {
  ActivePluginWindow,
  AudioDeviceSettings,
  AutomationMode,
  BpmAnalysisModalState,
  DiscoveredExternalPlugin,
  EditorTab,
  EqBand,
  MidiMonitorEvent,
  MidiNote,
  MidiRoutingState,
  MonoProjectBundle,
  PluginInstance,
  ProcessingMode,
  ReferenceTrackState,
  SnapResolution,
  SourceBeatMetadata,
  StockPluginKind,
  TimelineRegion,
  Track,
  TrackKind,
} from '../types/daw';
import {
  applyMidiHumanize,
  applyMidiQuantize,
  buildMonoProjectBundle,
  calculateTapTempo,
  clamp,
  computeStripSilenceSegments,
  generateDeterministicPeaks,
  parseMonoProjectBundle,
} from '../utils/dawMath';
import { applyVelocityPreset } from '../utils/midiVelocity';
import {
  findNonOverlappingStartBeat,
  resolveNonOverlappingMove,
  resolveNonOverlappingTrim,
  resolveSmartSplitBeat,
} from '../utils/timelineLayout';

interface DawState {
  // Session metadata
  projectTitle: string;
  bpm: number;
  timeSigNum: number;
  timeSigDen: number;
  keyRoot: string;
  keyScale: 'Major' | 'Minor' | 'Dorian' | 'Phrygian' | 'Harmonic Minor';
  totalBars: number;

  // Transport & top bar toggles
  isPlaying: boolean;
  isRecording: boolean;
  loopEnabled: boolean;
  loopStartBeat: number;
  loopEndBeat: number;
  metronomeEnabled: boolean;
  countInEnabled: boolean;
  lowLatencyMode: boolean;
  monoCheck: boolean;
  snap: SnapResolution;
  zoomPxPerBeat: number;
  tapTimestamps: number[];
  showTempoTrack: boolean;

  // Selection & navigation
  selectedTrackId: string;
  selectedRegionId: string | null;
  activeEditorTab: EditorTab;
  drawerOpen: boolean;
  drawerHeightPx: number;
  inspectorOpen: boolean;

  // Entities
  tracks: Track[];
  regions: TimelineRegion[];
  sourceBeats: SourceBeatMetadata[];
  referenceTrack: ReferenceTrackState;
  audioSettings: AudioDeviceSettings;
  midiRouting: MidiRoutingState;
  externalPlugins: DiscoveredExternalPlugin[];
  lastPluginScanAt: string;

  // Floating plugin windows & modals
  openPluginWindows: ActivePluginWindow[];
  youtubeModalOpen: boolean;
  exportModalOpen: boolean;
  audioSettingsModalOpen: boolean;
  pluginManagerModalOpen: boolean;
  bundleModalOpen: boolean;
  bpmModal: BpmAnalysisModalState;
  toastMessage: string | null;

  // Actions — Transport
  togglePlay: () => void;
  stop: () => void;
  rewind: () => void;
  toggleRecord: () => void;
  seekToBeat: (beat: number) => void;
  setBpm: (bpm: number) => void;
  tapTempo: () => void;
  setTimeSignature: (num: number, den: number) => void;
  setProjectKey: (root: string, scale: DawState['keyScale']) => void;
  toggleLoop: () => void;
  setLoopRange: (startBeat: number, endBeat: number) => void;
  toggleMetronome: () => void;
  toggleCountIn: () => void;
  toggleLowLatency: () => void;
  toggleMonoCheck: () => void;
  toggleReferenceAB: () => void;
  toggleReferenceAutoMatch: () => void;
  loadReferenceTrack: (name: string, lufs: number) => void;
  setSnap: (snap: SnapResolution) => void;
  setZoom: (pxPerBeat: number) => void;
  toggleTempoTrack: () => void;

  // Actions — Layout & Selection
  selectTrack: (trackId: string) => void;
  selectRegion: (regionId: string | null) => void;
  setActiveEditorTab: (tab: EditorTab) => void;
  setDrawerOpen: (open: boolean) => void;
  setDrawerHeight: (px: number) => void;
  setInspectorOpen: (open: boolean) => void;

  // Actions — Tracks & Mixer
  addTrack: (kind: Exclude<TrackKind, 'master'>) => void;
  deleteTrack: (trackId: string) => void;
  updateTrack: (trackId: string, patch: Partial<Track>) => void;
  setTrackFaderLinked: (trackId: string, faderDb: number) => void;
  toggleTrackMuteLinked: (trackId: string) => void;
  toggleTrackSolo: (trackId: string) => void;
  setTrackAutomationMode: (trackId: string, mode: AutomationMode) => void;
  toggleTrackAutomationVisible: (trackId: string) => void;
  upsertAutomationPoint: (trackId: string, beat: number, value: number) => void;
  removeAutomationPoint: (trackId: string, pointId: string) => void;
  addSend: (trackId: string, targetBusId: string) => void;
  updateSend: (trackId: string, sendId: string, patch: { levelDb?: number; preFader?: boolean; enabled?: boolean }) => void;
  removeSend: (trackId: string, sendId: string) => void;

  // Actions — Plugins (Stock + 3rd-party VST3/CLAP)
  addStockPlugin: (trackId: string, kind: StockPluginKind) => void;
  addExternalPlugin: (trackId: string, plugin: DiscoveredExternalPlugin) => void;
  removePlugin: (trackId: string, pluginId: string) => void;
  togglePluginBypass: (trackId: string, pluginId: string) => void;
  setPluginMode: (trackId: string, pluginId: string, mode: ProcessingMode) => void;
  setPluginSidechain: (trackId: string, pluginId: string, sourceTrackId: string | null) => void;
  setPluginParam: (trackId: string, pluginId: string, key: string, value: number | string | boolean) => void;
  updateEqBand: (trackId: string, pluginId: string, bandId: number, patch: Partial<EqBand>) => void;
  reorderPlugins: (trackId: string, fromIndex: number, toIndex: number) => void;
  openPluginWindow: (trackId: string, pluginId: string) => void;
  closePluginWindow: (pluginId: string) => void;
  toggleExternalPluginSandbox: (pluginId: string) => void;
  scanExternalPlugins: (customPath?: string) => void;

  // Actions — Regions, Vocal Comping & MIDI
  createRegionOnTrack: (trackId: string, preferredStartBeat: number) => void;
  updateRegion: (regionId: string, patch: Partial<TimelineRegion>) => void;
  moveRegion: (regionId: string, newStartBeat: number) => void;
  trimRegionEdge: (regionId: string, edge: 'left' | 'right', desiredBeat: number) => void;
  splitRegionAtBeat: (regionId: string, splitBeat: number) => void;
  duplicateRegion: (regionId: string) => void;
  deleteRegion: (regionId: string) => void;
  applyStripSilence: (regionId: string, thresholdDb: number) => void;
  setCompSegmentTake: (regionId: string, segmentId: string, takeId: string) => void;
  swipeCompRange: (regionId: string, takeId: string, startBeat: number, endBeat: number) => void;
  toggleTakeFolderExpanded: (regionId: string) => void;
  addMidiNote: (regionId: string, note: Omit<MidiNote, 'id'>) => void;
  deleteMidiNote: (regionId: string, noteId: string) => void;
  updateMidiNote: (regionId: string, noteId: string, patch: Partial<MidiNote>) => void;
  updateMidiNotesBatch: (regionId: string, notes: MidiNote[]) => void;
  applyMidiVelocityCurvePreset: (
    regionId: string,
    preset: 'crescendo' | 'decrescendo' | 'accent' | 'compress',
    selectedIds?: Set<string>,
  ) => void;
  quantizeRegionMidi: (regionId: string, gridBeats: number) => void;
  humanizeRegionMidi: (regionId: string) => void;
  updateMidiRouting: (
    patch: Partial<Pick<MidiRoutingState, 'activeTrackId' | 'channelFilter' | 'transposeSemitones' | 'velocityBias' | 'midiThru'>>,
  ) => void;
  triggerVirtualMidiNote: (pitch: number, velocity: number, isNoteOn: boolean) => void;
  sendMidiPanic: () => void;
  handleIncomingMidiEvent: (evt: MidiMonitorEvent) => void;

  // Actions — YouTube Importer & BPM Finder
  setYoutubeModalOpen: (open: boolean) => void;
  addImportedYouTubeBeat: (meta: SourceBeatMetadata, syncTempo: boolean) => void;
  openFindBpmForRegion: (regionId: string) => Promise<void>;
  setBpmModalMultiplier: (mult: 0.5 | 1 | 2) => void;
  applyBpmModalToProject: () => void;
  closeBpmModal: () => void;

  // Actions — Modals, Settings, .mono Bundle
  setExportModalOpen: (open: boolean) => void;
  setAudioSettingsModalOpen: (open: boolean) => void;
  updateAudioSettings: (patch: Partial<AudioDeviceSettings>) => void;
  toggleMidiInputPort: (portId: string) => void;
  setPluginManagerModalOpen: (open: boolean) => void;
  setBundleModalOpen: (open: boolean) => void;
  setProjectTitle: (title: string) => void;
  exportMonoBundleJson: () => MonoProjectBundle;
  importMonoBundleJson: (json: string) => { ok: boolean; error?: string };
  showToast: (msg: string) => void;
  clearToast: () => void;
}

let toastTimer: ReturnType<typeof setTimeout> | null = null;

export const useDawStore = create<DawState>((set, get) => ({
  projectTitle: 'Midnight Concrete',
  bpm: 142.0,
  timeSigNum: 4,
  timeSigDen: 4,
  keyRoot: 'F',
  keyScale: 'Minor',
  totalBars: 16,

  isPlaying: false,
  isRecording: false,
  loopEnabled: true,
  loopStartBeat: 0,
  loopEndBeat: 32,
  metronomeEnabled: false,
  countInEnabled: true,
  lowLatencyMode: false,
  monoCheck: false,
  snap: '1/4',
  zoomPxPerBeat: 34,
  tapTimestamps: [],
  showTempoTrack: false,

  selectedTrackId: 'trk_vox_lead',
  selectedRegionId: 'reg_vox_hook',
  activeEditorTab: 'desk',
  drawerOpen: true,
  drawerHeightPx: 366,
  inspectorOpen: true,

  tracks: createInitialTracks(),
  regions: createInitialRegions(),
  sourceBeats: DEFAULT_SOURCE_BEATS,
  referenceTrack: DEFAULT_REFERENCE_TRACK,
  audioSettings: DEFAULT_AUDIO_SETTINGS,
  midiRouting: {
    activeTrackId: 'trk_midi_pad',
    channelFilter: 0,
    transposeSemitones: 0,
    velocityBias: 0,
    midiThru: true,
    sustainDown: false,
    activeNotes: [],
    lastEvent: null,
  },
  externalPlugins: DEFAULT_EXTERNAL_PLUGINS,
  lastPluginScanAt: '2026-12-06 09:05',

  openPluginWindows: [],
  youtubeModalOpen: false,
  exportModalOpen: false,
  audioSettingsModalOpen: false,
  pluginManagerModalOpen: false,
  bundleModalOpen: false,
  bpmModal: {
    open: false,
    regionId: null,
    regionName: '',
    detectedBpm: 142,
    halfTimeBpm: 71,
    doubleTimeBpm: 284,
    selectedMultiplier: 1,
    confidence: 0.95,
    onsetCount: 64,
  },
  toastMessage: null,

  togglePlay: () => {
    const next = !get().isPlaying;
    set({ isPlaying: next, isRecording: next ? get().isRecording : false });
    engineBridge.sendTransport(next ? 'play' : 'stop');
  },

  stop: () => {
    const wasPlaying = get().isPlaying;
    set({ isPlaying: false, isRecording: false });
    engineBridge.sendTransport('stop');
    if (!wasPlaying) {
      engineBridge.setPlayheadBeats(0);
    }
  },

  rewind: () => {
    engineBridge.setPlayheadBeats(0);
    engineBridge.sendTransport('rewind');
  },

  toggleRecord: () => {
    const next = !get().isRecording;
    const state = get();
    if (next) {
      set({ isRecording: true, isPlaying: true });
      engineBridge.sendTransport('record_on');
      state.showToast('Recording armed track to 24-bit/48kHz WAV stream');
    } else {
      // Commit a realistic recorded vocal take into the selected armed track's Take Folder
      const armed = state.tracks.find((t) => t.recordArm && t.kind === 'audio');
      if (armed) {
        const takeRegion = state.regions.find((r) => r.trackId === armed.id && r.takeFolder);
        if (takeRegion && takeRegion.takeFolder) {
          const takeNum = takeRegion.takeFolder.takes.length + 1;
          const synth = generateDeterministicPeaks(220, 500 + takeNum * 37, 'vocal');
          const newTake = {
            id: `take_${Date.now()}`,
            name: `Take ${takeNum} — Live Pass`,
            recordedAt: new Date().toTimeString().slice(0, 5),
            color: TRACK_COLOR_PALETTE[takeNum % TRACK_COLOR_PALETTE.length],
            peaks: synth.peaks,
            transients: synth.transients.map((t) => Math.round(t * takeRegion.durationBeats * 100) / 100),
          };
          set((s) => ({
            isRecording: false,
            regions: s.regions.map((r) =>
              r.id === takeRegion.id && r.takeFolder
                ? {
                    ...r,
                    name: `${armed.name.split('—')[0].trim()} — Comp A (${takeNum} Takes)`,
                    takeFolder: {
                      ...r.takeFolder,
                      takes: [...r.takeFolder.takes, newTake],
                    },
                  }
                : r,
            ),
          }));
          state.showToast(`Captured ${newTake.name} into Take Folder`);
        } else {
          set({ isRecording: false });
        }
      } else {
        set({ isRecording: false });
      }
      engineBridge.sendTransport('record_off');
    }
  },

  seekToBeat: (beat) => {
    engineBridge.setPlayheadBeats(clamp(beat, 0, get().totalBars * get().timeSigNum));
  },

  setBpm: (bpm) => {
    const clean = Math.round(clamp(bpm, 40, 260) * 10) / 10;
    set({ bpm: clean });
    engineBridge.sendTransport('bpm', clean);
  },

  tapTempo: () => {
    const now = Date.now();
    const prev = get().tapTimestamps.filter((t) => now - t < 2400);
    const next = [...prev, now];
    const computed = calculateTapTempo(next);
    if (computed !== null) {
      set({ tapTimestamps: next, bpm: computed });
      engineBridge.sendTransport('bpm', computed);
    } else {
      set({ tapTimestamps: next });
    }
  },

  setTimeSignature: (num, den) => set({ timeSigNum: num, timeSigDen: den }),

  setProjectKey: (keyRoot, keyScale) => set({ keyRoot, keyScale }),

  toggleLoop: () => {
    const next = !get().loopEnabled;
    set({ loopEnabled: next });
    engineBridge.sendLoop(next, get().loopStartBeat, get().loopEndBeat);
  },

  setLoopRange: (startBeat, endBeat) => {
    const s = Math.max(0, startBeat);
    const e = Math.max(s + 2, endBeat);
    set({ loopStartBeat: s, loopEndBeat: e });
    engineBridge.sendLoop(get().loopEnabled, s, e);
  },

  toggleMetronome: () => {
    const next = !get().metronomeEnabled;
    set({ metronomeEnabled: next });
    engineBridge.sendTransport('metronome', next ? 1 : 0);
  },

  toggleCountIn: () => set((s) => ({ countInEnabled: !s.countInEnabled })),

  toggleLowLatency: () => {
    const next = !get().lowLatencyMode;
    set({ lowLatencyMode: next });
    engineBridge.sendTransport('low_latency', next ? 1 : 0);
    get().showToast(next ? 'Low-Latency Mode ON — lookahead plugins bypassed' : 'Low-Latency Mode OFF');
  },

  toggleMonoCheck: () => {
    const next = !get().monoCheck;
    set({ monoCheck: next });
    engineBridge.sendTransport('mono_check', next ? 1 : 0);
  },

  toggleReferenceAB: () => {
    const ref = get().referenceTrack;
    if (!ref.loaded) return;
    const nextB = !ref.activeB;
    set({ referenceTrack: { ...ref, activeB: nextB } });
    engineBridge.sendReferenceAB(nextB, ref.autoLoudnessMatch ? ref.gainOffsetDb : 0);
  },

  toggleReferenceAutoMatch: () => {
    const ref = get().referenceTrack;
    const next = !ref.autoLoudnessMatch;
    const gainOffsetDb = Math.round((ref.mixIntegratedLufs - ref.integratedLufs) * 10) / 10;
    set({ referenceTrack: { ...ref, autoLoudnessMatch: next, gainOffsetDb } });
    engineBridge.sendReferenceAB(ref.activeB, next ? gainOffsetDb : 0);
  },

  loadReferenceTrack: (name, lufs) => {
    const cur = get().referenceTrack;
    const gainOffsetDb = Math.round((cur.mixIntegratedLufs - lufs) * 10) / 10;
    set({
      referenceTrack: {
        ...cur,
        loaded: true,
        name,
        filePath: `audio/${name.toLowerCase().replace(/[^a-z0-9.]+/g, '_')}`,
        integratedLufs: lufs,
        gainOffsetDb,
      },
    });
    get().showToast(`Loaded reference track: ${name} (${lufs.toFixed(1)} LUFS)`);
  },

  setSnap: (snap) => set({ snap }),
  setZoom: (pxPerBeat) => set({ zoomPxPerBeat: clamp(pxPerBeat, 16, 88) }),
  toggleTempoTrack: () => set((s) => ({ showTempoTrack: !s.showTempoTrack })),

  selectTrack: (trackId) => {
    const state = get();
    const track = state.tracks.find((t) => t.id === trackId);
    const firstRegion = state.regions.find((r) => r.trackId === trackId);
    const nextRouting =
      track && track.kind === 'midi'
        ? { ...state.midiRouting, activeTrackId: track.id }
        : state.midiRouting;
    set((s) => ({
      selectedTrackId: trackId,
      selectedRegionId: firstRegion ? firstRegion.id : s.selectedRegionId,
      midiRouting: nextRouting,
    }));
    if (track && track.kind === 'midi') {
      void engineBridge.setMidiRouting({
        activeTrackIndex: track.index,
        channelFilter: nextRouting.channelFilter,
        transposeSemitones: nextRouting.transposeSemitones,
        velocityBias: nextRouting.velocityBias,
        midiThru: nextRouting.midiThru,
      });
    }
  },

  selectRegion: (regionId) => {
    if (!regionId) {
      set({ selectedRegionId: null });
      return;
    }
    const state = get();
    const r = state.regions.find((item) => item.id === regionId);
    const track = r ? state.tracks.find((t) => t.id === r.trackId) : null;
    const nextRouting =
      track && track.kind === 'midi'
        ? { ...state.midiRouting, activeTrackId: track.id }
        : state.midiRouting;
    set({
      selectedRegionId: regionId,
      selectedTrackId: r ? r.trackId : state.selectedTrackId,
      midiRouting: nextRouting,
    });
    if (track && track.kind === 'midi') {
      void engineBridge.setMidiRouting({
        activeTrackIndex: track.index,
        channelFilter: nextRouting.channelFilter,
        transposeSemitones: nextRouting.transposeSemitones,
        velocityBias: nextRouting.velocityBias,
        midiThru: nextRouting.midiThru,
      });
    }
  },

  setActiveEditorTab: (tab) => set({ activeEditorTab: tab, drawerOpen: true }),
  setDrawerOpen: (open) => set({ drawerOpen: open }),
  setDrawerHeight: (px) => set({ drawerHeightPx: clamp(px, 220, 520) }),
  setInspectorOpen: (open) => set({ inspectorOpen: open }),

  addTrack: (kind) => {
    const state = get();
    const nonMaster = state.tracks.filter((t) => t.kind !== 'master');
    const master = state.tracks.find((t) => t.kind === 'master')!;
    const count = nonMaster.filter((t) => t.kind === kind).length + 1;
    const id = `trk_${kind}_${Date.now()}`;
    const color = TRACK_COLOR_PALETTE[(nonMaster.length + 1) % TRACK_COLOR_PALETTE.length];
    const labelMap: Record<Exclude<TrackKind, 'master'>, string> = {
      audio: `Audio ${count}`,
      midi: `Instrument ${count}`,
      aux: `Aux Bus ${count}`,
      vca: `VCA Master ${count}`,
    };
    const newTrack: Track = {
      id,
      index: nonMaster.length,
      name: labelMap[kind],
      kind,
      color,
      inputSource:
        kind === 'audio'
          ? 'ASIO In 1-2'
          : kind === 'midi'
            ? 'All MIDI Inputs'
            : kind === 'aux'
              ? `Bus ${count * 2 + 1}-${count * 2 + 2}`
              : 'Group B',
      outputBusId: 'master',
      trimDb: 0,
      faderDb: kind === 'aux' ? -4 : 0,
      pan: 0,
      mute: false,
      solo: false,
      soloSafe: kind === 'aux',
      recordArm: false,
      inputMonitor: false,
      phaseInvert: false,
      groupId: null,
      vcaTargetGroup: kind === 'vca' ? 'B' : undefined,
      automationMode: 'Read',
      showAutomation: false,
      automationLanes: [
        { param: 'volume', visible: true, points: [{ id: `ap_${id}_1`, beat: 0, value: 0.78 }, { id: `ap_${id}_2`, beat: 32, value: 0.78 }] },
      ],
      inserts: kind === 'audio' ? [createStockPlugin('sculpt-eq')] : [],
      sends: [],
      heightPx: kind === 'audio' || kind === 'midi' ? 84 : 68,
    };
    const nextTracks = [...nonMaster, newTrack, { ...master, index: nonMaster.length + 1 }];
    const openDesk = kind === 'aux' || kind === 'vca';
    set((s) => ({
      tracks: nextTracks,
      selectedTrackId: id,
      ...(openDesk ? { activeEditorTab: 'desk' as const, drawerOpen: true } : {}),
      ...(kind === 'midi' ? { midiRouting: { ...s.midiRouting, activeTrackId: id } } : {}),
    }));
    if (kind === 'midi') {
      const r = get().midiRouting;
      void engineBridge.setMidiRouting({
        activeTrackIndex: newTrack.index,
        channelFilter: r.channelFilter,
        transposeSemitones: r.transposeSemitones,
        velocityBias: r.velocityBias,
        midiThru: r.midiThru,
      });
    }
    state.showToast(
      openDesk
        ? `Added ${newTrack.name} — opened in The Desk`
        : `Added ${newTrack.name} — double-click lane to add a clip`,
    );
  },

  deleteTrack: (trackId) => {
    if (trackId === 'master') return;
    const state = get();
    const target = state.tracks.find((t) => t.id === trackId);
    if (!target) return;
    if (target.kind === 'audio' || target.kind === 'midi') {
      const arrangeCount = state.tracks.filter((t) => t.kind === 'audio' || t.kind === 'midi').length;
      if (arrangeCount <= 1) {
        state.showToast('At least one arrange track must remain in the session');
        return;
      }
    }
    set((s) => {
      const remaining = s.tracks
        .filter((t) => t.id !== trackId)
        .map((t, idx) => ({ ...t, index: idx }));
      const remainingRegions = s.regions.filter((r) => r.trackId !== trackId);
      const selectedStillValid = remainingRegions.some((r) => r.id === s.selectedRegionId);
      return {
        tracks: remaining,
        regions: remainingRegions,
        selectedTrackId: s.selectedTrackId === trackId ? remaining[0]?.id ?? 'master' : s.selectedTrackId,
        selectedRegionId: selectedStillValid ? s.selectedRegionId : remainingRegions[0]?.id ?? null,
        openPluginWindows: s.openPluginWindows.filter((w) => w.trackId !== trackId),
      };
    });
    state.showToast(`Removed track "${target.name}"`);
  },

  updateTrack: (trackId, patch) => {
    set((s) => {
      const nextTracks = s.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const updated = { ...t, ...patch };
        engineBridge.sendTrackChannel(updated);
        return updated;
      });
      return { tracks: nextTracks };
    });
  },

  setTrackFaderLinked: (trackId, faderDb) => {
    const clean = clamp(Math.round(faderDb * 10) / 10, -72, 6);
    const target = get().tracks.find((t) => t.id === trackId);
    if (!target) return;
    const delta = clean - target.faderDb;
    set((s) => ({
      tracks: s.tracks.map((t) => {
        if (t.id === trackId) {
          const updated = { ...t, faderDb: clean };
          engineBridge.sendTrackChannel(updated);
          return updated;
        }
        if (target.groupId && t.groupId === target.groupId && t.kind === target.kind) {
          const updated = { ...t, faderDb: clamp(Math.round((t.faderDb + delta) * 10) / 10, -72, 6) };
          engineBridge.sendTrackChannel(updated);
          return updated;
        }
        return t;
      }),
    }));
  },

  toggleTrackMuteLinked: (trackId) => {
    const target = get().tracks.find((t) => t.id === trackId);
    if (!target) return;
    const nextMute = !target.mute;
    set((s) => ({
      tracks: s.tracks.map((t) => {
        if (t.id === trackId || (target.groupId && t.groupId === target.groupId)) {
          const updated = { ...t, mute: nextMute };
          engineBridge.sendTrackChannel(updated);
          return updated;
        }
        return t;
      }),
    }));
  },

  toggleTrackSolo: (trackId) => {
    set((s) => ({
      tracks: s.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const updated = { ...t, solo: !t.solo };
        engineBridge.sendTrackChannel(updated);
        return updated;
      }),
    }));
  },

  setTrackAutomationMode: (trackId, automationMode) =>
    get().updateTrack(trackId, { automationMode }),

  toggleTrackAutomationVisible: (trackId) => {
    const t = get().tracks.find((item) => item.id === trackId);
    if (!t) return;
    get().updateTrack(trackId, { showAutomation: !t.showAutomation });
  },

  upsertAutomationPoint: (trackId, beat, value) => {
    const cleanBeat = Math.round(clamp(beat, 0, 64) * 4) / 4;
    const cleanVal = clamp(Math.round(value * 100) / 100, 0, 1);
    set((s) => ({
      tracks: s.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const lane = t.automationLanes[0] ?? { param: 'volume' as const, visible: true, points: [] };
        const existingIdx = lane.points.findIndex((p) => Math.abs(p.beat - cleanBeat) < 0.35);
        const nextPoints =
          existingIdx >= 0
            ? lane.points.map((p, i) => (i === existingIdx ? { ...p, value: cleanVal } : p))
            : [...lane.points, { id: `ap_${Date.now()}_${Math.random()}`, beat: cleanBeat, value: cleanVal }].sort(
                (a, b) => a.beat - b.beat,
              );
        return {
          ...t,
          automationLanes: [{ ...lane, points: nextPoints }, ...t.automationLanes.slice(1)],
        };
      }),
    }));
  },

  removeAutomationPoint: (trackId, pointId) => {
    set((s) => ({
      tracks: s.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const lane = t.automationLanes[0];
        if (!lane || lane.points.length <= 2) return t;
        return {
          ...t,
          automationLanes: [
            { ...lane, points: lane.points.filter((p) => p.id !== pointId) },
            ...t.automationLanes.slice(1),
          ],
        };
      }),
    }));
  },

  addSend: (trackId, targetBusId) => {
    set((s) => ({
      tracks: s.tracks.map((t) =>
        t.id === trackId
          ? {
              ...t,
              sends: [
                ...t.sends,
                { id: `snd_${Date.now()}`, targetBusId, levelDb: -12, preFader: false, enabled: true },
              ],
            }
          : t,
      ),
    }));
  },

  updateSend: (trackId, sendId, patch) => {
    set((s) => ({
      tracks: s.tracks.map((t) =>
        t.id === trackId
          ? { ...t, sends: t.sends.map((snd) => (snd.id === sendId ? { ...snd, ...patch } : snd)) }
          : t,
      ),
    }));
  },

  removeSend: (trackId, sendId) => {
    set((s) => ({
      tracks: s.tracks.map((t) =>
        t.id === trackId ? { ...t, sends: t.sends.filter((snd) => snd.id !== sendId) } : t,
      ),
    }));
  },

  addStockPlugin: (trackId, kind) => {
    const inst = createStockPlugin(kind);
    set((s) => ({
      tracks: s.tracks.map((t) => (t.id === trackId ? { ...t, inserts: [...t.inserts, inst] } : t)),
      openPluginWindows: [...s.openPluginWindows.slice(-1), { trackId, pluginId: inst.id }],
    }));
  },

  addExternalPlugin: (trackId, plugin) => {
    const inst: PluginInstance = {
      id: `ext_${plugin.id}_${Date.now()}`,
      kind: 'external',
      name: plugin.name,
      vendor: plugin.vendor,
      externalFormat: plugin.format,
      externalPath: plugin.path,
      sandboxed: plugin.sandboxed,
      stateChunkB64: btoa(`MONOLITH_STATE::${plugin.format}::${plugin.name}::v${plugin.version}`),
      bypass: false,
      mode: 'Stereo',
      sidechainSourceId: null,
      params: { mixPct: 100, outputDb: 0, macro1: 50, macro2: 38 },
    };
    set((s) => ({
      tracks: s.tracks.map((t) => (t.id === trackId ? { ...t, inserts: [...t.inserts, inst] } : t)),
    }));
    get().showToast(`Inserted ${plugin.name} (${plugin.format}${plugin.sandboxed ? ' · Sandboxed' : ''})`);
  },

  removePlugin: (trackId, pluginId) => {
    set((s) => ({
      tracks: s.tracks.map((t) =>
        t.id === trackId ? { ...t, inserts: t.inserts.filter((p) => p.id !== pluginId) } : t,
      ),
      openPluginWindows: s.openPluginWindows.filter((w) => w.pluginId !== pluginId),
    }));
  },

  togglePluginBypass: (trackId, pluginId) => {
    set((s) => ({
      tracks: s.tracks.map((t) =>
        t.id === trackId
          ? { ...t, inserts: t.inserts.map((p) => (p.id === pluginId ? { ...p, bypass: !p.bypass } : p)) }
          : t,
      ),
    }));
  },

  setPluginMode: (trackId, pluginId, mode) => {
    const trk = get().tracks.find((t) => t.id === trackId);
    const slot = trk?.inserts.findIndex((p) => p.id === pluginId) ?? -1;
    if (trk && slot >= 0) {
      engineBridge.sendPluginMode(trk.index, slot, mode);
    }
    set((s) => ({
      tracks: s.tracks.map((t) =>
        t.id === trackId
          ? { ...t, inserts: t.inserts.map((p) => (p.id === pluginId ? { ...p, mode } : p)) }
          : t,
      ),
    }));
  },

  setPluginSidechain: (trackId, pluginId, sidechainSourceId) => {
    set((s) => ({
      tracks: s.tracks.map((t) =>
        t.id === trackId
          ? { ...t, inserts: t.inserts.map((p) => (p.id === pluginId ? { ...p, sidechainSourceId } : p)) }
          : t,
      ),
    }));
  },

  setPluginParam: (trackId, pluginId, key, value) => {
    const trk = get().tracks.find((t) => t.id === trackId);
    const slot = trk?.inserts.findIndex((p) => p.id === pluginId) ?? -1;
    if (trk && slot >= 0 && typeof value === 'number') {
      engineBridge.sendPluginParam(trk.index, slot, 0, value);
    }
    set((s) => ({
      tracks: s.tracks.map((t) =>
        t.id === trackId
          ? {
              ...t,
              inserts: t.inserts.map((p) =>
                p.id === pluginId ? { ...p, params: { ...p.params, [key]: value } } : p,
              ),
            }
          : t,
      ),
    }));
  },

  updateEqBand: (trackId, pluginId, bandId, patch) => {
    set((s) => ({
      tracks: s.tracks.map((t) =>
        t.id === trackId
          ? {
              ...t,
              inserts: t.inserts.map((p) =>
                p.id === pluginId && p.eqBands
                  ? {
                      ...p,
                      eqBands: p.eqBands.map((b) => (b.id === bandId ? { ...b, ...patch } : b)),
                    }
                  : p,
              ),
            }
          : t,
      ),
    }));
  },

  reorderPlugins: (trackId, fromIndex, toIndex) => {
    if (fromIndex === toIndex) return;
    set((s) => ({
      tracks: s.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const list = [...t.inserts];
        if (fromIndex < 0 || fromIndex >= list.length || toIndex < 0 || toIndex >= list.length) return t;
        const [moved] = list.splice(fromIndex, 1);
        list.splice(toIndex, 0, moved);
        return { ...t, inserts: list };
      }),
    }));
  },

  openPluginWindow: (trackId, pluginId) => {
    set((s) => {
      const exists = s.openPluginWindows.some((w) => w.pluginId === pluginId);
      if (exists) {
        return {
          openPluginWindows: [
            ...s.openPluginWindows.filter((w) => w.pluginId !== pluginId),
            { trackId, pluginId },
          ],
        };
      }
      return { openPluginWindows: [...s.openPluginWindows.slice(-2), { trackId, pluginId }] };
    });
  },

  closePluginWindow: (pluginId) => {
    set((s) => ({
      openPluginWindows: s.openPluginWindows.filter((w) => w.pluginId !== pluginId),
    }));
  },

  toggleExternalPluginSandbox: (pluginId) => {
    set((s) => ({
      externalPlugins: s.externalPlugins.map((p) =>
        p.id === pluginId ? { ...p, sandboxed: !p.sandboxed } : p,
      ),
    }));
  },

  scanExternalPlugins: (customPath) => {
    const trimmed = customPath?.trim();
    const stamp = new Date().toISOString().replace('T', ' ').slice(0, 16);
    if (trimmed) {
      const filename = trimmed.split(/[\\/]/).pop() || 'CustomPlugin.vst3';
      const isClap = filename.toLowerCase().endsWith('.clap');
      const stem = filename.replace(/\.(vst3|clap)$/i, '');
      const added: DiscoveredExternalPlugin = {
        id: `custom_${Date.now()}`,
        name: stem,
        vendor: 'User Scan',
        format: isClap ? 'CLAP' : 'VST3',
        category: 'Dynamics',
        path: trimmed,
        sandboxed: true,
        hasNativeGui: true,
        version: '1.0.0',
      };
      set((s) => ({
        externalPlugins: [added, ...s.externalPlugins],
        lastPluginScanAt: stamp,
      }));
      get().showToast(`Discovered ${added.name} (${added.format}) in sandbox`);
    } else {
      set({ lastPluginScanAt: stamp });
      get().showToast(`Scanned VST3 & CLAP directories — ${get().externalPlugins.length} verified`);
    }
  },

  createRegionOnTrack: (trackId, preferredStartBeat) => {
    const state = get();
    const track = state.tracks.find((t) => t.id === trackId);
    if (!track || (track.kind !== 'audio' && track.kind !== 'midi')) return;
    const siblings = state.regions.filter((r) => r.trackId === trackId);
    const defaultDur = track.kind === 'midi' ? 8 : 8;
    const startBeat = findNonOverlappingStartBeat(siblings, defaultDur, Math.max(0, preferredStartBeat));
    const endBeat = startBeat + defaultDur;
    const neededBars = Math.max(state.totalBars, Math.ceil((endBeat + 4) / state.timeSigNum));
    const id = `reg_${track.kind}_${Date.now()}`;
    const clipIndex = siblings.length + 1;

    const newRegion: TimelineRegion =
      track.kind === 'midi'
        ? {
            id,
            trackId,
            name: `${track.name} — Pattern ${clipIndex}`,
            kind: 'midi',
            startBeat,
            durationBeats: defaultDur,
            offsetBeats: 0,
            clipGainDb: 0,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            fadeInCurve: 0,
            fadeOutCurve: 0,
            crossfadeOutBeats: 0,
            color: track.color,
            muted: false,
            midiNotes: [
              { id: `mn_${id}_1`, pitch: 60, startBeat: 0, durationBeats: 1.5, velocity: 92 },
              { id: `mn_${id}_2`, pitch: 63, startBeat: 2, durationBeats: 1.5, velocity: 84 },
              { id: `mn_${id}_3`, pitch: 67, startBeat: 4, durationBeats: 1.5, velocity: 96 },
              { id: `mn_${id}_4`, pitch: 65, startBeat: 6, durationBeats: 1.5, velocity: 88 },
            ],
          }
        : (() => {
            const synth = generateDeterministicPeaks(140, Date.now() % 997, 'vocal');
            return {
              id,
              trackId,
              name: `${track.name} — Clip ${clipIndex}.wav`,
              kind: 'audio',
              startBeat,
              durationBeats: defaultDur,
              offsetBeats: 0,
              clipGainDb: 0,
              fadeInBeats: 0.15,
              fadeOutBeats: 0.25,
              fadeInCurve: 0,
              fadeOutCurve: 0,
              crossfadeOutBeats: 0,
              color: track.color,
              muted: false,
              wavPath: `audio/${id}.wav`,
              peakCachePath: `peaks/${id}.peak`,
              bwfOriginSample: Math.round((startBeat / state.bpm) * 60 * 48000),
              peaks: synth.peaks,
              transients: synth.transients.map((t) => Math.round(t * defaultDur * 100) / 100),
            };
          })();

    set((s) => ({
      regions: [...s.regions, newRegion],
      selectedTrackId: trackId,
      selectedRegionId: id,
      totalBars: neededBars,
    }));
    state.showToast(`Created ${track.kind === 'midi' ? 'MIDI' : 'Audio'} region "${newRegion.name}"`);
  },

  updateRegion: (regionId, patch) => {
    set((s) => ({
      regions: s.regions.map((r) => (r.id === regionId ? { ...r, ...patch } : r)),
    }));
  },

  moveRegion: (regionId, newStartBeat) => {
    const state = get();
    const target = state.regions.find((r) => r.id === regionId);
    if (!target) return;
    const siblings = state.regions.filter((r) => r.trackId === target.trackId);
    const resolvedStart = resolveNonOverlappingMove(target, newStartBeat, siblings);
    const neededBars = Math.max(
      state.totalBars,
      Math.ceil((resolvedStart + target.durationBeats + 2) / state.timeSigNum),
    );
    set((s) => ({
      regions: s.regions.map((r) => (r.id === regionId ? { ...r, startBeat: resolvedStart } : r)),
      totalBars: neededBars,
    }));
  },

  trimRegionEdge: (regionId, edge, desiredBeat) => {
    const state = get();
    const target = state.regions.find((r) => r.id === regionId);
    if (!target) return;
    const siblings = state.regions.filter((r) => r.trackId === target.trackId);
    const resolved = resolveNonOverlappingTrim(target, edge, desiredBeat, siblings, 0.5);
    const shift = resolved.startBeat - target.startBeat;
    const neededBars = Math.max(
      state.totalBars,
      Math.ceil((resolved.startBeat + resolved.durationBeats + 2) / state.timeSigNum),
    );
    set((s) => ({
      regions: s.regions.map((r) =>
        r.id === regionId
          ? {
              ...r,
              startBeat: resolved.startBeat,
              durationBeats: resolved.durationBeats,
              offsetBeats: edge === 'left' ? Math.max(0, Math.round((r.offsetBeats + shift) * 100) / 100) : r.offsetBeats,
            }
          : r,
      ),
      totalBars: neededBars,
    }));
  },

  splitRegionAtBeat: (regionId, splitBeat) => {
    const target = get().regions.find((r) => r.id === regionId);
    if (!target) return;
    const effectiveSplit = resolveSmartSplitBeat(target, splitBeat, 0.25);
    if (effectiveSplit === null) {
      get().showToast('Region is too short to split');
      return;
    }
    const rel = Math.round((effectiveSplit - target.startBeat) * 100) / 100;
    const splitFrac = rel / target.durationBeats;
    const leftPeaks = target.peaks ? target.peaks.slice(0, Math.max(4, Math.floor(target.peaks.length * splitFrac))) : undefined;
    const rightPeaks = target.peaks ? target.peaks.slice(Math.floor(target.peaks.length * splitFrac)) : undefined;

    const left: TimelineRegion = {
      ...target,
      durationBeats: rel,
      fadeOutBeats: Math.min(target.fadeOutBeats, 0.15),
      crossfadeOutBeats: 0.25,
      peaks: leftPeaks,
      takeFolder: undefined,
      midiNotes: target.midiNotes
        ?.filter((n) => n.startBeat < rel)
        .map((n) => ({ ...n, durationBeats: Math.min(n.durationBeats, rel - n.startBeat) })),
    };

    const rightId = `${target.id}_r_${Date.now()}`;
    const right: TimelineRegion = {
      ...target,
      id: rightId,
      name: `${target.name} (2)`,
      startBeat: effectiveSplit,
      durationBeats: Math.round((target.durationBeats - rel) * 100) / 100,
      offsetBeats: Math.round((target.offsetBeats + rel) * 100) / 100,
      fadeInBeats: 0.15,
      peaks: rightPeaks,
      takeFolder: undefined,
      midiNotes: target.midiNotes
        ?.filter((n) => n.startBeat >= rel)
        .map((n) => ({ ...n, id: `${n.id}_s`, startBeat: n.startBeat - rel })),
    };

    set((s) => ({
      regions: s.regions.flatMap((r) => (r.id === regionId ? [left, right] : [r])),
      selectedRegionId: rightId,
    }));
    get().showToast(`Split "${target.name}" with equal-power crossfade`);
  },

  duplicateRegion: (regionId) => {
    const state = get();
    const target = state.regions.find((r) => r.id === regionId);
    if (!target) return;
    const siblings = state.regions.filter((r) => r.trackId === target.trackId);
    const preferredStart = target.startBeat + target.durationBeats;
    const cleanStart = findNonOverlappingStartBeat(siblings, target.durationBeats, preferredStart);
    const neededBars = Math.max(
      state.totalBars,
      Math.ceil((cleanStart + target.durationBeats + 2) / state.timeSigNum),
    );
    const copyId = `${target.id}_dup_${Date.now()}`;
    const copy: TimelineRegion = {
      ...target,
      id: copyId,
      startBeat: cleanStart,
      name: `${target.name} Copy`,
      midiNotes: target.midiNotes?.map((n) => ({ ...n, id: `${n.id}_c_${Math.random().toString(36).slice(2, 6)}` })),
    };
    set((s) => ({
      regions: [...s.regions, copy],
      selectedRegionId: copyId,
      totalBars: neededBars,
    }));
    const barNum = Math.floor(cleanStart / state.timeSigNum) + 1;
    state.showToast(`Duplicated "${target.name}" at Bar ${barNum}`);
  },

  deleteRegion: (regionId) => {
    const state = get();
    const target = state.regions.find((r) => r.id === regionId);
    if (!target) return;
    set((s) => {
      const remaining = s.regions.filter((r) => r.id !== regionId);
      const nextOnSameTrack = remaining.find((r) => r.trackId === target.trackId);
      return {
        regions: remaining,
        selectedRegionId:
          s.selectedRegionId === regionId ? (nextOnSameTrack?.id ?? null) : s.selectedRegionId,
      };
    });
    state.showToast(`Deleted region "${target.name}"`);
  },

  applyStripSilence: (regionId, thresholdDb) => {
    const r = get().regions.find((item) => item.id === regionId);
    if (!r || !r.peaks) return;
    const phrases = computeStripSilenceSegments(r.peaks, r.durationBeats, thresholdDb, 0.5);
    if (phrases.length === 0) {
      get().showToast('No audio above threshold — lower the Strip Silence threshold');
      return;
    }
    const threshLin = Math.pow(10, thresholdDb / 20);
    const cleanedPeaks = r.peaks.map((v) => (v < threshLin ? 0.008 : v));
    set((s) => ({
      regions: s.regions.map((item) =>
        item.id === regionId
          ? { ...item, stripSilenceThresholdDb: thresholdDb, peaks: cleanedPeaks }
          : item,
      ),
    }));
    get().showToast(`Strip Silence isolated ${phrases.length} vocal phrases (${thresholdDb} dB gate)`);
  },

  setCompSegmentTake: (regionId, segmentId, takeId) => {
    set((s) => ({
      regions: s.regions.map((r) => {
        if (r.id !== regionId || !r.takeFolder) return r;
        const segments = r.takeFolder.segments.map((seg) =>
          seg.id === segmentId ? { ...seg, takeId } : seg,
        );
        const compositePeaks = buildCompositePeaks(r.durationBeats, r.takeFolder.takes, segments);
        return {
          ...r,
          peaks: compositePeaks,
          takeFolder: { ...r.takeFolder, segments },
        };
      }),
    }));
  },

  swipeCompRange: (regionId, takeId, startBeat, endBeat) => {
    const lo = Math.max(0, Math.min(startBeat, endBeat));
    const hi = Math.max(lo + 0.5, Math.max(startBeat, endBeat));
    set((s) => ({
      regions: s.regions.map((r) => {
        if (r.id !== regionId || !r.takeFolder) return r;
        const clampedHi = Math.min(r.durationBeats, hi);
        const nextSegs = r.takeFolder.segments.flatMap((seg) => {
          if (seg.endBeat <= lo || seg.startBeat >= clampedHi) return [seg];
          const out = [];
          if (seg.startBeat < lo) {
            out.push({ ...seg, id: `${seg.id}_l`, endBeat: lo });
          }
          if (seg.endBeat > clampedHi) {
            out.push({ ...seg, id: `${seg.id}_r`, startBeat: clampedHi });
          }
          return out;
        });
        nextSegs.push({ id: `cs_${Date.now()}`, startBeat: lo, endBeat: clampedHi, takeId });
        nextSegs.sort((a, b) => a.startBeat - b.startBeat);
        const compositePeaks = buildCompositePeaks(r.durationBeats, r.takeFolder.takes, nextSegs);
        return {
          ...r,
          peaks: compositePeaks,
          takeFolder: { ...r.takeFolder, segments: nextSegs },
        };
      }),
    }));
  },

  toggleTakeFolderExpanded: (regionId) => {
    set((s) => ({
      regions: s.regions.map((r) =>
        r.id === regionId && r.takeFolder
          ? { ...r, takeFolder: { ...r.takeFolder, expanded: !r.takeFolder.expanded } }
          : r,
      ),
    }));
  },

  addMidiNote: (regionId, note) => {
    const newNote: MidiNote = { ...note, id: `mn_${Date.now()}_${Math.random().toString(36).slice(2, 6)}` };
    set((s) => ({
      regions: s.regions.map((r) =>
        r.id === regionId && r.kind === 'midi'
          ? { ...r, midiNotes: [...(r.midiNotes ?? []), newNote] }
          : r,
      ),
    }));
  },

  deleteMidiNote: (regionId, noteId) => {
    set((s) => ({
      regions: s.regions.map((r) =>
        r.id === regionId && r.kind === 'midi'
          ? { ...r, midiNotes: (r.midiNotes ?? []).filter((n) => n.id !== noteId) }
          : r,
      ),
    }));
  },

  updateMidiNote: (regionId, noteId, patch) => {
    set((s) => ({
      regions: s.regions.map((r) =>
        r.id === regionId && r.kind === 'midi'
          ? {
              ...r,
              midiNotes: (r.midiNotes ?? []).map((n) => (n.id === noteId ? { ...n, ...patch } : n)),
            }
          : r,
      ),
    }));
  },

  updateMidiNotesBatch: (regionId, notes) => {
    set((s) => ({
      regions: s.regions.map((r) =>
        r.id === regionId && r.kind === 'midi' ? { ...r, midiNotes: notes } : r,
      ),
    }));
  },

  applyMidiVelocityCurvePreset: (regionId, preset, selectedIds) => {
    set((s) => ({
      regions: s.regions.map((r) =>
        r.id === regionId && r.kind === 'midi' && r.midiNotes
          ? { ...r, midiNotes: applyVelocityPreset(r.midiNotes, preset, selectedIds) }
          : r,
      ),
    }));
    const labels: Record<typeof preset, string> = {
      crescendo: 'Applied Crescendo velocity curve',
      decrescendo: 'Applied Decrescendo velocity curve',
      accent: 'Applied Downbeat Accent velocity pattern',
      compress: 'Compressed note velocity dynamics (50%)',
    };
    get().showToast(labels[preset]);
  },

  quantizeRegionMidi: (regionId, gridBeats) => {
    set((s) => ({
      regions: s.regions.map((r) =>
        r.id === regionId && r.midiNotes
          ? { ...r, midiNotes: applyMidiQuantize(r.midiNotes, gridBeats, 1) }
          : r,
      ),
    }));
    get().showToast(`Quantized MIDI notes to ${gridBeats === 0.25 ? '1/16' : gridBeats === 0.5 ? '1/8' : '1/4'} grid`);
  },

  humanizeRegionMidi: (regionId) => {
    set((s) => ({
      regions: s.regions.map((r) =>
        r.id === regionId && r.midiNotes
          ? { ...r, midiNotes: applyMidiHumanize(r.midiNotes, 0.045, 11, Date.now() & 0xffff) }
          : r,
      ),
    }));
    get().showToast('Applied subtle timing & velocity humanize');
  },

  updateMidiRouting: (patch) => {
    const state = get();
    const next = { ...state.midiRouting, ...patch };
    const targetTrack =
      state.tracks.find((t) => t.id === next.activeTrackId) ??
      state.tracks.find((t) => t.kind === 'midi');
    set({ midiRouting: next });
    if (targetTrack) {
      void engineBridge.setMidiRouting({
        activeTrackIndex: targetTrack.index,
        channelFilter: next.channelFilter,
        transposeSemitones: next.transposeSemitones,
        velocityBias: next.velocityBias,
        midiThru: next.midiThru,
      });
    }
  },

  triggerVirtualMidiNote: (pitch, velocity, isNoteOn) => {
    const state = get();
    const targetTrack =
      state.tracks.find((t) => t.id === state.midiRouting.activeTrackId && t.kind === 'midi') ??
      state.tracks.find((t) => t.kind === 'midi');
    if (!targetTrack) return;
    const ch = state.midiRouting.channelFilter > 0 ? state.midiRouting.channelFilter - 1 : 0;
    const transposed = clamp(pitch + state.midiRouting.transposeSemitones, 0, 127);
    const shapedVel = clamp(velocity + state.midiRouting.velocityBias, 1, 127);
    const bytes = isNoteOn ? [0x90 | ch, transposed, shapedVel] : [0x80 | ch, transposed, 0];
    void engineBridge.sendVirtualMidi(bytes, targetTrack.index);
  },

  sendMidiPanic: () => {
    set((s) => ({
      midiRouting: {
        ...s.midiRouting,
        activeNotes: [],
        sustainDown: false,
      },
    }));
    void engineBridge.sendMidiPanic();
    get().showToast('MIDI Panic — All Notes Off sent to active instrument track');
  },

  handleIncomingMidiEvent: (evt) => {
    set((s) => {
      const activeSet = new Set(s.midiRouting.activeNotes);
      let sustainDown = s.midiRouting.sustainDown;
      if (evt.kind === 'note_on' && evt.note !== undefined) {
        activeSet.add(evt.note);
      } else if (evt.kind === 'note_off' && evt.note !== undefined) {
        activeSet.delete(evt.note);
      } else if (evt.kind === 'control_change' && evt.controller === 64) {
        sustainDown = (evt.value ?? 0) >= 64;
      }

      // If recording and the target MIDI track is record-armed, capture live incoming Note On into its region
      let nextRegions = s.regions;
      if (evt.kind === 'note_on' && evt.note !== undefined && s.isRecording) {
        const targetTrack = s.tracks.find((t) => t.id === evt.targetTrackId && t.kind === 'midi');
        if (targetTrack?.recordArm) {
          const playhead = engineBridge.getLatestFrame().playheadBeats;
          const targetRegion = s.regions.find((r) => r.trackId === targetTrack.id && r.kind === 'midi');
          if (targetRegion) {
            const relBeat = clamp(
              Math.round((playhead - targetRegion.startBeat) * 4) / 4,
              0,
              Math.max(0, targetRegion.durationBeats - 0.5),
            );
            const captured: MidiNote = {
              id: `mn_live_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
              pitch: evt.note,
              startBeat: relBeat,
              durationBeats: 0.5,
              velocity: clamp(evt.velocity ?? 100, 1, 127),
            };
            nextRegions = s.regions.map((r) =>
              r.id === targetRegion.id ? { ...r, midiNotes: [...(r.midiNotes ?? []), captured] } : r,
            );
          }
        }
      }

      return {
        regions: nextRegions,
        midiRouting: {
          ...s.midiRouting,
          sustainDown,
          activeNotes: Array.from(activeSet),
          lastEvent: evt,
        },
      };
    });
  },

  setYoutubeModalOpen: (open) => set({ youtubeModalOpen: open }),

  addImportedYouTubeBeat: (meta, syncTempo) => {
    const state = get();
    const nonMaster = state.tracks.filter((t) => t.kind !== 'master');
    const master = state.tracks.find((t) => t.kind === 'master')!;
    const trackId = `trk_yt_${Date.now()}`;
    const regionId = `reg_yt_${Date.now()}`;
    const seed = meta.videoTitle.split('').reduce((a, c) => a + c.charCodeAt(0), 77);
    const { peaks, transients } = generateDeterministicPeaks(320, seed, 'beat');

    const newTrack: Track = {
      id: trackId,
      index: nonMaster.length,
      name: `YT — ${meta.videoTitle.slice(0, 22)}`,
      kind: 'audio',
      color: '#F59E0B',
      inputSource: 'File (48k/24b)',
      outputBusId: 'master',
      trimDb: -1.0,
      faderDb: -2.0,
      pan: 0,
      mute: false,
      solo: false,
      soloSafe: false,
      recordArm: false,
      inputMonitor: false,
      phaseInvert: false,
      groupId: null,
      automationMode: 'Read',
      showAutomation: false,
      automationLanes: [
        { param: 'volume', visible: true, points: [{ id: `ap_${trackId}_1`, beat: 0, value: 0.76 }, { id: `ap_${trackId}_2`, beat: 32, value: 0.76 }] },
      ],
      inserts: [createStockPlugin('sculpt-eq')],
      sends: [],
      heightPx: 82,
    };

    const newRegion: TimelineRegion = {
      id: regionId,
      trackId,
      name: `${meta.videoTitle.slice(0, 32)}.wav`,
      kind: 'audio',
      startBeat: 0,
      durationBeats: 32,
      offsetBeats: 0,
      clipGainDb: 0,
      fadeInBeats: 0.25,
      fadeOutBeats: 1.0,
      fadeInCurve: 0,
      fadeOutCurve: -0.2,
      crossfadeOutBeats: 0,
      color: '#F59E0B',
      muted: false,
      wavPath: meta.wavRelativePath,
      peakCachePath: meta.wavRelativePath.replace(/^audio\//, 'peaks/').replace(/\.wav$/, '.peak'),
      bwfOriginSample: 0,
      detectedBpm: meta.detectedBpm,
      sourceBeatId: meta.id,
      peaks,
      transients: transients.map((t) => Math.round(t * 32 * 100) / 100),
    };

    set({
      tracks: [newTrack, ...nonMaster.map((t, i) => ({ ...t, index: i + 1 })), { ...master, index: nonMaster.length + 1 }],
      regions: [newRegion, ...state.regions],
      sourceBeats: [meta, ...state.sourceBeats],
      selectedTrackId: trackId,
      selectedRegionId: regionId,
      bpm: syncTempo ? meta.detectedBpm : state.bpm,
      youtubeModalOpen: false,
    });
    if (syncTempo) {
      engineBridge.sendTransport('bpm', meta.detectedBpm);
    }
    state.showToast(
      `Imported "${meta.videoTitle.slice(0, 34)}" (24b/48kHz WAV · ${meta.detectedBpm} BPM · Tags embedded)`,
    );
  },

  openFindBpmForRegion: async (regionId) => {
    const r = get().regions.find((item) => item.id === regionId);
    if (!r || r.kind !== 'audio') return;
    const analysis = await engineBridge.analyzeRegionBpm(r, get().bpm);
    set({
      bpmModal: {
        open: true,
        regionId: r.id,
        regionName: r.name,
        detectedBpm: analysis.detectedBpm,
        halfTimeBpm: analysis.halfTimeBpm,
        doubleTimeBpm: analysis.doubleTimeBpm,
        selectedMultiplier: 1,
        confidence: analysis.confidence,
        onsetCount: analysis.onsetCount,
      },
    });
  },

  setBpmModalMultiplier: (mult) =>
    set((s) => ({ bpmModal: { ...s.bpmModal, selectedMultiplier: mult } })),

  applyBpmModalToProject: () => {
    const m = get().bpmModal;
    const targetBpm =
      m.selectedMultiplier === 0.5
        ? m.halfTimeBpm
        : m.selectedMultiplier === 2
          ? m.doubleTimeBpm
          : m.detectedBpm;
    set((s) => ({
      bpm: targetBpm,
      regions: s.regions.map((r) => (r.id === m.regionId ? { ...r, detectedBpm: targetBpm } : r)),
      bpmModal: { ...s.bpmModal, open: false },
    }));
    engineBridge.sendTransport('bpm', targetBpm);
    get().showToast(`Synced project tempo to ${targetBpm.toFixed(1)} BPM`);
  },

  closeBpmModal: () => set((s) => ({ bpmModal: { ...s.bpmModal, open: false } })),

  setExportModalOpen: (open) => set({ exportModalOpen: open }),
  setAudioSettingsModalOpen: (open) => set({ audioSettingsModalOpen: open }),

  updateAudioSettings: (patch) => {
    const next = { ...get().audioSettings, ...patch };
    set({ audioSettings: next });
    void engineBridge.updateAudioConfig(next);
  },

  toggleMidiInputPort: (portId) => {
    const state = get();
    const portIndex = state.audioSettings.midiInputs.findIndex((p) => p.id === portId);
    if (portIndex < 0) return;
    const current = state.audioSettings.midiInputs[portIndex];
    const nextEnabled = !current.enabled;
    set((s) => ({
      audioSettings: {
        ...s.audioSettings,
        midiInputs: s.audioSettings.midiInputs.map((p) =>
          p.id === portId ? { ...p, enabled: nextEnabled } : p,
        ),
      },
    }));
    if (nextEnabled) {
      void engineBridge.connectMidiInput(portIndex);
      get().showToast(`Connected MIDI input: ${current.name}`);
    } else {
      void engineBridge.disconnectMidiInput(portIndex);
      get().showToast(`Disconnected MIDI input: ${current.name}`);
    }
  },

  setPluginManagerModalOpen: (open) => set({ pluginManagerModalOpen: open }),
  setBundleModalOpen: (open) => set({ bundleModalOpen: open }),
  setProjectTitle: (projectTitle) => set({ projectTitle }),

  exportMonoBundleJson: () => {
    const s = get();
    return buildMonoProjectBundle({
      title: s.projectTitle,
      sampleRate: s.audioSettings.sampleRate,
      bitDepth: s.audioSettings.bitDepth,
      bpm: s.bpm,
      timeSigNum: s.timeSigNum,
      timeSigDen: s.timeSigDen,
      keyRoot: s.keyRoot,
      keyScale: s.keyScale,
      loopEnabled: s.loopEnabled,
      loopStartBeat: s.loopStartBeat,
      loopEndBeat: s.loopEndBeat,
      tracks: s.tracks,
      regions: s.regions,
      sourceBeats: s.sourceBeats,
      referenceTrack: s.referenceTrack,
    });
  },

  importMonoBundleJson: (json) => {
    const parsed = parseMonoProjectBundle(json);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    const b = parsed.bundle;
    set({
      projectTitle: b.session.title,
      bpm: b.session.bpm,
      timeSigNum: b.session.timeSigNum,
      timeSigDen: b.session.timeSigDen,
      keyRoot: b.session.keyRoot,
      keyScale: b.session.keyScale,
      loopEnabled: b.session.loopEnabled,
      loopStartBeat: b.session.loopStartBeat,
      loopEndBeat: b.session.loopEndBeat,
      tracks: b.tracks,
      regions: b.regions,
      sourceBeats: b.sourceBeats ?? [],
      referenceTrack: b.referenceTrack ?? DEFAULT_REFERENCE_TRACK,
      selectedTrackId: b.tracks[0]?.id ?? 'master',
      selectedRegionId: b.regions[0]?.id ?? null,
    });
    engineBridge.sendTransport('bpm', b.session.bpm);
    get().showToast(`Loaded ${b.bundleName}`);
    return { ok: true };
  },

  showToast: (msg) => {
    if (toastTimer) clearTimeout(toastTimer);
    set({ toastMessage: msg });
    toastTimer = setTimeout(() => {
      set({ toastMessage: null });
    }, 3400);
  },

  clearToast: () => {
    if (toastTimer) clearTimeout(toastTimer);
    set({ toastMessage: null });
  },
}));

function buildCompositePeaks(
  durationBeats: number,
  takes: Array<{ id: string; peaks: number[] }>,
  segments: Array<{ startBeat: number; endBeat: number; takeId: string }>,
): number[] {
  const count = takes[0]?.peaks.length ?? 220;
  const out = new Array<number>(count).fill(0.02);
  for (let i = 0; i < count; i++) {
    const beat = (i / count) * durationBeats;
    const seg = segments.find((sg) => beat >= sg.startBeat && beat <= sg.endBeat) ?? segments[0];
    const take = takes.find((tk) => tk.id === seg?.takeId) ?? takes[0];
    if (take) out[i] = take.peaks[i] ?? 0.02;
  }
  return out;
}

// Bind live Zustand state into zero-copy binary telemetry engine once on load
engineBridge.bindStateProvider(() => {
  const s = useDawStore.getState();
  return {
    isPlaying: s.isPlaying,
    isRecording: s.isRecording,
    bpm: s.bpm,
    loopEnabled: s.loopEnabled,
    loopStartBeat: s.loopStartBeat,
    loopEndBeat: s.loopEndBeat,
    monoCheck: s.monoCheck,
    lowLatency: s.lowLatencyMode,
    refActiveB: s.referenceTrack.activeB,
    refAutoMatch: s.referenceTrack.autoLoudnessMatch,
    refGainOffsetDb: s.referenceTrack.gainOffsetDb,
    tracks: s.tracks,
    regions: s.regions,
  };
});

// Forward live incoming Rust `midir` & virtual MIDI packets into Zustand MIDI monitor state
engineBridge.subscribeMidi((pkt) => {
  const s = useDawStore.getState();
  const targetTrack =
    s.tracks.find((t) => t.index === pkt.target_track_index) ??
    s.tracks.find((t) => t.id === s.midiRouting.activeTrackId);
  const kind = pkt.message.kind;
  if (kind !== 'note_on' && kind !== 'note_off' && kind !== 'control_change' && kind !== 'pitch_bend') {
    return;
  }
  s.handleIncomingMidiEvent({
    timestampMs: Math.round(pkt.timestamp_us / 1000),
    portName: pkt.port_name,
    targetTrackId: targetTrack?.id ?? s.midiRouting.activeTrackId,
    kind,
    channel: pkt.message.channel ?? 1,
    note: pkt.message.note,
    velocity: pkt.message.velocity,
    controller: pkt.message.controller,
    value: pkt.message.value,
  });
});
