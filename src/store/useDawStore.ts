import { clonePluginForInsert } from '../utils/pluginMetadata';
import {
  loadAiMixConfig,
  saveAiMixConfig,
  type AiMixConfig,
} from '../utils/aiMixConfig';
import {
  executeAiMixPrompt,
  materializeAiInserts,
  testAiProviderLink,
} from '../engine/aiMixPlanner';
import {
  loadRecentPlugins,
  recordRecentPlugin,
  saveRecentPlugins,
  type RecentPluginEntry,
} from '../utils/recentPlugins';
import { armOnly, canRecord, recordDestination } from '../engine/recordDestination';
import { loadRiffPreference, saveRiffPreference } from '../utils/riffPreference';
import { manifestUsesMedia, readProjectManifest, sameBundlePath } from '../engine/manifestImport';
import { canMoveWorkspaceItem, workspacePath } from '../engine/workspaceRemoval';
import { referenceGainDb, sameReferenceSource, withReferenceGain } from '../engine/referenceLevels';
import { readEditRecoveryPreference, writeEditRecoveryPreference, type EditRecoverySummary } from '../engine/editRecovery';
import { placeStemBatch } from '../engine/stemImport';
import { paintCompRange, switchCompTake } from '../engine/vocalComp';
import { audioTrimBounds, audioWindow, trimAudioContent, updateTrimmedGates } from '../engine/audioClipEdits';
import { copyMidiContent, splitMidiContent, trimMidiContent } from '../engine/midiClipEdits';
import { RecordedMidiKeys } from '../engine/midiGates';
import { loadMidiInputTiming, saveMidiInputTiming, MIDI_TICKS, type MidiInputTiming } from '../engine/midiInputTiming';
import { MidiTakeHistory } from '../engine/midiTakeHistory';
import { AUX_SIDECHAIN_LOOP, auxFeedbackTrack, auxSidechainFeedbackSources, blockedAuxDestinations, supportsExternalSidechain } from '../engine/auxRouting';
import { applyTrackPreset, type TrackPreset } from '../engine/trackPresets';
import { copyArrangeTrack } from '../engine/trackEdits';
import { departingPlugins, rememberHistoryDeparture, rememberPresets, restoreDormantPresets } from '../utils/pluginHistory';
import { isSessionNotebook } from '../utils/sessionNotebook';
import type { SessionNotebook, SongSection } from '../types/daw';
import { create } from 'zustand';
import {
  DEFAULT_AUDIO_SETTINGS,
  DEFAULT_EXTERNAL_PLUGINS,
  DEFAULT_REFERENCE_TRACK,
  DEFAULT_SOURCE_BEATS,
  STOCK_PLUGIN_CATALOG,
  SYNTH_PATCH_CATALOG,
  TRACK_COLOR_PALETTE,
  createEmptyStudioTracks,
  createInitialRegions,
  createInitialTracks,
  createStockPlugin,
} from '../data/defaultSession';
import { bandLabLengthWarning, placeBandLabStems, suggestBandLabTempo } from '../engine/bandlabImport';
import { toggleDrumStep as toggleDrumGridStep } from '../engine/drumGrid';
import { engineBridge, isAndroidTauriRuntime, isTauriRuntime, type MidiPortInfoRaw, type RestartBackup } from '../engine/tauriBridge';
import type {
  ActivePluginWindow,
  AppUpdateInfo,
  AppUpdatePreferences,
  AudioDeviceInventory,
  AudioDeviceSettings,
  AutomationMode,
  AiMixRevision,
  AiMixTrackSnapshot,
  AiMixTrackState,
  BpmAnalysisModalState,
  DiscoveredExternalPlugin,
  EditorTab,
  EqBand,
  ImportedAudioAsset,
  ImporterToolStatus,
  LibraryLoop,
  MidiMonitorEvent,
  MidiNote,
  MidiRoutingState,
  MonoProjectBundle,
  PluginInstance,
  ProcessingMode,
  ReferenceTrackState,
  SaveDialogMode,
  SnapResolution,
  SourceBeatMetadata,
  StockPluginKind,
  SynthPatch,
  TimelineRegion,
  Track,
  TrackKind,
  TrackSend,
  WorkspaceBundleSummary,
  WorkspaceStatus,
  YouTubeTaskProgress,
} from '../types/daw';
import {
  applyMidiHumanize,
  applyMidiQuantize,
  buildMonoProjectBundle,
  calculateTapTempo,
  clamp,
  computeStripSilenceSegments,
  dbToFaderNorm,
  generateDeterministicPeaks,
  parseMonoProjectBundle,
  snapToStepBeats,
} from '../utils/dawMath';
import {
  type StudioThemeId,
  type ThemeMode,
  applyThemeToDocument,
  getStudioThemeSpec,
  loadSavedThemePrefs,
  saveThemePrefs,
} from '../utils/themes';
import { applyVelocityPreset } from '../utils/midiVelocity';
import {
  findNonOverlappingStartBeat,
  type RegionMove,
  resolveRegionMoves,
  resolveNonOverlappingTrim,
  resolveSmartSplitBeat,
} from '../utils/timelineLayout';
import {
  beginTransaction,
  canRedoHistory,
  canUndoHistory,
  cancelTransaction,
  clearHistory,
  closeCommandGroup,
  commitTransaction,
  createHistoryState,
  getRedoLabel,
  getUndoLabel,
  jumpToHistoryCursor,
  reconcileSelectionAfterSnapshot,
  recordCommand,
  recordLyricsEdit,
  type HistoryRestore,
  redoHistory,
  undoHistory,
  type CommandHistoryState,
  type DawHistorySnapshot,
} from '../utils/commandHistory';
import {
  DEFAULT_HORIZONTAL_ZOOM,
  DEFAULT_VERTICAL_ZOOM,
  clampHorizontalZoom,
  clampVerticalZoom,
} from '../utils/timelineZoom';
import {
  applySnapshotDelta,
  sanitizeDisplayName,
  type CollabCursorPayload,
  type CollabPeer,
  type CollabSnapshotDelta,
} from '../utils/collabProtocol';
import {
  collabClient,
  type CollabActivityEvent,
  type CollabConnectionStatus,
} from '../engine/collabClient';

interface RegionClipboard {
  regions: TimelineRegion[];
  sources: SourceBeatMetadata[];
  bundle: string | null;
}

interface StemImportProgress {
  id: string;
  reference?: boolean;
  filename: string;
  done: number;
  total: number;
  finishing: boolean;
  phase: 'preparing' | 'reading' | 'placing' | 'review';
}

interface DawState {
  regionClipboard: RegionClipboard | null;
  copySelectedRegions: () => void;
  pasteRegions: (beat: number, destinationId: string) => void;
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
  recordingTransition: boolean;
  recordingStopAwaitingRetry: boolean;
  loopEnabled: boolean;
  loopStartBeat: number;
  loopEndBeat: number;
  notebook: SessionNotebook;
  setLyrics: (lyrics: string) => void;
  beatInfoRegionId: string | null;
  captureSection: (name: string, fromSelection: boolean) => void;
  launchSection: (section: SongSection, cycle: boolean) => void;
  snapshotMix: (name: string) => void;
  recallMix: (id: string) => void;
  removeNotebookItem: (kind: 'sections' | 'mixes', id: string) => void;
  metronomeEnabled: boolean;
  metronomeVolume: number;
  countInEnabled: boolean;
  countInBars: number;
  midiInputTiming: MidiInputTiming;
  setMidiInputTiming: (timing: MidiInputTiming) => void;
  setCountInBars: (bars: number) => void;
  lowLatencyMode: boolean;
  monoCheck: boolean;
  snap: SnapResolution;
  zoomPxPerBeat: number;
  verticalZoom: number;
  tapTimestamps: number[];
  showTempoTrack: boolean;

  // Selection & navigation
  selectedTrackId: string;
  selectedTrackIds: string[];
  selectedRegionId: string | null;
  selectedRegionIds: string[];
  commandHistory: CommandHistoryState;
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
  themeMode: ThemeMode;
  studioTheme: StudioThemeId;
  riffEnabled: boolean | null;
  activeEditorTab: EditorTab;
  drawerOpen: boolean;
  editorExpanded: boolean;
  setEditorExpanded: (expanded: boolean) => void;
  focusWorkspace: (view: 'arrange' | 'record' | 'mix' | 'master') => void;
  drawerHeightPx: number;
  inspectorOpen: boolean;
  inspectorWidthPx: number;
  trackHeaderWidthPx: number;
  mixerStripWidthPx: number;

  // Startup splash & GitHub auto-updater
  bootReady: boolean;
  bootStageLabel: string;
  bootProgressPct: number;
  updateModalOpen: boolean;
  updateInfo: AppUpdateInfo | null;
  updatePrefs: AppUpdatePreferences;
  checkingUpdates: boolean;
  updatingNow: boolean;
  updateProgressPct: number;
  updateStatusText: string;
  updateError: string | null;

  // Entities
  tracks: Track[];
  regions: TimelineRegion[];
  sourceBeats: SourceBeatMetadata[];
  referenceTrack: ReferenceTrackState;
  referenceImportError: string | null;
  dismissReferenceError: () => void;
  audioSettings: AudioDeviceSettings;
  audioConfigBusy: boolean;
  audioConfigError: string | null;
  midiPortBusy: string | null;
  midiPortError: string | null;
  midiRouting: MidiRoutingState;
  pianoAuditionStopRevision: number;
  externalPlugins: DiscoveredExternalPlugin[];
  recentPlugins: RecentPluginEntry[];
  copiedFxChain: PluginInstance[] | null;
  aiMixConfig: AiMixConfig;
  aiMixBusy: boolean;
  aiMixError: string | null;
  aiMixConnectionStatus: string | null;
  aiMixByTrack: Record<string, AiMixTrackState>;
  scanningPlugins: boolean;
  skippedPluginModules: string[];
  pluginTargetId: string | null;
  lastPluginScanAt: string;

  // Floating plugin windows & modals
  openPluginWindows: ActivePluginWindow[];
  youtubeModalOpen: boolean;
  bandLabModalOpen: boolean;
  exportModalOpen: boolean;
  audioSettingsModalOpen: boolean;
  pluginManagerModalOpen: boolean;
  bundleModalOpen: boolean;
  saveModalOpen: boolean;
  saveModalMode: SaveDialogMode;
  projectNamedByUser: boolean;
  scratchBundleDir: string | null;
  workspaceModalOpen: boolean;
  launchOpenError: string | null;
  workspaceModalMode: 'setup' | 'hub';
  workspace: WorkspaceStatus | null;
  currentBundleDir: string | null;
  // The version actually opened or saved by this window. Never take a newer
  // revision from a library scan, undo history or a failed write.
  currentDocumentRevision: string | null;
  // Only set after this exact restart backup was restored or published.
  // Never stored in a project, undo snapshot or edit-recovery checkpoint.
  restartRevision: string | null;
  hasUnsavedChanges: boolean;
  savingProject: boolean;
  editRecoveryEnabled: boolean;
  editRecoveryBusy: boolean;
  editRecoveryError: string | null;
  lastEditRecoveryAt: string | null;
  setEditRecoveryEnabled: (enabled: boolean) => void;
  captureEditRecovery: (manual?: boolean) => Promise<EditRecoverySummary | null>;
  restoreEditRecovery: (id: string) => Promise<void>;
  projectSaveError: string | null;
  dismissProjectSaveError: () => void;
  ytTools: ImporterToolStatus | null;
  activeRecordTrackId: string | null;
  activeRecordBeatStart: number | null;
  activeRecordWavRel: string | null;
  recordingFailure: { message: string; bundleDir: string; wavRel: string } | null;
  dismissRecordingFailure: () => void;
  bpmModal: BpmAnalysisModalState;
  toastMessage: string | null;
  toastAction: { label: string; run: () => void } | null;
  stemImports: StemImportProgress[];
  stemSaveQueued: boolean;
  finishStemBatch: (id: string) => void;
  sessionAudio: { phase: 'preparing' | 'checking' | 'error'; started: number; error?: string } | null;
  prepareSessionAudio: () => Promise<void>;
  cleanLogicPlayback: boolean;
  monitoredInserts: ReadonlySet<string>;
  logicPlaybackBusy: boolean;
  toggleLogicPlayback: () => Promise<void>;

  // Real-time Multiplayer Collaboration
  collabStatus: CollabConnectionStatus;
  collabRoomCode: string | null;
  collabInviteUrl: string | null;
  collabSelfPeerId: string | null;
  collabDisplayName: string;
  collabPeers: CollabPeer[];
  collabMultiplayerView: boolean;
  collabError: string | null;
  collabLastActivity: CollabActivityEvent | null;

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
  setMetronomeVolume: (gain: number) => void;
  toggleCountIn: () => void;
  toggleLowLatency: () => void;
  toggleMonoCheck: () => void;
  toggleReferenceAB: () => void;
  toggleReferenceAutoMatch: () => void;
  loadReferenceTrack: (name: string, lufs: number) => void;
  setSnap: (snap: SnapResolution) => void;
  setZoom: (pxPerBeat: number) => void;
  setVerticalZoom: (scale: number) => void;
  resetTimelineZoom: () => void;
  toggleTempoTrack: () => void;

  // Actions — Real-time Multiplayer Session
  setCollabDisplayName: (name: string) => void;
  setCollabMultiplayerView: (enabled: boolean) => void;
  createMultiplayerSession: (displayName?: string) => Promise<{ roomCode: string; inviteUrl: string }>;
  joinMultiplayerSession: (roomOrUrl: string, displayName?: string) => Promise<{ roomCode: string; inviteUrl: string }>;
  leaveMultiplayerSession: () => void;
  sendCollabCursor: (cursor: CollabCursorPayload) => void;

  // Actions — Workspace, Projects & File Import
  bootstrapApp: () => Promise<void>;
  refreshWorkspaceStatus: () => Promise<void>;
  initializeProjectsFolder: (rootDir: string, installTemplates: boolean) => Promise<void>;
  createProjectFromTemplate: (templateBundleDir: string | null, projectName: string) => Promise<void>;
  pendingImport: {path: string; format: true | 'fl'} | null;
  openProjectPath: (path: string, logicFolder?: boolean | 'fl') => Promise<void>;
  openProjectBundle: (bundleDir: string, saved?: MonoProjectBundle, revision?: string) => Promise<void>;
  ensureWorkingBundleDir: () => Promise<string | null>;
  refreshPluginEdits: () => Promise<string | undefined> | undefined;
  saveCurrentProject: (silent?: boolean) => Promise<boolean>;
  requestSaveProject: () => Promise<boolean>;
  openSaveModal: (mode: SaveDialogMode) => void;
  closeSaveModal: () => void;
  confirmSaveProject: (opts: {
    mode: SaveDialogMode;
    projectName: string;
    targetParentDir: string | null;
  }) => Promise<string>;
  saveProjectAsTemplate: (templateName: string) => Promise<void>;
  moveWorkspaceBundle: (bundleDir: string, confirmed?: WorkspaceBundleSummary, action?: 'trash' | 'restore') => Promise<void>;
  setWorkspaceModalOpen: (open: boolean, mode?: 'setup' | 'hub') => void;
  refreshHardwareInventory: () => Promise<void>;
  refreshYtTools: () => Promise<void>;
  installYtTools: (onProgress?: (event: YouTubeTaskProgress) => void) => Promise<void>;
  importLocalAudioToTrack: (
    trackId?: string,
    startBeat?: number,
    explicitPaths?: string[],
  ) => Promise<void>;
  decodeBandLabStems: (paths: string[]) => Promise<ImportedAudioAsset[]>;
  commitBandLabStems: (assets: ImportedAudioAsset[], bpm: number, mixdownPath?: string | null) => Promise<void>;
  listLibraryLoops: () => Promise<LibraryLoop[]>;
  importLibraryLoop: (path: string) => Promise<void>;
  toggleDrumStep: (pitch: number, step: number) => void;
  pickAndLoadReferenceTrack: () => Promise<void>;
  setTrackSynthPatch: (trackId: string, synthPatch: SynthPatch) => void;

  // Actions — Layout & Selection
  selectTrack: (
    trackId: string,
    opts?: { toggle?: boolean; range?: boolean },
  ) => void;
  clearTrackSelection: () => void;
  deleteSelectedTracks: (ids?: string[]) => void | Promise<void>;
  selectRegion: (regionId: string | null, opts?: { toggle?: boolean }) => void;
  setSelectedRegions: (regionIds: string[]) => void;
  moveSelectedRegions: (moves: RegionMove[]) => void;
  copySelectedRegionsToMoves: (moves: RegionMove[]) => void;
  duplicateSelectedRegions: () => void;
  deleteSelectedRegions: () => void;
  nudgeSelectedRegions: (direction: -1 | 1) => void;
  toggleMuteSelectedRegions: () => void;
  undo: () => void;
  redo: () => void;
  undoTimeline: () => void;
  jumpHistoryTo: (cursor: number) => void;
  clearCommandHistory: () => void;
  beginHistoryTransaction: (label: string) => void;
  commitHistoryTransaction: () => void;
  cancelHistoryTransaction: () => void;
  setThemeMode: (mode: ThemeMode) => void;
  toggleThemeMode: () => void;
  setRiffEnabled: (enabled: boolean) => void;
  setStudioTheme: (themeId: StudioThemeId) => void;
  setActiveEditorTab: (tab: EditorTab) => void;
  setDrawerOpen: (open: boolean) => void;
  setDrawerHeight: (px: number) => void;
  setInspectorOpen: (open: boolean) => void;
  reviewAuxRouting: (trackId: string) => void;
  setInspectorWidth: (px: number) => void;
  setTrackHeaderWidth: (px: number) => void;
  setMixerStripWidth: (px: number) => void;

  // Actions — GitHub Auto-Updater
  setUpdateModalOpen: (open: boolean) => void;
  refreshUpdatePrefs: () => Promise<void>;
  checkForAppUpdates: (manual?: boolean) => Promise<void>;
  installAvailableUpdate: () => Promise<void>;
  deferUpdateLater: () => void;
  ignoreUpdateForNow: () => Promise<void>;
  neverAskForUpdatesAgain: () => Promise<void>;
  setAutoCheckUpdates: (enabled: boolean) => Promise<void>;

  // Actions — Tracks & Mixer
  prepareRecordingTrack: () => void;
  moveTimelineTrack: (id: string, targetId: string, after: boolean) => void;
  duplicateTrack: (trackId: string, includeClips: boolean) => Promise<void>;
  addTrack: (kind: Exclude<TrackKind, 'master'>) => void;
  deleteTrack: (trackId: string) => void | Promise<void>;
  loadTrackPreset: (id: string, preset: TrackPreset, signal?: AbortSignal) => Promise<string[]>;
  colorTrack: (id: string, color: string) => void;
  crossfadeClips: (from: string, to: string, beats: number, equalPower: boolean | 'sCurve') => void;
  updateTrack: (trackId: string, patch: Partial<Track>) => void;
  applyImportedPluginAssignments: (original: Track[], edited: Track[], signal?: AbortSignal) => Promise<void>;
  setTrackFaderLinked: (trackId: string, faderDb: number) => void;
  toggleTrackMuteLinked: (trackId: string) => void;
  toggleTrackSolo: (trackId: string) => void;
  setTrackAutomationMode: (trackId: string, mode: AutomationMode) => void;
  toggleTrackAutomationVisible: (trackId: string) => void;
  upsertAutomationPoint: (trackId: string, beat: number, value: number) => void;
  removeAutomationPoint: (trackId: string, pointId: string) => void;
  clearTrackAutomation: (trackId: string) => void;
  addSend: (trackId: string, targetBusId: string) => void;
  updateSend: (trackId: string, sendId: string, patch: { levelDb?: number; preFader?: boolean; enabled?: boolean }) => void;
  removeSend: (trackId: string, sendId: string) => void;

  // Actions — Plugins (Stock + 3rd-party VST3/CLAP)
  addStockPlugin: (trackId: string, kind: StockPluginKind) => void;
  addStockPluginChain: (trackId: string, kinds: StockPluginKind[]) => void;
  addExternalPlugin: (trackId: string, plugin: DiscoveredExternalPlugin) => void;
  clearRecentPlugins: () => void;
  duplicatePlugin: (trackId: string, pluginId: string) => void;
  resetPluginDefaults: (trackId: string, pluginId: string) => void;
  movePluginStep: (trackId: string, pluginId: string, delta: -1 | 1) => void;
  applyPluginSnapshot: (
    trackId: string,
    pluginId: string,
    patch: { params?: PluginInstance['params']; eqBands?: EqBand[]; mode?: ProcessingMode; sidechainSourceId?: string | null },
  ) => void;
  copyFxChain: (trackId: string) => void;
  pasteFxChain: (trackId: string) => void;
  setExternalPluginParamValue: (trackId: string, pluginId: string, paramId: number, valueNormalized: number) => void;
  captureExternalPluginState: (trackId: string, pluginId: string) => Promise<void>;
  removePlugin: (trackId: string, pluginId: string) => void;
  togglePluginBypass: (trackId: string, pluginId: string) => void;
  setPluginMode: (trackId: string, pluginId: string, mode: ProcessingMode) => void;
  setPluginSidechain: (trackId: string, pluginId: string, sourceTrackId: string | null) => void;
  setPluginParam: (trackId: string, pluginId: string, key: string, value: number | string | boolean) => void;
  updateEqBand: (trackId: string, pluginId: string, bandId: number, patch: Partial<EqBand>) => void;
  reorderPlugins: (trackId: string, fromIndex: number, toIndex: number) => void;
  transferPlugin: (
    sourceTrackId: string,
    pluginId: string,
    targetTrackId: string,
    targetIndex?: number,
    copy?: boolean,
  ) => void;
  transferSend: (
    sourceTrackId: string,
    sendId: string,
    targetTrackId: string,
    copy?: boolean,
  ) => void;
  openPluginWindow: (trackId: string, pluginId: string) => void;
  closePluginWindow: (pluginId: string) => void;
  toggleExternalPluginSandbox: (pluginId: string) => void;
  scanExternalPlugins: (customPath?: string) => Promise<void>;

  // Actions — Regions, Vocal Comping & MIDI
  createRegionOnTrack: (trackId: string, preferredStartBeat: number) => void;
  updateRegion: (regionId: string, patch: Partial<TimelineRegion>) => void;
  moveRegion: (regionId: string, newStartBeat: number, trackId?: string) => void;
  trimRegionEdge: (regionId: string, edge: 'left' | 'right', desiredBeat: number) => void;
  splitRegionAtBeat: (regionId: string, splitBeat: number) => void;
  duplicateRegion: (regionId: string) => void;
  deleteRegion: (regionId: string) => void;
  applyStripSilence: (regionId: string, thresholdDb: number) => void;
  toggleReverseRegion: (regionId: string) => void;
  normalizeRegion: (regionId: string) => void;
  setCompSegmentTake: (regionId: string, segmentId: string, takeId: string) => void;
  swipeCompRange: (regionId: string, takeId: string, startBeat: number, endBeat: number) => void;
  toggleTakeFolderExpanded: (regionId: string) => void;
  addMidiNote: (regionId: string, note: Omit<MidiNote, 'id'>) => void;
  copyMidiNotesBatch: (regionId: string, notes: Array<Omit<MidiNote, 'id'>>) => void;
  deleteMidiNote: (regionId: string, noteIds: string | ReadonlySet<string>) => boolean;
  updateMidiNote: (regionId: string, noteId: string, patch: Partial<MidiNote>, gesture?: string) => void;
  updateMidiNotesBatch: (
    regionId: string, notes: MidiNote[], action: 'move' | 'transpose' | 'velocity', gesture?: string,
  ) => void;
  applyMidiVelocityCurvePreset: (
    regionId: string,
    preset: 'crescendo' | 'decrescendo' | 'accent' | 'compress',
    selectedIds?: Set<string>,
  ) => void;
  quantizeRegionMidi: (regionId: string, gridBeats: number, selectedIds?: ReadonlySet<string>) => void;
  humanizeRegionMidi: (regionId: string, selectedIds?: ReadonlySet<string>) => void;
  updateMidiRouting: (
    patch: Partial<Pick<MidiRoutingState, 'activeTrackId' | 'channelFilter' | 'transposeSemitones' | 'velocityBias' | 'midiThru'>>,
  ) => void;
  triggerVirtualMidiNote: (pitch: number, velocity: number, isNoteOn: boolean) => void;
  sendMidiPanic: () => void;
  handleIncomingMidiEvent: (evt: MidiMonitorEvent) => void;

  // Actions — YouTube Importer & BPM Finder
  setYoutubeModalOpen: (open: boolean) => void;
  setBandLabModalOpen: (open: boolean) => void;
  addImportedYouTubeBeat: (meta: SourceBeatMetadata, syncTempo: boolean) => void;
  openFindBpmForRegion: (regionId: string) => Promise<void>;
  setBpmModalMultiplier: (mult: 0.5 | 1 | 2) => void;
  applyBpmModalToProject: () => void;
  applyKeyModalToProject: (useAlt?: boolean) => void;
  applyBpmAndKeyModalToProject: (useAlt?: boolean) => void;
  closeBpmModal: () => void;

  // Actions — Modals, Settings, .mono Bundle
  setExportModalOpen: (open: boolean) => void;
  setAudioSettingsModalOpen: (open: boolean) => void;
  updateAudioSettings: (patch: Partial<AudioDeviceSettings>) => Promise<void>;
  toggleMidiInputPort: (portId: string) => Promise<void>;
  setPluginManagerModalOpen: (open: boolean, targetId?: string) => void;
  setBundleModalOpen: (open: boolean) => void;
  openProjectFile: (input?: string | Pick<File, 'text'> | RestartBackup,
    imported?: { manifestRevision: string; mediaRevision: string }) => Promise<void>;
  setProjectTitle: (title: string) => void;
  exportMonoBundleJson: (titleOverride?: string) => MonoProjectBundle;
  captureManifestBackup: () => Promise<MonoProjectBundle>;
  importMonoBundleJson: (json: string | MonoProjectBundle) => { ok: boolean; error?: string; playheadBeat?: number };
  showToast: (msg: string, action?: NonNullable<DawState['toastAction']>) => void;
  clearToast: () => void;

  // Actions — AI Mixing & Compare / Revert
  updateAiMixConfig: (patch: Partial<AiMixConfig>) => void;
  testAiMixConnection: () => Promise<void>;
  runAiTrackMix: (trackId: string, prompt: string) => Promise<void>;
  setAiMixCompareView: (trackId: string, view: 'original' | 'ai', revisionIndex?: number) => void;
  revertTrackFromAiMix: (trackId: string, removeBackupTrack?: boolean) => void;
  finalizeAiMix: (trackId: string, deleteBackupTrack?: boolean) => void;
  auditionAiBackupTrack: (trackId: string, listenToBackup: boolean) => void;
}

export const RECORDING_AUDIO_SETTINGS_LOCK =
  'Stop recording and let the take finish before changing Audio Settings.';
export const recordingBusy = () => useDawStore.getState().recordingTransition;

function withAudioInventory(settings: AudioDeviceSettings, inv: AudioDeviceInventory): AudioDeviceSettings {
  const rate = inv.sample_rate;
  const size = inv.buffer_size;
  return {
    ...settings,
    outputDevice: inv.selected_output,
    inputDevice: inv.active_input || inv.input_devices[0] || settings.inputDevice,
    availableOutputs: inv.output_devices,
    availableInputs: inv.input_devices,
    streamActive: inv.stream_active,
    sampleRate: rate === 44100 || rate === 96000 ? rate : 48000,
    bufferSize: size === 64 || size === 128 || size === 256 || size === 512 || size === 1024
      ? size : settings.bufferSize,
  };
}
let projectRevision = 0;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let syncTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleEngineSync(immediate = false, reportFailure = false): Promise<void> {
  if (!isTauriRuntime()) return Promise.resolve();
  const backgroundSync = () => engineBridge.syncSession(true).catch(error => {
    const state = useDawStore.getState();
    const bus = auxFeedbackTrack(state.tracks, String(error));
    if (bus && !state.sessionAudio) {
      state.showToast(`Mix unchanged: feedback on ${bus.name}. Check its outputs and sends.`);
    } else {
      console.warn('[Monolith IPC] sync_daw_session failed:', error);
    }
  });
  if (immediate) {
    if (syncTimer) {
      clearTimeout(syncTimer);
      syncTimer = null;
    }
    return reportFailure ? engineBridge.syncSession(true) : backgroundSync();
  }
  // A continuous knob drag must reach the engine before pointer release.
  if (!syncTimer) {
    syncTimer = setTimeout(() => {
      syncTimer = null;
      void backgroundSync();
    }, 35);
  }
  return Promise.resolve();
}

// Resolve each live event against the current playhead. A pass can cross
// several clips, wrap a cycle, or run beyond the initial eight-beat region.
function recordMidiAtBeat(
  state: DawState, track: Track, beat: number, take: MidiTakeHistory,
  input?: { event: MidiMonitorEvent; keys: RecordedMidiKeys },
): Partial<DawState> {
  if (!Number.isFinite(beat) || beat < 0) return {};
  let previousEnd = Math.floor(beat);
  let nextStart = Infinity;
  let existing: TimelineRegion | undefined;
  for (const clip of state.regions) {
    if (clip.trackId !== track.id || clip.kind !== 'midi') continue;
    const end = clip.startBeat + clip.durationBeats;
    if (clip.startBeat > beat) {
      nextStart = Math.min(nextStart, clip.startBeat);
    } else if (end <= beat) {
      previousEnd = Math.max(previousEnd, end);
    } else if (clip.id === state.selectedRegionId) {
      // Prefer the selected clip only when it actually contains this beat.
      existing = clip;
      break;
    } else if (!existing || clip.startBeat > existing.startBeat) {
      existing = clip;
    }
  }

  if (existing && !input) return {};
  const region: TimelineRegion = existing ?? {
    id: `reg_midi_rec_${crypto.randomUUID()}`,
    trackId: track.id,
    name: `${track.name} Recording`,
    kind: 'midi',
    startBeat: previousEnd,
    durationBeats: Math.min(8, nextStart - previousEnd),
    offsetBeats: 0, clipGainDb: 0, fadeInBeats: 0, fadeOutBeats: 0,
    fadeInCurve: 0, fadeOutCurve: 0, crossfadeOutBeats: 0,
    color: track.color, muted: false, midiNotes: [],
  };

  let result = region;
  if (input && input.event.note !== undefined) {
    const loopEnd = state.loopEnabled && beat >= state.loopStartBeat && beat < state.loopEndBeat
      ? state.loopEndBeat : Infinity;
    const end = Math.min(region.durationBeats, loopEnd - region.startBeat);
    const from = Number.isFinite(loopEnd) ? Math.max(0, state.loopStartBeat - region.startBeat) : 0;
    const id = `mn_live_${crypto.randomUUID()}`;
    const { startBeat, aligned, collision } = input.keys.clock.capture(input.event, region.id, id,
      beat - region.startBeat, from, end, state.bpm, state.midiInputTiming);
    const captured = {
      id, startBeat, pitch: input.event.note,
      velocity: clamp(input.event.velocity ?? 100, 1, 127),
      durationBeats: Math.min(0.5, end - startBeat),
    };
    take.addNote(region.id, captured.id);
    input.keys.press(input.event, region.id, captured.id, region.startBeat + aligned, state.bpm, loopEnd,
      state.midiInputTiming === 'played' ? 1 / MIDI_TICKS : 1 / 16);
    const previous = region.midiNotes ?? [];
    const notes = collision ? previous.map(note => {
      if (note.id !== collision.noteId || note.pitch !== captured.pitch || note.startBeat !== collision.startBeat) return note;
      return { ...note, startBeat: collision.performed,
        durationBeats: Math.min(note.durationBeats, startBeat - collision.performed) };
    }) : previous;
    result = { ...region, midiNotes: [...notes, captured] };
  }

  if (existing) {
    return {
      regions: state.regions.map(r => r === existing ? result : r),
      hasUnsavedChanges: true,
    };
  }
  const totalBars = Math.max(state.totalBars, Math.ceil((result.startBeat + result.durationBeats) / state.timeSigNum) + 1);
  take.addClip(result.id, state.totalBars, totalBars);
  return {
    regions: [...state.regions, result],
    selectedRegionId: result.id,
    selectedRegionIds: [result.id],
    totalBars,
    hasUnsavedChanges: true,
  };
}

const midiInputsFrom = (ports: MidiPortInfoRaw[]) => ports.map(p => ({
  id: String(p.index), name: p.name, enabled: p.connected,
}));

const INITIAL_THEME_PREFS = loadSavedThemePrefs();

export const useDawStore = create<DawState>((set, get) => {
  const midiKeys = new RecordedMidiKeys();
  let midiTake = new MidiTakeHistory();
  const recordingIntoClip = (id: string) => {
    if (!midiTake.containsClip(id)) return false;
    const message = 'Stop recording before moving, trimming, splitting or deleting the active MIDI clip.';
    if (get().toastMessage !== message) get().showToast(message);
    return true;
  };
  const allMidiNotesOff = (s: DawState) => ({
    regions: midiKeys.release(s.regions, engineBridge.getLatestFrame().playheadBeats),
    midiRouting: { ...s.midiRouting, activeNotes: [], sustainDown: false },
  });
  let historyDepth = 0;
  let workspaceRequest = 0;
  let bundleLoads = 0;
  let foreignImport: 'Logic' | 'FL Studio' | null = null;
  const foreignImportRunning = () => foreignImport !== null;
  let midiScanRevision = 0;
  let audioInventoryRevision = 0;
  let openingSession = 0;
  // Unlike audio preparation, this changes only when a session is replaced.
  let projectGeneration = 0;
  let recoverySession: string | null = null;
  let recoveryEpoch = 0;
  let recoveryChanged: (() => boolean) | null = null;
  let referenceRequest: { generation: number } | null = null;
  let scratchCreation: { generation: number; pending: Promise<string | null> } | null = null;
  // Space stops playback immediately, but the WAV and its timeline region are
  // not safe to snapshot until the native recorder has drained and decoded it.
  let finalizingTake: Promise<boolean> | null = null;
  let pendingStop: { bundleDir: string; wavRel: string; trackId: string; bpm: number } | null = null;
  let midiCountInTimer: number | null = null;
  const recordingBlocker = () => {
    if (get().recordingFailure) return 'Review the recording error before continuing.';
    if (get().isRecording || recordingBusy()) return 'Stop recording and let the take finish before continuing.';
    return null;
  };
  const importBlocker = () => get().stemImports.length
    ? 'Let the audio import finish before changing project files.' : null;
  const saveBlocker = () => get().savingProject ? 'Let the project finish saving first.' : null;
  const requireIdleProjectFiles = (insideSave = false) => {
    const reason = recordingBlocker() ?? importBlocker() ?? (insideSave ? null : saveBlocker());
    if (reason) throw new Error(reason);
  };

  // A manual Save pressed mid-batch must include all successful files.
  // Coalesce repeat presses and never replay them against another document.
  let queuedStemSave: { generation: number; pending: Promise<boolean> } | null = null;
  const saveAfterImports = () => {
    const generation = projectGeneration;
    if (queuedStemSave?.generation === generation) return queuedStemSave.pending;
    const finished = new Promise<void>(resolve => {
      const unsubscribe = useDawStore.subscribe(s => {
        if (s.stemImports.length && generation === projectGeneration) return;
        unsubscribe();
        resolve();
      });
    });
    const pending = finished.then(async () => {
      if (queuedStemSave?.generation === generation) queuedStemSave = null;
      if (generation !== projectGeneration) return false;
      set({ stemSaveQueued: false });
      try {
        return await get().saveCurrentProject();
      } catch (error) {
        if (generation === projectGeneration) get().showToast('Save failed: ' + String(error));
        return false;
      }
    });
    queuedStemSave = { generation, pending };
    set({ stemSaveQueued: true });
    return pending;
  };

  // A fader drag's history entry must not absorb an asynchronous import.
  const waitForDrag = async (current: () => boolean) => {
    while (current() && get().commandHistory.activeTransaction) {
      await new Promise<void>(resolve => {
        const unsubscribe = useDawStore.subscribe(s => {
          if (s.commandHistory.activeTransaction && current()) return;
          unsubscribe();
          resolve();
        });
      });
    }
  };

  const monitorInsert = (trackId: string, pluginId: string) => {
    const s = get();
    if (!s.cleanLogicPlayback || s.monitoredInserts.has(pluginId)) return false;
    const slot = s.tracks.find(t => t.id === trackId)?.inserts.find(p => p.id === pluginId);
    if (!slot || slot.logicRecall === 'unmatched' || slot.logicRecall === 'skipped') return false;
    set({ monitoredInserts: new Set(s.monitoredInserts).add(pluginId) });
    return true;
  };

  const captureSnapshot = (): DawHistorySnapshot => {
    const s = get();
    return {
      projectTitle: s.projectTitle,
      bpm: s.bpm,
      timeSigNum: s.timeSigNum,
      timeSigDen: s.timeSigDen,
      keyRoot: s.keyRoot,
      keyScale: s.keyScale,
      totalBars: s.totalBars,
      loopEnabled: s.loopEnabled,
      loopStartBeat: s.loopStartBeat,
      loopEndBeat: s.loopEndBeat,
      notebook: s.notebook,
      tracks: s.tracks,
      regions: s.regions,
      sourceBeats: s.sourceBeats,
      referenceTrack: s.referenceTrack,
    };
  };

  // Serialize from plug-in capture through the native commit. Ordering only
  // the final writes would still let an older, slow snapshot land last.
  let writeTail = Promise.resolve();
  let writeCount = 0;
  const sequenceCapture = <T,>(job: () => Promise<T>): Promise<T> => {
    const next = writeTail.then(job);
    // A rejected Save As must not poison a later retry.
    writeTail = next.then(() => {}, () => {});
    return next;
  };
  const orderedSave = <T,>(job: () => Promise<T>): Promise<T> => {
    const next = sequenceCapture(job);
    if (++writeCount === 1) set({ savingProject: true });
    return next.finally(() => {
      if (--writeCount === 0) set({ savingProject: false });
    });
  };

  // Never let a backup cleanup error turn an already committed Save into
  // a failed write. The native side also checks identity under its lock:
  // a slower second window may no longer own the backup at this path.
  const retireRestartBackup = async (generation: number, revision: string) => {
    const current = () => projectGeneration === generation && get().restartRevision === revision;
    try {
      const removed = await engineBridge.clearRecoverySession(revision);
      if (!current()) return;
      set({ restartRevision: null });
      if (!removed) get().showToast('Saved. A different restart backup was kept in Projects.');
    } catch {
      if (current()) get().showToast('Saved. Could not remove the restart backup. Save again to retry.');
    }
  };

  const trackDocumentEdits = () => {
    const revision = projectRevision;
    const before = captureSnapshot();
    return () => {
      if (projectRevision !== revision) return true;
      // Opening/recovery can precede the startup subscription. Compare
      // immutable document references as well, never the UI or playhead.
      const after = captureSnapshot();
      return (Object.keys(before) as (keyof DawHistorySnapshot)[]).some(k => before[k] !== after[k]);
    };
  };

  const markManualSave = () => {
    const history = get().commandHistory;
    const closed = closeCommandGroup(history);
    if (closed !== history) set({ commandHistory: closed });
  };

  const refreshAfterSave = () => {
    // The manifest is already on disk. Scanning the project catalogue
    // must neither stall later writes nor report a false save failure.
    void get().refreshWorkspaceStatus().catch(error => console.warn('Project list refresh failed', error));
  };

  const historySnapshot = () => midiTake.withoutTake(captureSnapshot());

  const syncHistoryFlags = (history: CommandHistoryState) => ({
    commandHistory: history,
    canUndo: canUndoHistory(history),
    canRedo: canRedoHistory(history),
    undoLabel: getUndoLabel(history),
    redoLabel: getRedoLabel(history),
  });

  const recordSnapshotTransition = (
    label: string,
    before: DawHistorySnapshot,
    opts?: { coalesceKey?: string; coalesceWindowMs?: number },
  ) => {
    const curr = get();
    if (curr.commandHistory.activeTransaction) return;
    const after = historySnapshot();
    const nextHistory = recordCommand(curr.commandHistory, label, before, after, opts);
    if (nextHistory !== curr.commandHistory) {
      set(syncHistoryFlags(nextHistory));
    }
    if (!collabClient.isRemoteApplying()) {
      collabClient.broadcastLocalState(after, label);
    }
  };

  const withHistory = <T,>(
    label: string,
    mutator: () => T,
    opts?: { coalesceKey?: string; coalesceWindowMs?: number },
  ): T => {
    if (historyDepth > 0 || get().commandHistory.activeTransaction) {
      return mutator();
    }
    const before = historySnapshot();
    historyDepth++;
    try {
      return mutator();
    } finally {
      historyDepth--;
      if (historyDepth === 0) {
        recordSnapshotTransition(label, before, opts);
      }
    }
  };

  const editComp = (id: string, label: string, edit: (region: TimelineRegion) => TimelineRegion) => {
    const region = get().regions.find(r => r.id === id && r.kind === 'audio');
    if (!region?.takeFolder) return;
    const result = edit(region);
    if (result === region) return;
    withHistory(label, () => set(s => ({ regions: s.regions.map(r => r === region ? result : r) })));
  };

  const editMidiTiming = (
    regionId: string,
    label: string,
    edit: (notes: MidiNote[], clipBeats: number) => MidiNote[],
  ) => {
    const region = get().regions.find(r => r.id === regionId && r.kind === 'midi');
    if (!region?.midiNotes?.length) return 0;
    const before = region.midiNotes;
    const after = edit(before, region.durationBeats);
    // Avoid an empty undo step or a spurious save prompt on already aligned notes.
    if (before === after) return 0;
    withHistory(label, () => set(s => ({
      regions: s.regions.map(r => r.id === regionId ? { ...r, midiNotes: after } : r),
    })));
    return after.reduce((count, n, i) => count + Number(n !== before[i]), 0);
  };

  const applySnapshotStateAndSyncEngine = (
    snapshot: DawHistorySnapshot,
    extraPatch: Partial<DawState> = {},
  ) => {
    const state = get();
    const reconciled = reconcileSelectionAfterSnapshot(
      {
        selectedTrackId: state.selectedTrackId,
        selectedTrackIds: state.selectedTrackIds,
        selectedRegionId: state.selectedRegionId,
        selectedRegionIds: state.selectedRegionIds,
        openPluginWindows: state.openPluginWindows,
        midiRouting: state.midiRouting,
      },
      snapshot,
    );

    set({
      projectTitle: snapshot.projectTitle,
      bpm: snapshot.bpm,
      timeSigNum: snapshot.timeSigNum,
      timeSigDen: snapshot.timeSigDen,
      keyRoot: snapshot.keyRoot,
      keyScale: snapshot.keyScale,
      totalBars: snapshot.totalBars,
      loopEnabled: snapshot.loopEnabled,
      loopStartBeat: snapshot.loopStartBeat,
      loopEndBeat: snapshot.loopEndBeat,
      notebook: snapshot.notebook ?? { sections: [], mixes: [] },
      tracks: snapshot.tracks,
      regions: snapshot.regions,
      sourceBeats: snapshot.sourceBeats,
      referenceTrack: withReferenceGain(snapshot.referenceTrack),
      ...reconciled,
      ...extraPatch,
    });

    engineBridge.sendTransport('bpm', snapshot.bpm);
    engineBridge.sendLoop(snapshot.loopEnabled, snapshot.loopStartBeat, snapshot.loopEndBeat);
    engineBridge.sendReferenceAB(
      snapshot.referenceTrack.activeB,
      referenceGainDb(snapshot.referenceTrack),
      snapshot.referenceTrack.autoLoudnessMatch,
    );
    for (const trk of snapshot.tracks) {
      engineBridge.sendTrackChannel(trk);
    }
    const activeMidi = snapshot.tracks.find(
      (t) => t.id === reconciled.midiRouting.activeTrackId && t.kind === 'midi',
    );
    void engineBridge.setMidiRouting({
      activeTrackId: activeMidi?.id ?? '',
      channelFilter: reconciled.midiRouting.channelFilter,
      transposeSemitones: reconciled.midiRouting.transposeSemitones,
      velocityBias: reconciled.midiRouting.velocityBias,
      midiThru: reconciled.midiRouting.midiThru,
    });
    // Undo/redo may move the selected clip while both tracks remain valid.
    // Follow its owner only if the inspector was following that clip already.
    const primary = state.selectedRegionId;
    if (primary && primary === reconciled.selectedRegionId &&
        state.regions.find(r => r.id === primary)?.trackId === state.selectedTrackId &&
        snapshot.regions.find(r => r.id === primary)?.trackId !== state.selectedTrackId) {
      get().setSelectedRegions([primary, ...reconciled.selectedRegionIds]);
    }
    scheduleEngineSync(true);
  };

  // Capture only hosts leaving the graph, and commit their history only if
  // the original document is still the one being edited.
  let retiringGeneration: number | undefined;
  const retireForHistory = (
    leaving: Track[],
    commit: (presets: Map<string, PluginInstance>) => void,
    kept = 'Insert kept',
    dialog?: { signal?: AbortSignal; onError: (message: string) => void },
  ) => {
    const start = get();
    const generation = projectGeneration;
    const changed = trackDocumentEdits();
    const current = () => !dialog?.signal?.aborted && projectGeneration === generation &&
      start.currentBundleDir === get().currentBundleDir;
    const report = dialog?.onError ?? start.showToast;
    const busy = () => get().commandHistory.activeTransaction || historyDepth || bundleLoads ||
      get().logicPlaybackBusy || get().editRecoveryBusy || get().updatingNow || foreignImportRunning() ||
      get().sessionAudio?.phase === 'preparing' || recordingBlocker() || importBlocker();
    if (retiringGeneration === generation || busy() || start.savingProject) {
      return report('Wait for the current project operation to finish, then retry this edit.');
    }
    retiringGeneration = generation;
    return sequenceCapture(async () => {
      const check = () => {
        if (!current()) return false;
        if (changed() || busy() || get().commandHistory !== start.commandHistory) {
          throw new Error('The session changed. Review your latest edits and retry.');
        }
        return true;
      };
      if (!check()) return;
      const staged = await engineBridge.captureRetiringPlugins(leaving, dialog?.signal);
      if (!staged || !check()) return;
      const captured = staged.acceptRemoval();
      if (captured) commit(captured);
    }).catch(error => {
      if (!current()) return;
      const details = error instanceof Error ? error.message : String(error);
      report(kept + '. Could not prepare Undo: ' +
        details.replace(' Remove and reinsert this effect to retry.', ''));
    }).finally(() => {
      if (retiringGeneration === generation) retiringGeneration = undefined;
    });
  };

  const deleteTracksWithHistory = (
    removed: Track[], label: string, message: string, remove: () => void,
  ) => {
    const leaving = isTauriRuntime() ? departingPlugins(removed, []) : [];
    if (!leaving.length) {
      withHistory(label, remove);
      return get().showToast(message);
    }
    const kept = removed.length === 1 ? 'Track kept' : 'Tracks kept';
    return retireForHistory(leaving, presets => {
      const before = rememberPresets(historySnapshot(), presets);
      remove();
      recordSnapshotTransition(label, before);
      void scheduleEngineSync(true);
      get().showToast(message);
    }, kept);
  };

  const commitRestoredSnapshot = (
    { snapshot, lyrics, history }: HistoryRestore,
    toastText: string,
  ) => {
    // Undoing track creation can remove the destination of an active WAV.
    const blocked = recordingBlocker();
    if (blocked) return get().showToast(blocked);
    if (snapshot) {
      const state = get();
      if (state.cleanLogicPlayback) {
        snapshot = restoreDormantPresets(state.tracks, state.monitoredInserts, state.commandHistory, history, snapshot);
      }
      applySnapshotStateAndSyncEngine(snapshot, syncHistoryFlags(history));
    } else if (lyrics) {
      set(s => ({ notebook: { ...s.notebook, lyrics: lyrics.value }, ...syncHistoryFlags(history) }));
    } else return;
    if (!collabClient.isRemoteApplying()) {
      collabClient.broadcastLocalState(snapshot ?? captureSnapshot(), toastText);
    }
    get().showToast(toastText);
  };

  const applyRestoredSnapshot = (result: HistoryRestore, toastText: string) => {
    if (retiringGeneration === projectGeneration) {
      return get().showToast('Finishing the plug-in edit. Try again in a moment.');
    }
    const state = get();
    const leaving = result.snapshot && isTauriRuntime()
      ? departingPlugins(state.tracks, result.snapshot.tracks) : [];
    if (!leaving.length) return commitRestoredSnapshot(result, toastText);
    return retireForHistory(leaving, presets => {
      const history = rememberHistoryDeparture(state.commandHistory, result.history, presets);
      commitRestoredSnapshot({ ...result, history }, toastText);
    });
  };

  // Bind real-time multiplayer WebSocket callbacks once per store creation
  collabClient.bind({
    getLocalSnapshot: captureSnapshot,
    onStatusChange: (status, error) => {
      set((s) => ({
        collabStatus: status,
        collabError: error ?? null,
        ...(status === 'disconnected'
          ? {
              collabPeers: [],
              collabSelfPeerId: null,
            }
          : { collabRoomCode: s.collabRoomCode }),
      }));
    },
    onRoomInit: ({ roomCode, peerId, peers, snapshot }) => {
      const inviteUrl =
        typeof window !== 'undefined'
          ? `${window.location.origin}/?session=${encodeURIComponent(roomCode)}`
          : null;
      const basePatch: Partial<DawState> = {
        collabStatus: 'connected',
        collabRoomCode: roomCode,
        collabInviteUrl: inviteUrl,
        collabSelfPeerId: peerId,
        collabPeers: peers,
        collabMultiplayerView: true,
        collabError: null,
      };
      if (snapshot) {
        applySnapshotStateAndSyncEngine(snapshot, {
          ...basePatch,
          ...syncHistoryFlags(createHistoryState()),
        });
      } else {
        set(basePatch);
      }
    },
    onPeersChange: (peers) => {
      set({ collabPeers: peers });
    },
    onPeerUpdated: (peer) => {
      set((s) => ({
        collabPeers: s.collabPeers.map((p) => (p.id === peer.id ? { ...p, ...peer } : p)),
      }));
    },
    onCursorMoved: ({ peerId, name, color, cursor, selectedTrackId }) => {
      const now = Date.now();
      set((s) => {
        const exists = s.collabPeers.some((p) => p.id === peerId);
        if (!exists) {
          return {
            collabPeers: [
              ...s.collabPeers,
              {
                id: peerId,
                name,
                color,
                isHost: false,
                joinedAt: now,
                cursor,
                selectedTrackId: selectedTrackId ?? null,
                lastActiveAt: now,
              },
            ],
          };
        }
        return {
          collabPeers: s.collabPeers.map((p) =>
            p.id === peerId
              ? {
                  ...p,
                  name,
                  color,
                  cursor,
                  selectedTrackId: selectedTrackId ?? p.selectedTrackId,
                  lastActiveAt: now,
                }
              : p,
          ),
        };
      });
    },
    onRemoteStateUpdated: ({ senderName, label, delta }) => {
      const merged = applySnapshotDelta(captureSnapshot(), delta as CollabSnapshotDelta);
      applySnapshotStateAndSyncEngine(merged, {
        collabLastActivity: {
          senderName,
          label,
          at: Date.now(),
        },
        hasUnsavedChanges: true,
      });
    },
  });

  // Layout checks set this flag so they keep the previous demo mix.
  // The live app still opens an empty studio.
  const layoutDemo = (() => {
    try {
      return typeof localStorage !== 'undefined' && localStorage.getItem('monolith.layoutDemo') === '1';
    } catch {
      return false;
    }
  })();

  return {
  projectTitle: 'Empty Studio Session',
  bpm: layoutDemo ? 140.0 : 120.0,
  timeSigNum: 4,
  timeSigDen: 4,
  keyRoot: layoutDemo ? 'F' : 'C',
  keyScale: 'Minor',
  totalBars: 16,

  isPlaying: false,
  isRecording: false,
  recordingTransition: false,
  recordingStopAwaitingRetry: false,
  loopEnabled: true,
  loopStartBeat: 0,
  loopEndBeat: 16,
  notebook: { sections: [], mixes: [] },
  beatInfoRegionId: null,
  setLyrics: lyrics => {
    const { notebook, commandHistory } = get();
    if ((notebook.lyrics ?? '') === lyrics) return;
    const next = { ...notebook, lyrics };
    if (historyDepth || commandHistory.activeTransaction) {
      set({ notebook: next });
      return;
    }
    const history = recordLyricsEdit(commandHistory, notebook.lyrics, lyrics);
    set({ notebook: next, ...syncHistoryFlags(history) });
    if (!collabClient.isRemoteApplying()) {
      collabClient.broadcastLocalState(historySnapshot(), 'Edit lyrics');
    }
  },
  metronomeEnabled: false,
  metronomeVolume: 1,
  countInEnabled: true,
  countInBars: 1,
  midiInputTiming: loadMidiInputTiming(),
  lowLatencyMode: false,
  monoCheck: false,
  snap: '1/4',
  zoomPxPerBeat: DEFAULT_HORIZONTAL_ZOOM,
  verticalZoom: DEFAULT_VERTICAL_ZOOM,
  tapTimestamps: [],
  showTempoTrack: false,

  selectedTrackId: layoutDemo ? 'trk_drums' : 'trk_aud_1',
  selectedTrackIds: layoutDemo ? ['trk_drums'] : ['trk_aud_1'],
  selectedRegionId: layoutDemo ? 'reg_drums_1' : null,
  selectedRegionIds: layoutDemo ? ['reg_drums_1'] : [],
  commandHistory: createHistoryState(),
  canUndo: false,
  canRedo: false,
  undoLabel: null,
  redoLabel: null,
  themeMode: INITIAL_THEME_PREFS.mode,
  studioTheme: INITIAL_THEME_PREFS.themeId,
  riffEnabled: loadRiffPreference(),
  activeEditorTab: 'desk',
  drawerOpen: true,
  editorExpanded: false,
  drawerHeightPx: 386,
  inspectorOpen: true,
  inspectorWidthPx: 244,
  trackHeaderWidthPx: 244,
  mixerStripWidthPx: 148,

  bootReady: false,
  bootStageLabel: 'Initializing Real-Time Audio Engine...',
  bootProgressPct: 14,
  updateModalOpen: false,
  updateInfo: null,
  updatePrefs: {
    auto_check_updates: true,
    never_ask_updates: false,
    ignored_update_versions: [],
  },
  checkingUpdates: false,
  updatingNow: false,
  updateProgressPct: 0,
  updateStatusText: '',
  updateError: null,

  tracks: layoutDemo ? createInitialTracks() : createEmptyStudioTracks(),
  regions: layoutDemo ? createInitialRegions() : [],
  sourceBeats: DEFAULT_SOURCE_BEATS,
  referenceTrack: DEFAULT_REFERENCE_TRACK,
  referenceImportError: null,
  dismissReferenceError: () => set({ referenceImportError: null }),
  audioSettings: DEFAULT_AUDIO_SETTINGS,
  audioConfigBusy: false,
  audioConfigError: null,
  midiPortBusy: null,
  midiPortError: null,
  pianoAuditionStopRevision: 0,
  midiRouting: {
    activeTrackId: layoutDemo ? 'trk_drums' : 'trk_midi_1',
    channelFilter: 0,
    transposeSemitones: 0,
    velocityBias: 0,
    midiThru: true,
    sustainDown: false,
    activeNotes: [],
    lastEvent: null,
  },
  externalPlugins: DEFAULT_EXTERNAL_PLUGINS,
  recentPlugins: loadRecentPlugins(),
  copiedFxChain: null,
  aiMixConfig: loadAiMixConfig(),
  aiMixBusy: false,
  aiMixError: null,
  aiMixConnectionStatus: null,
  aiMixByTrack: {},
  scanningPlugins: false,
  skippedPluginModules: [],
  pluginTargetId: null,
  lastPluginScanAt: 'Not scanned yet',

  openPluginWindows: [],
  youtubeModalOpen: false,
  bandLabModalOpen: false,
  exportModalOpen: false,
  audioSettingsModalOpen: false,
  pluginManagerModalOpen: false,
  bundleModalOpen: false,
  saveModalOpen: false,
  saveModalMode: 'first-save',
  projectNamedByUser: false,
  scratchBundleDir: null,
  workspaceModalOpen: false,
  launchOpenError: null,
  workspaceModalMode: 'setup',
  workspace: null,
  currentBundleDir: null,
  currentDocumentRevision: null,
  restartRevision: null,
  hasUnsavedChanges: false,
  savingProject: false,
  projectSaveError: null,
  dismissProjectSaveError: () => {
    if (get().toastMessage === get().projectSaveError) get().clearToast();
    set({ projectSaveError: null });
  },
  ytTools: null,
  activeRecordTrackId: null,
  activeRecordBeatStart: null,
  activeRecordWavRel: null,
  recordingFailure: null,
  dismissRecordingFailure: () => set({ recordingFailure: null }),
  bpmModal: {
    open: false,
    regionId: null,
    regionName: '',
    detectedBpm: 140,
    halfTimeBpm: 70,
    doubleTimeBpm: 280,
    selectedMultiplier: 1,
    confidence: 0,
    onsetCount: 0,
    detectedKeyRoot: 'C',
    detectedKeyScale: 'Minor',
    keyConfidence: 0,
    altKeyRoot: 'D#',
    altKeyScale: 'Major',
  },
  toastMessage: null,
  toastAction: null,
  stemImports: [],
  stemSaveQueued: false,
  finishStemBatch: id => set(s => ({
    stemImports: s.stemImports.map(job => job.id === id ? { ...job, finishing: true } : job),
  })),
  sessionAudio: null,
  cleanLogicPlayback: false,
  logicPlaybackBusy: false,
  monitoredInserts: new Set<string>(),

  collabStatus: 'disconnected',
  collabRoomCode: null,
  collabInviteUrl: null,
  collabSelfPeerId: null,
  collabDisplayName: 'Producer',
  collabPeers: [],
  collabMultiplayerView: true,
  collabError: null,
  collabLastActivity: null,

  bootstrapApp: async () => {
    engineBridge.bindStateProvider(
      () => {
        const s = get();
        return {
          bundleDir: s.currentBundleDir,
          cleanLogicPlayback: s.cleanLogicPlayback,
          monitoredInserts: s.monitoredInserts,
          bpm: s.bpm,
          timeSigNum: s.timeSigNum,
          isPlaying: s.isPlaying,
          isRecording: s.isRecording,
          playheadBeats: engineBridge.getLatestFrame().playheadBeats,
          loopEnabled: s.loopEnabled,
          loopStartBeat: s.loopStartBeat,
          loopEndBeat: s.loopEndBeat,
          metronomeEnabled: s.metronomeEnabled,
          lowLatencyMode: s.lowLatencyMode,
          monoCheck: s.monoCheck,
          tracks: s.tracks,
          regions: midiKeys.playback(s.regions),
          referenceTrack: s.referenceTrack,
        };
      },
      (beat) => {
        const st = get();
        if (st.isPlaying && beat < 0) {
          // unused guard
        }
      }
    );

    if (!(useDawStore as unknown as { __monolithSubAttached?: boolean }).__monolithSubAttached) {
      (useDawStore as unknown as { __monolithSubAttached?: boolean }).__monolithSubAttached = true;
      useDawStore.subscribe((curr, prev) => {
        // A lyric, section marker or monitor switch changes the saved
        // document but must not rebuild every track and plug-in while playing.
        const graphChanged =
          curr.tracks !== prev.tracks ||
          curr.regions !== prev.regions ||
          curr.bpm !== prev.bpm ||
          curr.timeSigNum !== prev.timeSigNum ||
          curr.loopEnabled !== prev.loopEnabled ||
          curr.loopStartBeat !== prev.loopStartBeat ||
          curr.loopEndBeat !== prev.loopEndBeat ||
          curr.audioSettings.sampleRate !== prev.audioSettings.sampleRate ||
          !sameReferenceSource(curr.referenceTrack, prev.referenceTrack);
        if (
          graphChanged ||
          curr.notebook !== prev.notebook ||
          curr.referenceTrack !== prev.referenceTrack ||
          curr.projectTitle !== prev.projectTitle ||
          curr.keyRoot !== prev.keyRoot || curr.keyScale !== prev.keyScale ||
          curr.timeSigDen !== prev.timeSigDen || curr.sourceBeats !== prev.sourceBeats ||
          curr.audioSettings.bitDepth !== prev.audioSettings.bitDepth
        ) {
          projectRevision++;
          if (!curr.hasUnsavedChanges) {
            set({ hasUnsavedChanges: true });
          }
          if (graphChanged) scheduleEngineSync(false);
        }
      });
    }

    const withStepTimeout = <T>(p: Promise<T>, fallback: T, ms = 5000): Promise<T> =>
      Promise.race([
        p.catch(() => fallback),
        new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms)),
      ]);

    try {
      set({
        bootStageLabel: isAndroidTauriRuntime()
          ? 'Connecting device audio and MIDI...'
          : 'Connecting WASAPI and MIDI Supervisor...',
        bootProgressPct: 34,
      });
      await withStepTimeout(engineBridge.start(), undefined, 4000);
      engineBridge.subscribeMidi((evt) => {
        get().handleIncomingMidiEvent(evt);
      });
      // The initial instrument is already selected before the first click.
      if (isTauriRuntime()) get().updateMidiRouting({});

      set({ bootStageLabel: 'Scanning Audio Hardware & Workspace...', bootProgressPct: 58 });
      await Promise.all([
        withStepTimeout(get().refreshHardwareInventory(), undefined, 4500),
        withStepTimeout(get().refreshWorkspaceStatus(), undefined, 4500),
        withStepTimeout(get().refreshYtTools(), undefined, 4000),
        withStepTimeout(get().refreshUpdatePrefs(), undefined, 3000),
      ]);

      if (isTauriRuntime()) {
        set({
          bootStageLabel: isAndroidTauriRuntime()
            ? 'Loading built-in studio effects...'
            : 'Scanning VST3 / CLAP and stock DSP racks...',
          bootProgressPct: 80,
        });
        if (!isAndroidTauriRuntime()) await withStepTimeout(get().scanExternalPlugins(), undefined, 4500);
        set({
          workspaceModalOpen: true,
          workspaceModalMode: get().workspace?.needs_setup ? 'setup' : 'hub',
        });
        const launchPath = await engineBridge.launchProjectPath();
        if (launchPath) {
          try { await get().openProjectPath(launchPath); }
          catch (error) {
            // A transient toast can disappear underneath the launch screen.
            const message = error instanceof Error ? error.message : String(error);
            set({ launchOpenError: 'Could not open the selected project. ' + message });
          }
        }
        if (!get().currentBundleDir) await scheduleEngineSync(true);
        // Background non-blocking startup check against GitHub Releases
        const prefs = get().updatePrefs;
        if (prefs.auto_check_updates && !prefs.never_ask_updates) {
          void get().checkForAppUpdates(false);
        }
      } else {
        scheduleEngineSync(true);
      }
    } catch (err) {
      console.warn('[Monolith] Non-fatal startup bootstrap error:', err);
      scheduleEngineSync(true);
    } finally {
      set({ bootStageLabel: 'Studio Ready', bootProgressPct: 100, bootReady: true });
    }
  },

  refreshWorkspaceStatus: async () => {
    const request = ++workspaceRequest;
    let ws = await engineBridge.getWorkspaceStatus();
    // Android supports one app-private workspace. Prepare it before first save.
    if (request === workspaceRequest && isAndroidTauriRuntime() && ws.needs_setup && ws.suggested_default) {
      try {
        ws = await engineBridge.initializeWorkspace(ws.suggested_default, true);
      } catch {
        // Keep the setup dialog available for a manual retry.
      }
    }
    if (request === workspaceRequest) set({ workspace: ws });
  },

  initializeProjectsFolder: async (rootDir, installTemplates) => {
    const ws = await engineBridge.initializeWorkspace(rootDir, installTemplates);
    set({
      workspace: ws,
      workspaceModalOpen: false,
      workspaceModalMode: 'hub',
    });
    const pending = get().pendingImport;
    if (pending) {
      set({ pendingImport: null });
      await get().openProjectPath(pending.path, pending.format);
      return;
    }
    get().showToast(`Projects folder active: ${ws.projects_root ?? rootDir}`);
  },

  refreshPluginEdits: () => {
    const { currentBundleDir, currentDocumentRevision, tracks } = get();
    const probe = engineBridge.checkNativePluginEdits(tracks);
    if (!probe) return;
    const generation = projectGeneration;
    const changed = trackDocumentEdits();
    return probe.then(status => {
      if (generation !== projectGeneration || currentBundleDir !== get().currentBundleDir ||
          currentDocumentRevision !== get().currentDocumentRevision || changed()) {
        throw new Error('The session changed while checking plug-ins. Review your latest edits and try again.');
      }
      if (status === 'unverified') return 'A plug-in did not return its settings. Retry the check before saving.';
      if (status === 'edited' && !get().hasUnsavedChanges) set({ hasUnsavedChanges: true });
    });
  },

  createProjectFromTemplate: async (templateBundleDir, projectName) => {
    requireIdleProjectFiles();
    const name = projectName.trim();
    if (!name) throw new Error('Enter a project name.');
    const generation = projectGeneration;
    const source = get().currentBundleDir;
    const changed = trackDocumentEdits();
    const current = () => generation === projectGeneration && source === get().currentBundleDir;
    // The creation itself owns one writer slot. A Save queued behind it
    // must not lose its project generation when this operation switches.
    const saveQueued = () => writeCount > 1;
    const stale = () => !current() || changed() || saveQueued() || get().updatingNow || get().saveModalOpen ||
      !!recordingBlocker() || !!importBlocker() || get().editRecoveryBusy;
    const stopBeforeCopy = () => {
      if (!stale()) return false;
      if (current()) get().showToast(saveQueued()
        ? 'The template did not open. Finish saving your current project, then try again.'
        : 'The session changed. Review your latest edits before switching.');
      return true;
    };
    return orderedSave(async () => {
      if (stopBeforeCopy()) return;
      let templateRevision: string | null = null;
      if (templateBundleDir) {
        // Validate the exact on-disk document before asking to leave the song.
        // The copy must use this same folder and manifest after confirmation.
        try {
          const template = await engineBridge.loadProjectBundle(templateBundleDir, true);
          if (!template.manifest_revision || !sameBundlePath(template.bundle_dir, templateBundleDir)) {
            throw new Error('Could not verify the selected template folder.');
          }
          readProjectManifest(template.project_json);
          templateRevision = template.manifest_revision;
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new Error('Cannot use this template. Choose another template or restore a valid copy. Your project was not changed. ' + reason);
        }
        if (stopBeforeCopy()) return;
      }
      const probe = get().refreshPluginEdits();
      const warning = probe && await probe;
      if (probe && stopBeforeCopy()) return;
      if ((warning || get().hasUnsavedChanges) && !await engineBridge.confirmProjectSwitch(warning)) return;
      if (stopBeforeCopy()) return;
      // The worker stages and publishes a standalone copy. Only an accepted
      // result can replace the session, update Resume or clear recovery.
      const created = await engineBridge.createProject(templateBundleDir, name, true, templateRevision);
      if (stale()) {
        refreshAfterSave();
        if (current()) get().showToast('Copy created in Projects. Your current project stayed open.');
        return;
      }
      if (!created.bundle_dir || !created.manifest_revision || sameBundlePath(created.bundle_dir, templateBundleDir) ||
          sameBundlePath(created.bundle_dir, source)) {
        throw new Error('Could not verify the new project folder. Your current project stayed open.');
      }
      // Check the final native response too: a malformed result must never
      // reach the renderer's project state or advance workspace history.
      const doc = readProjectManifest(created.project_json);
      const parsed = get().importMonoBundleJson(doc);
      if (!parsed.ok) throw new Error(parsed.error ?? 'Failed parsing created project bundle.');
      if (get().isPlaying) get().stop();
      engineBridge.setPlayheadBeats(0);
      set({
        currentBundleDir: created.bundle_dir, currentDocumentRevision: created.manifest_revision,
        scratchBundleDir: null, projectNamedByUser: true,
        hasUnsavedChanges: false, workspaceModalOpen: false,
      });
      void get().prepareSessionAudio();
      try {
        await engineBridge.recordCreatedProject(created.bundle_dir);
      } catch (error) {
        if (projectGeneration === generation + 1 && get().currentBundleDir === created.bundle_dir) {
          get().showToast('Project opened, but workspace history could not be updated: ' + String(error));
        }
      }
      refreshAfterSave();
    });
  },

  // File > Project files used to bypass the open confirmation entirely.
  // File reads, native prompts and media copies can all finish after edits.
  openProjectFile: async (input, imported) => {
    requireIdleProjectFiles();
    const selectedPath = typeof input === 'string' ? input : null;
    const file = typeof input === 'string' ? undefined : input;
    const library = get().workspaceModalOpen;
    const generation = projectGeneration;
    const source = get().currentBundleDir;
    const modal = get().bundleModalOpen;
    const restart = file && 'project_json' in file ? file : null;
    const changed = trackDocumentEdits();
    const checkCurrent = () => {
      requireIdleProjectFiles(true);
      if (generation !== projectGeneration || source !== get().currentBundleDir || changed() ||
          (modal && !get().bundleModalOpen) || ((library || restart) && !get().workspaceModalOpen) ||
          bundleLoads || get().updatingNow || get().editRecoveryBusy || get().saveModalOpen) {
        throw new Error('The session changed. Your latest changes stayed open. Try again.');
      }
    };
    const requireSavedImportSource = (warning?: string) => {
      if (!warning && !get().hasUnsavedChanges && !get().commandHistory.activeTransaction) return;
      throw new Error((warning ? warning + ' ' : '') +
        'Save your current project before opening this import. Then try again from Projects.');
    };
    return orderedSave(async () => {
      checkCurrent();
      const folder = file ? null : selectedPath ?? await engineBridge.pickMonoBundle(get().workspace?.projects_root);
      if (!file && !folder) return;
      checkCurrent();
      let disk = folder ? await engineBridge.loadProjectBundle(folder, true) : null;
      const raw = file && 'text' in file ? await file.text() : restart?.project_json ?? disk?.project_json;
      checkCurrent();
      if (!raw || (folder && !disk?.manifest_revision)) throw new Error('Missing project manifest or revision.');
      if (folder && disk) {
        // A shell-opened .monolith or project.json binds to its containing
        // directory. A folder selection must never resolve to a different song.
        const selected = workspacePath(folder);
        const returned = workspacePath(disk.bundle_dir);
        const containing = selected.replace(/\/(?:[^/]+\.monolith|project\.json)$/, '');
        if (!returned || (selected !== returned && containing !== returned)) {
          throw new Error('The selected file does not belong to this project folder. Choose the original .mono folder.');
        }
      }
      if (imported && disk?.manifest_revision !== imported.manifestRevision) {
        throw new Error('The imported project moved or changed. Your current session stayed open.');
      }
      let doc = readProjectManifest(raw);
      let media: string | null = null;
      if (file && manifestUsesMedia(doc)) {
        if (!isTauriRuntime()) throw new Error('Use the desktop app to import a manifest with audio.');
        media = await engineBridge.pickFolder(
          'Choose the original .mono folder to copy this backup’s audio into a new project',
          get().workspace?.projects_root,
        );
        if (!media) return;
        checkCurrent();
      }
      if (imported) {
        // This receipt-bound shortcut must not offer to discard edits. An
        // external move can still race a successful filesystem check.
        requireSavedImportSource();
      } else {
        const probe = get().refreshPluginEdits();
        const warning = probe && await probe;
        if (probe) checkCurrent();
        if (warning || get().hasUnsavedChanges) {
          if (!await engineBridge.confirmProjectSwitch(warning)) return;
          checkCurrent();
          // A second window may have saved or replaced the destination
          // while the discard prompt was waiting. Do not open a stale read.
          if (folder && disk) {
            const latest = await engineBridge.loadProjectBundle(folder, true);
            checkCurrent();
            if (latest.manifest_revision !== disk.manifest_revision || latest.bundle_dir !== disk.bundle_dir) {
              throw new Error('The selected project changed. Your edits stayed open. Choose the folder again.');
            }
          }
        }
      }
      if (restart) {
        // A second window could have saved this draft while the dialog was open.
        const current = await engineBridge.loadRecoverySession();
        checkCurrent();
        if (!restart.revision || current?.revision !== restart.revision || current.project_json !== raw) {
          throw new Error('The restart backup changed. Your edits stayed open. Reopen Projects to refresh.');
        }
      }
      if (media) {
        const same = sameBundlePath(media, source);
        const expected = same ? get().currentDocumentRevision : null;
        if (same && !expected) throw new Error('Reopen the original project to verify its audio folder.');
        disk = await engineBridge.importManifestCopy(media, raw, expected);
        checkCurrent();
        if (!disk.bundle_dir || !disk.manifest_revision || sameBundlePath(disk.bundle_dir, media) || sameBundlePath(disk.bundle_dir, source)) {
          throw new Error('The imported session needs a separate working folder.');
        }
        doc = readProjectManifest(disk.project_json);
      } else if (file) {
        // Standalone JSON has no native source or destination. New insert
        // IDs prevent a previous instance from masking the imported preset.
        for (const track of doc.tracks) {
          for (const insert of track.inserts) insert.id = crypto.randomUUID();
        }
      }
      if (imported && disk) {
        await engineBridge.verifyPublishedProjectImport(disk.bundle_dir, imported.manifestRevision, imported.mediaRevision);
        checkCurrent();
        // A vendor editor may have been opened or changed independently of
        // the document while the destination was being checked. Finish that
        // probe as the last await before applying the new session.
        const probe = get().refreshPluginEdits();
        const warning = probe && await probe;
        if (probe) checkCurrent();
        requireSavedImportSource(warning);
      }
      const parsed = get().importMonoBundleJson(doc);
      if (!parsed.ok) throw new Error(parsed.error);
      if (get().isPlaying) get().stop();
      const playhead = parsed.playheadBeat ?? 0;
      engineBridge.setPlayheadBeats(Number.isFinite(playhead) ? playhead : 0);
      const directory = disk?.bundle_dir ?? null;
      set({
        currentBundleDir: directory, currentDocumentRevision: disk?.manifest_revision ?? null,
        scratchBundleDir: file ? directory : null, projectNamedByUser: !file,
        restartRevision: restart?.revision ?? null,
        hasUnsavedChanges: !!file, workspaceModalOpen: false, bundleModalOpen: false,
      });
      void get().prepareSessionAudio();
      if (!disk) return;
      try {
        await engineBridge.recordOpenedBundle(disk.bundle_dir, disk.manifest_revision);
      } catch (error) {
        if (generation + 1 === projectGeneration) get().showToast('Opened project, but Recents could not be updated: ' + String(error));
      }
      refreshAfterSave();
    });
  },

  pendingImport: null,
  openProjectPath: async (path, logicFolder = false) => {
    requireIdleProjectFiles();
    const fl = logicFolder === 'fl' || /\.flp$/i.test(path);
    const logic = !fl && (logicFolder || /\.logicx(?:[\\/]|$)|(?:^|[\\/])ProjectData$/i.test(path));
    if (logic || fl) {
      if (get().logicPlaybackBusy) throw new Error('Let the playback switch finish before importing.');
      if (foreignImport) throw new Error(`A ${foreignImport} project import is already running.`);
      const format = fl ? 'FL Studio' : 'Logic';
      foreignImport = format;
      const generation = projectGeneration;
      const source = get().currentBundleDir;
      const revision = get().currentDocumentRevision;
      const projects = get().workspace?.projects_root;
      const changed = trackDocumentEdits();
      const stale = () => generation !== projectGeneration || source !== get().currentBundleDir || revision !== get().currentDocumentRevision ||
        projects !== get().workspace?.projects_root || changed() ||
        get().updatingNow || get().editRecoveryBusy || get().saveModalOpen || !!bundleLoads ||
        !!recordingBlocker() || !!importBlocker() || !!saveBlocker();
      const checkCurrent = () => {
        if (stale()) throw new Error(`The session changed. Your latest edits stayed open. Try the ${format} import again.`);
      };
      // Only a pristine scratch can auto-open. Keeping every existing
      // editing session intact also preserves its Undo/Redo and live hosts.
      const keepsCurrentSession = () => {
        const active = get();
        return !!(active.currentBundleDir || active.scratchBundleDir || active.projectNamedByUser ||
          active.restartRevision || active.hasUnsavedChanges || active.canUndo || active.canRedo ||
          active.commandHistory.activeTransaction || active.isPlaying);
      };
      let keepCurrent = keepsCurrentSession();
      const activate = async (dir: string, bundle: MonoProjectBundle, receipt: string, mediaReceipt: string) => {
        // Verify a usable copy without setting Recents or replacing the graph.
        try {
          await engineBridge.verifyPublishedProjectImport(dir, receipt, mediaReceipt);
        } catch (error) {
          refreshAfterSave();
          throw new Error(`${format} import could not open. Your current session stayed open. ${String(error)}`);
        }
        if (keepCurrent || keepsCurrentSession() || stale()) {
          refreshAfterSave();
          get().showToast(`${format} import saved as a separate project. Your current session stayed open.`, {
            label: 'Open imported project',
            run: () => {
              void get().openProjectFile(dir, { manifestRevision: receipt, mediaRevision: mediaReceipt })
                .catch(error => get().showToast(error instanceof Error ? error.message : String(error)));
            },
          });
          return;
        }
        await get().openProjectBundle(dir, bundle, receipt);
        const accepted = () => projectGeneration === generation + 1 && get().currentBundleDir === dir;
        if (!accepted()) return;
        try {
          await engineBridge.recordOpenedBundle(dir, receipt);
        } catch (error) {
          if (accepted()) get().showToast(`${format} project opened, but Recents could not be updated: ${String(error)}`);
        }
        refreshAfterSave();
      };
      try {
        const probe = get().refreshPluginEdits();
        const warning = probe && await probe;
        if (probe) checkCurrent();
        keepCurrent ||= !!warning || keepsCurrentSession();
        if (!projects) {
          set({ pendingImport: {path, format: fl ? 'fl' : true}, workspaceModalOpen: true, workspaceModalMode: 'setup' });
          return;
        }
        if ((warning || get().hasUnsavedChanges) && !await engineBridge.confirmSeparateProjectImport(format, warning)) return;
        checkCurrent();
        if (fl) {
          const { importFlProject } = await import('../engine/flProject');
          checkCurrent();
          const saved = await importFlProject(path, get().externalPlugins, projects, checkCurrent);
          if (saved) await activate(saved.dir, saved.bundle, saved.revision, saved.mediaRevision);
        } else {
          const { importLogicProject } = await import('../engine/logicProject');
          checkCurrent();
          await importLogicProject(path, get().externalPlugins, checkCurrent, activate);
        }
      } finally {
        foreignImport = null;
      }
      return;
    }
    // Library, Resume, Open File and shell launch all use the same guarded
    // native selection. Foreign importers keep their own completed outputs.
    await get().openProjectFile(path);
  },

  openProjectBundle: async (bundleDir, saved, revision) => {
    requireIdleProjectFiles();
    // A successful Logic save already registered the bundle and its audio cache.
    let raw: string | MonoProjectBundle | undefined = saved;
    if (raw == null) {
      ++bundleLoads;
      try {
        const loaded = await engineBridge.loadProjectBundle(bundleDir);
        bundleDir = loaded.bundle_dir;
        raw = loaded.project_json;
        revision = loaded.manifest_revision;
      } finally { --bundleLoads; }
    }
    if (/\.monolith$|[\\/]project\.json$/i.test(bundleDir)) {
      bundleDir = bundleDir.slice(0, Math.max(bundleDir.lastIndexOf('/'), bundleDir.lastIndexOf('\\')) + 1);
      if (bundleDir.length > 3) bundleDir = bundleDir.replace(/[\\/]$/, '');
    }
    const parsed = get().importMonoBundleJson(raw);
    if (!parsed.ok) {
      throw new Error(parsed.error ?? 'Corrupted .mono project manifest.');
    }
    if (get().isPlaying) {
      get().stop();
    }
    const savedBeat = parsed.playheadBeat ?? 0;
    engineBridge.setPlayheadBeats(Number.isFinite(savedBeat) ? Math.max(0, savedBeat) : 0);
    // A folder explicitly opened from disk is an existing project,
    // even when the artist chose the default session name.
    set({
      currentBundleDir: bundleDir,
      currentDocumentRevision: revision ?? null,
      scratchBundleDir: null,
      projectNamedByUser: true,
      hasUnsavedChanges: false,
      workspaceModalOpen: false,
      ...syncHistoryFlags(clearHistory(get().commandHistory)),
    });
    // Cancel the subscription's pending sync before yielding. Scanning every
    // project in the workspace must never hold the import dialog open.
    const ready = get().prepareSessionAudio();
    void get().refreshWorkspaceStatus().catch(error => console.warn('Project list refresh failed', error));
    let timer: ReturnType<typeof setTimeout>;
    const background = new Promise<void>(resolve => { timer = setTimeout(resolve, 3000); });
    await Promise.race([ready, background]).finally(() => clearTimeout(timer));
  },

  toggleLogicPlayback: async () => {
    const s = get();
    if (s.logicPlaybackBusy || foreignImportRunning() || s.updatingNow || s.editRecoveryBusy || s.savingProject || bundleLoads ||
        s.isRecording || recordingBusy() || s.sessionAudio?.phase === 'preparing' ||
        !s.tracks.some(t => t.logicProjectData != null)) return;
    const generation = projectGeneration;
    const current = () => generation === projectGeneration && s.currentBundleDir === get().currentBundleDir;
    if (s.isPlaying) s.stop();
    set({ logicPlaybackBusy: true });
    try {
      let edited = false;
      if (!s.cleanLogicPlayback && isTauriRuntime() &&
          s.tracks.some(t => t.inserts.some(p => p.kind === 'external' && p.externalPath))) {
        const staged = await sequenceCapture(() => engineBridge.captureRetiringPlugins(s.tracks));
        if (!staged || !current()) return;
        if (get().tracks !== s.tracks || get().savingProject || get().updatingNow || get().editRecoveryBusy ||
            foreignImportRunning() || bundleLoads || get().isRecording || recordingBusy()) {
          get().showToast('The session changed. Check your latest edits and retry the playback switch.');
          return;
        }
        staged.accept();
        edited = staged.edited;
      }
      set({ cleanLogicPlayback: !s.cleanLogicPlayback, monitoredInserts: new Set<string>(),
        openPluginWindows: [], hasUnsavedChanges: get().hasUnsavedChanges || edited });
      await get().prepareSessionAudio();
    } catch (error) {
      if (current()) get().showToast('Full mix kept. Check the plug-in and retry clean playback. ' + String(error));
    } finally {
      if (generation === projectGeneration) set({ logicPlaybackBusy: false });
    }
  },

  prepareSessionAudio: async () => {
    const request = ++openingSession;
    const started = Date.now();
    set({ sessionAudio: { phase: 'preparing', started } });
    try {
      await scheduleEngineSync(true, true);
      if (request !== openingSession) return;
      set({ sessionAudio: { phase: 'checking', started } });
      await engineBridge.confirmSessionAudio();
      if (request !== openingSession) return;
      set({ sessionAudio: null });
      get().showToast(get().cleanLogicPlayback
        ? 'Audio ready · Clean playback · Open an insert to hear it'
        : `Audio ready · ${get().projectTitle}`);
    } catch (error) {
      if (request === openingSession) {
        set({ sessionAudio: { phase: 'error', started, error: String(error) } });
      }
    }
  },

  ensureWorkingBundleDir: async () => {
    const existing = get().currentBundleDir;
    if (existing) return existing;
    const generation = projectGeneration;
    if (scratchCreation?.generation === generation) return scratchCreation.pending;
    const pending = (async () => {
      const ws = get().workspace ?? (await engineBridge.getWorkspaceStatus());
      if (generation !== projectGeneration) return null;
      if (!ws.projects_root) {
        set({ workspaceModalOpen: true, workspaceModalMode: 'setup' });
        return null;
      }
      const rawTitle = get().projectTitle.trim();
      const scratchName =
        rawTitle && rawTitle !== 'Empty Studio Session' ? rawTitle : 'Untitled Session';
      // A provisional folder must not take over Resume if another song
      // wins the race while its worker is still creating the bundle.
      const created = await engineBridge.createProject(null, scratchName, true);
      if (generation !== projectGeneration) return null;
      if (get().currentBundleDir) return get().currentBundleDir;
      set({
        currentBundleDir: created.bundle_dir,
        currentDocumentRevision: created.manifest_revision,
        scratchBundleDir: created.bundle_dir,
        projectNamedByUser: false,
      });
      const current = () => generation === projectGeneration && get().currentBundleDir === created.bundle_dir;
      if (!current()) return null;
      try {
        await engineBridge.recordCreatedProject(created.bundle_dir);
      } catch (error) {
        // History is ancillary: the scratch already exists and is usable.
        console.warn('Could not register working project', error);
      }
      if (!current()) return null;
      refreshAfterSave();
      return created.bundle_dir;
    })();
    scratchCreation = { generation, pending };
    try {
      return await pending;
    } finally {
      if (scratchCreation?.pending === pending) scratchCreation = null;
    }
  },

  editRecoveryEnabled: isTauriRuntime() && readEditRecoveryPreference(),
  editRecoveryBusy: false,
  editRecoveryError: null,
  lastEditRecoveryAt: null,

  setEditRecoveryEnabled: enabled => {
    const persisted = isTauriRuntime() && writeEditRecoveryPreference(enabled);
    // Even toggling off and immediately on invalidates a pending capture.
    ++recoveryEpoch;
    if (!persisted || !enabled) recoveryChanged = null;
    // If preferences are unavailable, never start an unconfirmed background write.
    set({
      editRecoveryEnabled: persisted && enabled,
      editRecoveryError: persisted ? null : 'Could not save the local recovery preference.',
    });
  },

  captureEditRecovery: async (manual = false) => {
    const generation = projectGeneration;
    const epoch = recoveryEpoch;
    const directory = get().currentBundleDir;
    const current = () => generation === projectGeneration && epoch === recoveryEpoch &&
      directory === get().currentBundleDir && get().editRecoveryEnabled;
    const eligible = () => {
      const s = get();
      return current() && s.hasUnsavedChanges && !s.isPlaying && !recordingBlocker() &&
        !s.stemImports.length && !s.savingProject && !s.updatingNow && !s.saveModalOpen &&
        !s.commandHistory.activeTransaction && !s.sessionAudio && (manual || !s.workspaceModalOpen);
    };
    if (!isTauriRuntime() || get().editRecoveryBusy || !eligible()) return null;
    if (!manual && recoveryChanged && !recoveryChanged()) return null;

    set({ editRecoveryBusy: true });
    try {
      // Share only the plug-in capture queue with Save. Copying WAVs runs
      // on a native worker and cannot stall a later manual save.
      const changed = trackDocumentEdits();
      const bundle = await sequenceCapture(async () =>
        eligible() ? engineBridge.snapshotProjectPlugins(get().exportMonoBundleJson()) : null);
      if (!bundle || !eligible() || changed()) return null;
      recoverySession ??= crypto.randomUUID().replaceAll('-', '');
      const result = await engineBridge.saveEditRecovery(
        recoverySession, directory, JSON.stringify(bundle), get().currentDocumentRevision,
      );
      if (!current()) return null;
      recoveryChanged = changed;
      set({ editRecoveryError: null, lastEditRecoveryAt: result.savedAt });
      return result;
    } catch (err) {
      if (current()) {
        const message = err instanceof Error ? err.message : String(err);
        if (!manual && get().editRecoveryError !== message) {
          get().showToast('Recovery copy failed. Check Projects > Recovery.');
        }
        set({ editRecoveryError: message });
      }
      return null;
    } finally {
      set({ editRecoveryBusy: false });
    }
  },

  restoreEditRecovery: async id => {
    requireIdleProjectFiles();
    if (get().editRecoveryBusy) throw new Error('Let the current recovery copy finish first.');
    const generation = projectGeneration;
    const directory = get().currentBundleDir;
    const changed = trackDocumentEdits();
    const stale = () => generation !== projectGeneration || directory !== get().currentBundleDir ||
      changed() || get().updatingNow || !!recordingBlocker() || !!importBlocker() || !!saveBlocker();
    set({ editRecoveryBusy: true });
    try {
      const probe = get().refreshPluginEdits();
      const warning = probe && await probe;
      if (stale()) return;
      if ((warning || get().hasUnsavedChanges) && !await engineBridge.confirmProjectSwitch(warning)) return;
      if (stale()) return;
      const recovered = await engineBridge.restoreEditRecovery(id);
      // The worker returns the manifest without changing Recents. An
      // abandoned copy belongs in Projects, never in Resume project.
      if (stale()) {
        refreshAfterSave();
        get().showToast('Recovery copy created in Projects. The active song changed, so it stayed open.');
        return;
      }
      const parsed = parseMonoProjectBundle(recovered.project_json);
      if (!parsed.ok) throw new Error(parsed.error);
      await get().openProjectBundle(recovered.bundle_dir, parsed.bundle, recovered.manifest_revision);
      if (projectGeneration !== generation + 1 || get().currentBundleDir !== recovered.bundle_dir) return;
      try {
        await engineBridge.recordOpenedEditRecovery(recovered.bundle_dir);
        refreshAfterSave();
      } catch (error) {
        get().showToast('Recovery opened, but Recents could not be updated: ' + String(error));
      }
    } finally {
      set({ editRecoveryBusy: false });
    }
  },

  saveCurrentProject: async (silent = false) => {
    const generation = projectGeneration;
    if (finalizingTake && !(await finalizingTake)) return false;
    if (generation !== projectGeneration) return false;
    if (get().stemImports.length) return silent ? false : saveAfterImports();
    return orderedSave(async () => {
      if (generation !== projectGeneration) return false;
      const blocked = recordingBlocker() ?? importBlocker();
      if (blocked) {
        if (!silent) get().showToast(blocked);
        return false;
      }
      if (!isTauriRuntime()) {
        if (!silent) set({ saveModalOpen: true, saveModalMode: 'first-save' });
        return false;
      }
      let bundleDir = get().currentBundleDir;
      const current = () => generation === projectGeneration && get().currentBundleDir === bundleDir;
      try {
        if (!bundleDir && !silent) {
          const workspace = get().workspace ?? await engineBridge.getWorkspaceStatus();
          if (!current()) return false;
          if (!workspace.projects_root) {
            set({ workspaceModalOpen: true, workspaceModalMode: 'setup' });
            get().showToast('Choose a Projects Folder before saving to disk.');
            return false;
          }
        }
        if (!silent && (!bundleDir || !get().projectNamedByUser)) {
          set({ saveModalOpen: true, saveModalMode: 'first-save' });
          return false;
        }
        if (!bundleDir) {
          bundleDir = await get().ensureWorkingBundleDir();
          if (!bundleDir || !current()) return false;
        }
        // Seal before capture, not after the native write. Later typing
        // belongs to a new undo step even during a slow plug-in snapshot.
        if (!silent) markManualSave();
        const changed = trackDocumentEdits();
        const bundle = await engineBridge.snapshotProjectPlugins(get().exportMonoBundleJson());
        if (!current()) return false;
        const saved = await engineBridge.saveProjectBundle(
          bundleDir, JSON.stringify(bundle, null, 2), get().currentDocumentRevision,
        );
        if (!current()) return false;
        const newer = changed();
        if (get().projectSaveError) get().dismissProjectSaveError();
        engineBridge.acceptSavedPluginEdits(bundle);
        set({ hasUnsavedChanges: newer, currentDocumentRevision: saved.manifest_revision });
        refreshAfterSave();
        if (!silent) get().showToast(newer
          ? 'Saved the previous version. Newer edits are still unsaved.'
          : 'Saved "' + bundle.session.title + '" to disk');
        const { restartRevision, projectNamedByUser } = get();
        if (!newer && projectNamedByUser && restartRevision) await retireRestartBackup(generation, restartRevision);
        return true;
      } catch (err) {
        if (current()) {
          const message = 'Save failed: ' + (err instanceof Error ? err.message : String(err));
          set({ hasUnsavedChanges: true, projectSaveError: message });
          if (!silent) get().showToast(message);
        }
        return false;
      }
    });
  },

  requestSaveProject: async () => get().saveCurrentProject(false),

  openSaveModal: (mode) => {
    if (finalizingTake) {
      void finalizingTake.then(ok => { if (ok) get().openSaveModal(mode); });
      return;
    }
    const blocked = recordingBlocker() ?? importBlocker();
    if (blocked) return get().showToast(blocked);
    set({ saveModalOpen: true, saveModalMode: mode });
  },

  closeSaveModal: () => set({ saveModalOpen: false }),

  confirmSaveProject: async ({ mode, projectName, targetParentDir }) => {
    const generation = projectGeneration;
    if (finalizingTake) await finalizingTake;
    return orderedSave(async () => {
      const currentDir = get().currentBundleDir;
      const requireCurrent = () => {
        if (generation !== projectGeneration || get().currentBundleDir !== currentDir) {
          throw new Error('The session changed while saving. The active project was not replaced.');
        }
      };
      requireCurrent();
      requireIdleProjectFiles(true);
      const cleanName = projectName.trim();
      if (!cleanName) throw new Error('Enter a project name.');
      if (!isTauriRuntime()) {
        if (mode !== 'save-copy') {
          set({ projectTitle: cleanName, projectNamedByUser: true, hasUnsavedChanges: false });
        }
        set({ saveModalOpen: false });
        get().showToast((mode === 'save-copy' ? 'Prepared copy "' : 'Named project "') + cleanName + '" (browser preview mode)');
        return cleanName;
      }

      if (!targetParentDir) {
        const ws = get().workspace ?? await engineBridge.getWorkspaceStatus();
        requireCurrent();
        if (!ws.projects_root) {
          set({ workspaceModalOpen: true, workspaceModalMode: 'setup', saveModalOpen: false });
          throw new Error('Choose a Projects Folder before saving to disk.');
        }
      }

      const isCopy = mode === 'save-copy';
      markManualSave();
      const changed = trackDocumentEdits();
      const bundle = await engineBridge.snapshotProjectPlugins(get().exportMonoBundleJson(cleanName));
      requireCurrent();
      requireIdleProjectFiles(true);
      const saved = await engineBridge.saveProjectAs({
        sourceBundleDir: currentDir, targetParentDir, projectName: cleanName,
        projectJson: JSON.stringify(bundle, null, 2), switchActive: !isCopy,
        expectedRevision: get().currentDocumentRevision,
        namingScratch: mode === 'first-save' && !!currentDir && !get().projectNamedByUser &&
          currentDir === get().scratchBundleDir,
      });
      requireCurrent();
      if (!isCopy) {
        engineBridge.acceptSavedPluginEdits(bundle);
        const newer = changed();
        if (saved.bundle_dir !== currentDir) {
          recoverySession = null;
          recoveryChanged = null;
          set({ lastEditRecoveryAt: null, editRecoveryError: null });
        }
        set({
          projectTitle: cleanName, currentBundleDir: saved.bundle_dir, scratchBundleDir: null,
          currentDocumentRevision: saved.manifest_revision,
          projectNamedByUser: true, saveModalOpen: false,
        });
        if (get().projectSaveError) get().dismissProjectSaveError();
        set({ hasUnsavedChanges: newer });
        void scheduleEngineSync(true);
        get().showToast(newer
          ? 'Saved "' + cleanName + '". Newer edits are still unsaved.'
          : 'Saved "' + cleanName + '"');
        const { restartRevision } = get();
        if (!newer && restartRevision) await retireRestartBackup(generation, restartRevision);
      } else {
        set({ saveModalOpen: false });
        get().showToast('Saved copy "' + cleanName + '"');
      }
      refreshAfterSave();
      return saved.bundle_dir;
    });
  },

  saveProjectAsTemplate: async (templateName) => {
    const cleanName = templateName.trim();
    if (!cleanName) throw new Error('Enter a template name.');
    const generation = projectGeneration;
    if (finalizingTake) await finalizingTake;
    return orderedSave(async () => {
      const source = get().currentBundleDir;
      const current = () => generation === projectGeneration && get().currentBundleDir === source;
      const checkSource = () => {
        if (!current()) throw new Error('The session changed. The template was not saved.');
        requireIdleProjectFiles(true);
      };
      checkSource();
      markManualSave();
      const bundle = await engineBridge.snapshotProjectPlugins(get().exportMonoBundleJson(cleanName));
      checkSource();
      const saved = await engineBridge.saveAsTemplate(
        source, cleanName, JSON.stringify(bundle, null, 2), get().currentDocumentRevision,
      );
      if (!current()) return;
      // The template is an independent copy. Never clear the original's
      // dirty flag or save warning, even when catalogue refresh succeeds.
      const ws = get().workspace;
      if (ws) set({ workspace: {
        ...ws, templates: [saved, ...ws.templates.filter(item => item.bundle_dir !== saved.bundle_dir)],
      } });
      refreshAfterSave();
      get().showToast('Saved template "' + cleanName + '"');
    });
  },

  moveWorkspaceBundle: async (bundleDir, confirmed, action = 'trash') => {
    requireIdleProjectFiles();
    const generation = projectGeneration;
    const restore = action === 'restore';
    return orderedSave(async () => {
      requireIdleProjectFiles(true);
      const { workspace, workspaceModalOpen, currentBundleDir, editRecoveryBusy, updatingNow, saveModalOpen } = get();
      if (!workspace || !workspaceModalOpen || !confirmed || confirmed.bundle_dir !== bundleDir ||
          generation !== projectGeneration || bundleLoads || editRecoveryBusy || updatingNow || saveModalOpen ||
          (!restore && !(confirmed.is_template ? workspace.templates : workspace.projects).includes(confirmed))) {
        throw new Error('Review this project in the library and confirm the move again.');
      }
      if (!canMoveWorkspaceItem(workspace.projects_root, confirmed, currentBundleDir, restore)) {
        throw new Error('Only an inactive project or template in this workspace can be moved here.');
      }
      const destination = await engineBridge.moveWorkspaceBundle(bundleDir, confirmed.manifest_revision, currentBundleDir, restore);
      // A completed move must not look like a failed operation if a catalogue
      // rescan is slow or unavailable. Never detach the live song.
      if (get().workspace === workspace) {
        const section = confirmed.is_template ? 'templates' : 'projects';
        const others = workspace[section].filter(row => row.bundle_dir !== (restore ? destination : bundleDir));
        set({ workspace: {
          ...workspace,
          [section]: restore ? [{ ...confirmed, bundle_dir: destination }, ...others] : others,
          last_opened_bundle: workspace.last_opened_bundle === bundleDir ? null : workspace.last_opened_bundle,
        } });
      }
      refreshAfterSave();
    });
  },

  setWorkspaceModalOpen: (open, mode) => {
    const blocked = open && (recordingBlocker() ?? importBlocker() ?? saveBlocker());
    if (blocked) return get().showToast(blocked);
    set((s) => ({
      workspaceModalOpen: open,
      launchOpenError: open ? s.launchOpenError : null,
      pendingImport: open ? s.pendingImport : null,
      workspaceModalMode: mode ?? s.workspaceModalMode,
    }));
  },

  refreshHardwareInventory: async () => {
    const revision = ++midiScanRevision;
    const readAudioRevision = ++audioInventoryRevision;
    const audioChanging = get().audioConfigBusy;
    const [inv, midi] = await Promise.all([
      engineBridge.getAudioInventory(),
      engineBridge.getMidiInputs().then(
        ports => ({ ports, error: null }),
        err => ({ ports: null, error: `Could not refresh MIDI inputs: ${err instanceof Error ? err.message : String(err)}` }),
      ),
    ]);
    // A slow scan must not roll back a newer connection or audio-device result.
    set((s) => {
      const applyMidi = revision === midiScanRevision && s.midiPortBusy === null;
      const applyAudio = !audioChanging && !s.audioConfigBusy && readAudioRevision === audioInventoryRevision;
      return {
        midiPortError: applyMidi ? midi.error : s.midiPortError,
        audioSettings: {
          ...(applyAudio ? withAudioInventory(s.audioSettings, inv) : s.audioSettings),
          midiInputs: applyMidi && midi.ports ? midiInputsFrom(midi.ports) : s.audioSettings.midiInputs,
        },
      };
    });
  },

  refreshYtTools: async () => {
    const ytTools = await engineBridge.getYtToolStatus();
    set({ ytTools });
  },

  installYtTools: async (onProgress) => {
    const ytTools = await engineBridge.installYtTools(onProgress);
    set({ ytTools });
    get().showToast('Installed yt-dlp + ffmpeg into Monolith local bin');
  },

  decodeBandLabStems: async (paths) => {
    if (!isTauriRuntime()) throw new Error('BandLab stem import runs in the MONOLITH app.');
    if (!paths.length) return [];
    const bundleDir = await get().ensureWorkingBundleDir();
    if (!bundleDir) throw new Error('Set your Projects Folder first so imported audio stays organized.');
    const assets: ImportedAudioAsset[] = [];
    const skipped: string[] = [];
    for (const path of paths) {
      const filename = path.split(/[\\/]/).pop() || 'Audio file';
      try {
        const asset = await engineBridge.importLocalAudio(path, bundleDir);
        if (!asset?.wav_relative_path || !Number.isFinite(asset.duration_seconds) || asset.duration_seconds <= 0) {
          throw new Error('No playable audio.');
        }
        assets.push(asset);
      } catch (err) {
        skipped.push(filename + ': ' + (err instanceof Error ? err.message : String(err)));
      }
    }
    if (skipped.length) get().showToast('Skipped ' + skipped.length + ' file' + (skipped.length === 1 ? '' : 's') + '. ' + skipped[0]);
    if (!assets.length) throw new Error(skipped[0] || 'No BandLab stems could be read.');
    return assets;
  },

  commitBandLabStems: async (assets, bpm, mixdownPath) => {
    if (!assets.length) throw new Error('Choose the BandLab stems first.');
    const warning = bandLabLengthWarning(assets);
    const tempo = Math.round(Math.min(260, Math.max(40, bpm || suggestBandLabTempo(assets))) * 10) / 10;
    const patch = placeBandLabStems({ ...get(), bpm: tempo }, assets);
    withHistory('Import BandLab stems', () => set({ ...patch, bpm: tempo }));
    engineBridge.sendTransport('bpm', tempo);
    scheduleEngineSync(true);
    if (mixdownPath) {
      const bundleDir = get().currentBundleDir ?? await get().ensureWorkingBundleDir();
      if (bundleDir) {
        try {
          const ref = await engineBridge.analyzeReferenceAudio(mixdownPath, bundleDir);
          if (ref?.name && /^audio\/[^/\\:]+\.wav$/i.test(ref.wav_relative_path) && Number.isFinite(ref.integrated_lufs)) {
            withHistory('Load BandLab mixdown', () => set(s => ({
              referenceTrack: withReferenceGain({
                ...s.referenceTrack, loaded: true, name: ref.name, filePath: ref.wav_relative_path,
                integratedLufs: ref.integrated_lufs, truePeakDbtp: ref.true_peak_dbtp,
              }),
              hasUnsavedChanges: true,
            })));
          }
        } catch (err) {
          get().showToast('Stems imported. The mixdown could not be loaded: ' + (err instanceof Error ? err.message : String(err)));
        }
      }
    }
    get().showToast(warning
      ? 'Imported ' + assets.length + ' BandLab stems at the start of the song. ' + warning
      : 'Imported ' + assets.length + ' BandLab stems at the start of the song.');
    set({ bandLabModalOpen: false });
  },

  listLibraryLoops: async () => {
    if (!isTauriRuntime()) return [];
    return engineBridge.listLibraryLoops();
  },

  importLibraryLoop: async (path) => {
    if (!isTauriRuntime()) {
      get().showToast('Library loops can be added in the MONOLITH app.');
      return;
    }
    const bundleDir = await get().ensureWorkingBundleDir();
    if (!bundleDir) {
      get().showToast('Set your Projects Folder first so imported audio stays organized.');
      return;
    }
    let asset;
    try {
      asset = await engineBridge.importLibraryLoop(path, bundleDir);
    } catch (err) {
      get().showToast('Could not add that loop: ' + (err instanceof Error ? err.message : String(err)));
      return;
    }
    const startBeat = Math.max(0, engineBridge.getLatestFrame().playheadBeats);
    const patch = placeStemBatch(get(), [asset], startBeat, get().selectedTrackId);
    withHistory('Add loop "' + asset.title + '"', () => set(patch));
    scheduleEngineSync(true);
    get().showToast('Added loop "' + asset.title + '"');
  },

  toggleDrumStep: (pitch, step) => {
    const state = get();
    let track = state.tracks.find(item => item.id === state.selectedTrackId && item.kind === 'midi' && item.synthPatch === 'studio-kit')
      ?? state.tracks.find(item => item.kind === 'midi' && item.synthPatch === 'studio-kit');
    if (!track) {
      get().addTrack('midi');
      const created = get().tracks.find(item => item.id === get().selectedTrackId);
      if (!created || created.kind !== 'midi') return;
      get().updateTrack(created.id, { name: 'Studio Drum Kit', synthPatch: 'studio-kit' });
      get().showToast('Studio Drum Kit ready for the drum grid');
      track = get().tracks.find(item => item.id === created.id);
    }
    if (!track) return;
    let region = state.regions.find(item => item.id === state.selectedRegionId && item.trackId === track!.id && item.kind === 'midi')
      ?? get().regions.find(item => item.trackId === track!.id && item.kind === 'midi');
    if (!region) {
      const id = 'reg_drums_' + crypto.randomUUID();
      const blank: TimelineRegion = {
        id, trackId: track.id, name: 'Drum pattern', kind: 'midi',
        startBeat: 0, durationBeats: 4, offsetBeats: 0, clipGainDb: 0,
        fadeInBeats: 0, fadeOutBeats: 0, fadeInCurve: 0, fadeOutCurve: 0, crossfadeOutBeats: 0,
        color: track.color, muted: false, midiNotes: [],
      };
      set(s => ({ regions: [...s.regions, blank], totalBars: Math.max(s.totalBars, 4) }));
      region = blank;
    }
    const notes = toggleDrumGridStep(region.midiNotes, pitch, step, () => 'mn_' + crypto.randomUUID());
    withHistory('Edit drum grid', () => set(s => ({
      selectedTrackId: track!.id,
      selectedTrackIds: [track!.id],
      selectedRegionId: region!.id,
      selectedRegionIds: [region!.id],
      regions: s.regions.map(item => item.id === region!.id ? { ...item, midiNotes: notes, durationBeats: Math.max(item.durationBeats, 4) } : item),
      hasUnsavedChanges: true,
    })));
    scheduleEngineSync(true);
  },

  importLocalAudioToTrack: async (trackId, startBeat = 0, explicitPaths) => {
    if (!isTauriRuntime()) {
      get().showToast('Local WAV/MP3/FLAC/M4A import runs in Monolith Desktop.');
      return;
    }

    if (get().updatingNow || get().saveModalOpen) return;
    const generation = projectGeneration;
    const id = crypto.randomUUID();
    const progress = (patch: Partial<StemImportProgress>) => set(s => ({
      stemImports: s.stemImports.map(job => job.id === id ? { ...job, ...patch } : job),
    }));
    const selected = get().selectedTrackId;
    const originalDir = get().currentBundleDir;
    try {
      const paths = explicitPaths?.length ? explicitPaths
        : await engineBridge.pickAudioFiles('Import Audio Clips / Vocal Stems / Beats');
      if (!paths?.length || projectGeneration !== generation || get().updatingNow || get().saveModalOpen ||
          (originalDir && originalDir !== get().currentBundleDir)) return;
      set(s => ({ stemImports: [...s.stemImports, {
        id, filename: '', done: 0, total: paths.length, finishing: false, phase: 'preparing',
      }] }));
      const bundleDir = await get().ensureWorkingBundleDir();
      if (generation !== projectGeneration) return;
      if (!bundleDir) {
        get().showToast('Set your Projects Folder first so imported audio stays organized.');
        return;
      }

      const current = () => generation === projectGeneration && get().currentBundleDir === bundleDir;
      const assets: ImportedAudioAsset[] = [];
      const skipped: string[] = [];
      let done = 0;
      for (const path of paths) {
        if (!current()) return;
        const filename = path.split(/[\\/]/).pop() || 'Audio file';
        progress({ done, filename, phase: 'reading' });
        try {
          const asset = await engineBridge.importLocalAudio(path, bundleDir);
          if (!asset?.wav_relative_path || !Number.isFinite(asset.duration_seconds) || asset.duration_seconds <= 0) {
            throw new Error('No playable audio.');
          }
          assets.push(asset);
        } catch (err) {
          skipped.push(filename + ': ' + (err instanceof Error ? err.message : String(err)));
        }
        done++;
        // A working native decoder cannot be cancelled safely mid-WAV.
        if (get().stemImports.find(job => job.id === id)?.finishing) break;
      }
      if (!current()) return;
      progress({ done, phase: 'placing' });

      let summary = 'No audio imported';
      if (assets.length) {
        if (get().commandHistory.activeTransaction) await waitForDrag(current);
        if (!current()) return;
        const state = get();
        const patch = placeStemBatch(state, assets, Math.max(0, startBeat), selected, trackId);
        const clip = patch.regions[patch.regions.length - 1];
        const label = assets.length === 1 ? 'Import Audio "' + clip.name + '"' : 'Import ' + assets.length + ' Audio Stems';
        withHistory(label, () => set(patch));
        scheduleEngineSync(true);
        const bpm = clip.detectedBpm;
        const tempo = bpm && Number.isFinite(bpm) ? ' (' + bpm.toFixed(1) + ' BPM)' : '';
        summary = assets.length === 1
          ? 'Imported "' + clip.name + ' · ' + clip.detectedKeyRoot + ' ' + clip.detectedKeyScale + '"' + tempo
          : 'Imported ' + assets.length + ' audio stems at Bar ' + (Math.floor(clip.startBeat / state.timeSigNum) + 1);
      }
      if (done < paths.length) summary = 'Imported ' + assets.length + ' of ' + paths.length + ' files';
      if (skipped.length) {
        progress({ phase: 'review' });
        summary = 'Imported ' + assets.length + ' · ' + skipped.length + ' skipped' +
          (done < paths.length ? ' · ' + (paths.length - done) + ' not started' : '');
        get().showToast(summary);
        try {
          await engineBridge.showImportMessage(summary + '\n\n' + skipped.join('\n'));
        } catch {
          if (current()) get().showToast(summary + ': ' + skipped[0]);
        }
      } else {
        get().showToast(summary);
      }
    } catch (err) {
      if (generation === projectGeneration) {
        get().showToast('Audio import failed: ' + (err instanceof Error ? err.message : String(err)));
      }
    } finally {
      if (get().stemImports.some(job => job.id === id)) {
        set(s => ({ stemImports: s.stemImports.filter(job => job.id !== id) }));
      }
    }
  },

  pickAndLoadReferenceTrack: async () => {
    if (!isTauriRuntime()) {
      get().showToast('Reference track file analysis requires Monolith Desktop.');
      return;
    }
    const generation = projectGeneration;
    const originalDir = get().currentBundleDir;
    if (referenceRequest?.generation === generation || get().updatingNow || get().saveModalOpen) return;
    const blocked = recordingBlocker() ?? saveBlocker();
    if (blocked) return get().showToast(blocked);

    const request = { generation };
    referenceRequest = request;
    const id = crypto.randomUUID();
    let directory = originalDir;
    const current = () => generation === projectGeneration && directory === get().currentBundleDir;
    try {
      const filePath = await engineBridge.pickAudioFile('Select Reference Mix for A/B Comparison');
      if (!filePath || !current() || get().updatingNow || get().saveModalOpen || recordingBlocker() || saveBlocker()) return;

      // Share normal audio-import guards: Ctrl+S includes the complete
      // reference, and the project folder cannot move under its decoder.
      const filename = filePath.split(/[\\/]/).pop() || 'Reference mix';
      set(s => ({ referenceImportError: null, stemImports: [...s.stemImports, {
        id, reference: true, filename, done: 0, total: 1, finishing: false, phase: 'reading',
      }] }));
      directory = await get().ensureWorkingBundleDir();
      if (!current()) return;
      if (!directory) {
        get().showToast('Choose a Projects Folder first.');
        return;
      }

      const ref = await engineBridge.analyzeReferenceAudio(filePath, directory);
      if (!current()) return;
      if (!ref?.name || !/^audio\/[^/\\:]+\.wav$/i.test(ref.wav_relative_path) || !Number.isFinite(ref.integrated_lufs)) {
        throw new Error('No usable reference audio was returned.');
      }
      if (get().commandHistory.activeTransaction) await waitForDrag(current);
      if (!current()) return;
      withHistory('Load Reference "' + ref.name + '"', () => {
        set((s) => ({
          referenceTrack: withReferenceGain({
            ...s.referenceTrack, loaded: true, name: ref.name, filePath: ref.wav_relative_path,
            integratedLufs: ref.integrated_lufs, truePeakDbtp: ref.true_peak_dbtp,
          }),
          hasUnsavedChanges: true,
        }));
      });
      void scheduleEngineSync(true);
      const level = ref.integrated_lufs > -70 ? ref.integrated_lufs.toFixed(1) + ' LUFS' : 'no measurable loudness';
      get().showToast('Loaded Reference "' + ref.name + '" (' + level + ')');
    } catch (err) {
      if (current()) {
        const message = 'Reference import failed: ' + (err instanceof Error ? err.message : String(err));
        set({ referenceImportError: message });
        if (!get().drawerOpen || get().activeEditorTab !== 'master') get().showToast(message);
      }
    } finally {
      if (referenceRequest === request) referenceRequest = null;
      if (get().stemImports.some(job => job.id === id)) {
        set(s => ({ stemImports: s.stemImports.filter(job => job.id !== id) }));
      }
    }
  },

  setTrackSynthPatch: (trackId, synthPatch) => {
    const label = SYNTH_PATCH_CATALOG.find((p) => p.kind === synthPatch)?.label ?? synthPatch;
    withHistory(`Set Synth Patch: ${label}`, () => {
      set((s) => ({
        tracks: s.tracks.map((t) => (t.id === trackId ? { ...t, synthPatch } : t)),
        hasUnsavedChanges: true,
      }));
    });
    scheduleEngineSync(true);
    get().showToast(`Instrument patch set to ${label}`);
  },

  togglePlay: () => {
    if (get().recordingStopAwaitingRetry) { get().stop(); return; }
    if (recordingBusy() || get().logicPlaybackBusy) return;
    if (get().isRecording) { get().stop(); return; }
    if (!get().isPlaying && get().sessionAudio) return;
    const next = !get().isPlaying;
    set({ isPlaying: next, isRecording: next ? get().isRecording : false });
    if (next) {
      if (!syncTimer && engineBridge.canResumeLogic()) {
        engineBridge.sendTransport('play');
        return;
      }
      void scheduleEngineSync(true, true).then(() => {
        if (get().isPlaying) engineBridge.sendTransport('play');
      }, error => {
        set({ isPlaying: false });
        get().showToast(`Playback unavailable: ${String(error)}`);
      });
    } else {
      set(s => ({ pianoAuditionStopRevision: s.pianoAuditionStopRevision + 1 }));
      engineBridge.sendTransport('stop');
    }
  },

  stop: () => {
    if (finalizingTake) return;
    if (midiCountInTimer !== null && typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
      window.clearTimeout(midiCountInTimer);
      midiCountInTimer = null;
      engineBridge.sendTransport('metronome', get().metronomeEnabled ? 1 : 0);
      set({ recordingTransition: false });
    }
    // Release the piano's own gates before sending transport Stop. Even a
    // dropped transport command cannot leave an old preview alive.
    set(s => ({ pianoAuditionStopRevision: s.pianoAuditionStopRevision + 1 }));
    const state = get();
    const wasPlaying = state.isPlaying;
    const wasRecording = state.isRecording;
    const take = pendingStop ?? (wasRecording && state.activeRecordWavRel && isTauriRuntime() &&
      state.currentBundleDir && state.activeRecordTrackId ? {
        bundleDir: state.currentBundleDir, wavRel: state.activeRecordWavRel,
        trackId: state.activeRecordTrackId, bpm: state.bpm,
      } : null);
    const midi = allMidiNotesOff(state);
    const beforeMidi = wasRecording && midiTake.changed ? historySnapshot() : null;
    if (beforeMidi) {
      // Finish any in-progress mixer gesture separately from this take.
      if (state.commandHistory.activeTransaction) get().commitHistoryTransaction();
      midiTake = new MidiTakeHistory();
    }

    if (!take) {
      engineBridge.sendTransport('stop');
      if (!wasPlaying && !wasRecording) engineBridge.setPlayheadBeats(0);
    } else {
      const { bundleDir, wavRel, trackId: recTrackId, bpm } = take;
      let needsRetry = false;
      set({ recordingTransition: true, recordingStopAwaitingRetry: false });
      finalizingTake = engineBridge.stopRecordingTake(bundleDir, wavRel).then((rec) => {
        if (!rec) throw new Error('The recorder returned no take.');
        if ('cancelled' in rec) {
          get().showToast('Count-in cancelled. No audio was recorded.');
          return true;
        }
        if ('pending' in rec) {
          pendingStop = take;
          needsRetry = true;
          return false;
        }
        if (rec.wav_relative_path !== wavRel) throw new Error('The recorder returned a different take.');
        const curr = get();
        if (curr.currentBundleDir !== bundleDir) throw new Error('The recording project changed.');
        const durBeats = (rec.duration_seconds * bpm) / 60;
        if (!Number.isFinite(durBeats) || durBeats <= 0) throw new Error('No audio was captured. Check the input and count-in.');
        const recStartBeat = rec.capture_start_beat;
        if (recStartBeat == null || !Number.isFinite(recStartBeat) || recStartBeat < 0) {
          throw new Error('The take was saved, but its capture position is unavailable. Import the WAV to place it manually.');
        }
        const recTrack = curr.tracks.find((t) => t.id === recTrackId);
        if (!recTrack) throw new Error('The recording track is no longer in this project.');
        const beforeRecord = captureSnapshot();
        const idSuffix = Date.now().toString(36);
        const stamp = new Date().toTimeString().slice(0, 5);
        const existingTakeFolder = curr.regions.find(
          (r) => r.trackId === recTrackId && r.takeFolder && Math.abs(r.startBeat - recStartBeat) < 0.001 && Math.abs(r.durationBeats - durBeats) < 0.05
        );
        if (existingTakeFolder && existingTakeFolder.takeFolder) {
          const takeNum = existingTakeFolder.takeFolder.takes.length + 1;
          const takeId = `take_${idSuffix}`;
          const newTake = {
            id: takeId,
            name: `Take ${takeNum} — Live Pass`,
            recordedAt: stamp,
            color: TRACK_COLOR_PALETTE[takeNum % TRACK_COLOR_PALETTE.length],
            wavPath: rec.wav_relative_path,
            peakCachePath: rec.peak_relative_path,
            peaks: rec.peaks,
            transients: rec.transients.map((t) => Math.round(t * durBeats * 100) / 100),
          };
          const endBeat = Math.max(existingTakeFolder.durationBeats, durBeats);
          set((s) => ({
            regions: s.regions.map((r) =>
              r.id === existingTakeFolder.id && r.takeFolder
                ? {
                    ...r,
                    durationBeats: endBeat,
                    // The new file starts here. Keep the old source head
                    // only on existing lanes, not on the newly recorded WAV.
                    offsetBeats: 0,
                    trimmedAudio: undefined,
                    wavPath: rec.wav_relative_path,
                    peakCachePath: rec.peak_relative_path,
                    peaks: rec.peaks,
                    transients: newTake.transients,
                    name: `${recTrack.name} — Comp (${takeNum} Takes)`,
                    takeFolder: {
                      ...r.takeFolder,
                      expanded: true,
                      takes: [...r.takeFolder.takes.map(take => ({
                        ...take, wavPath: take.wavPath ?? r.wavPath,
                        sourceLeadBeats: (take.sourceLeadBeats ?? 0) + r.offsetBeats,
                      })), newTake],
                      segments: [
                        {
                          id: `seg_${idSuffix}`,
                          startBeat: 0,
                          endBeat,
                          takeId,
                        },
                      ],
                    },
                  }
                : r
            ),
            selectedRegionId: existingTakeFolder.id,
            selectedRegionIds: [existingTakeFolder.id],
            hasUnsavedChanges: true,
          }));
        } else {
          const newRegionId = `reg_rec_${idSuffix}`;
          const takeId = `take_${idSuffix}`;
          const mappedTransients = rec.transients.map((t) => Math.round(t * durBeats * 100) / 100);
          const newRegion: TimelineRegion = {
            id: newRegionId,
            trackId: recTrackId,
            name: `${recTrack.name} Take 1`,
            kind: 'audio',
            startBeat: recStartBeat,
            durationBeats: durBeats,
            offsetBeats: 0,
            clipGainDb: 0,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            fadeInCurve: 0,
            fadeOutCurve: 0,
            crossfadeOutBeats: 0,
            color: recTrack.color,
            muted: false,
            wavPath: rec.wav_relative_path,
            peakCachePath: rec.peak_relative_path,
            peaks: rec.peaks,
            transients: mappedTransients,
            takeFolder: {
              expanded: true,
              activeCompName: 'Comp A',
              takes: [
                {
                  id: takeId,
                  name: 'Take 1 — Live Pass',
                  recordedAt: stamp,
                  color: TRACK_COLOR_PALETTE[0],
                  wavPath: rec.wav_relative_path,
                  peakCachePath: rec.peak_relative_path,
                  peaks: rec.peaks,
                  transients: mappedTransients,
                },
              ],
              segments: [{ id: `seg_${idSuffix}`, startBeat: 0, endBeat: durBeats, takeId }],
            },
          };
          set((s) => ({
            regions: [...s.regions, newRegion],
            selectedRegionId: newRegionId,
            selectedRegionIds: [newRegionId],
            totalBars: Math.max(s.totalBars, Math.ceil((recStartBeat + durBeats) / s.timeSigNum) + 2),
            hasUnsavedChanges: true,
          }));
        }
        recordSnapshotTransition(`Record Take on ${recTrack.name}`, beforeRecord);
        scheduleEngineSync(true);
        get().showToast(`Recorded ${rec.duration_seconds.toFixed(1)}s 24-bit WAV take`);
        return true;
      }).catch(err => {
        const message = err instanceof Error ? err.message : String(err);
        // Keep any recoverable file in its original folder even after a later
        // first save. A transient toast alone can be missed or overwritten.
        set({
          recordingFailure: { message, bundleDir, wavRel },
          hasUnsavedChanges: true,
          scratchBundleDir: null,
        });
        return false;
      }).finally(() => {
        if (!needsRetry) pendingStop = null;
        finalizingTake = null;
        set({ recordingTransition: needsRetry, recordingStopAwaitingRetry: needsRetry });
      });
    }
    set({
      ...midi,
      isPlaying: false,
      isRecording: false,
      activeRecordTrackId: null,
      activeRecordBeatStart: null,
      activeRecordWavRel: null,
    });
    if (beforeMidi) recordSnapshotTransition('Record MIDI', beforeMidi);
    if (take && finalizingTake) get().showToast('Finishing recording…');
  },

  rewind: () => {
    midiKeys.clock.reset();
    engineBridge.setPlayheadBeats(0);
    engineBridge.sendTransport('rewind');
  },

  toggleRecord: () => {
    if ((get().updatingNow || get().logicPlaybackBusy) && !get().isRecording) return;
    if (recordingBusy() || (get().sessionAudio && !get().isRecording)) return;
    const state = get();
    if (state.isRecording) {
      get().stop();
      return;
    }
    if (state.audioConfigBusy) {
      state.showToast('Wait for Audio Settings to finish, then press Record again.');
      return;
    }

    const destination = recordDestination(state);
    if (!destination) {
      state.showToast('Choose one Audio or MIDI track with its R button before recording.');
      return;
    }
    const armedAudio = destination.kind === 'audio' ? destination : undefined;
    const armedMidi = destination.kind === 'midi' ? destination : undefined;
    const startBeat = engineBridge.getLatestFrame().playheadBeats;

    if (armedAudio && isTauriRuntime()) {
      set({ recordingTransition: true });
      void (async () => {
        try {
          const bundleDir = await get().ensureWorkingBundleDir();
          if (!bundleDir) {
            get().showToast('Select your Projects Folder before recording audio.');
            return;
          }
          if (!get().tracks.some(t => t.id === armedAudio.id && t.kind === 'audio')) {
            throw new Error('The selected recording track is no longer available.');
          }
          set(s => ({ tracks: armOnly(s.tracks, armedAudio.id) }));
          await scheduleEngineSync(true, true);
          const countInOn = state.countInEnabled;
          const beats = state.timeSigNum * state.countInBars;
          const wavRel = await engineBridge.startRecordingTake(
            bundleDir, countInOn, beats, countInOn ? startBeat : null
          );
          set({
            isPlaying: true,
            isRecording: true,
            activeRecordTrackId: armedAudio.id,
            activeRecordBeatStart: startBeat,
            activeRecordWavRel: wavRel,
          });
          get().showToast(
            countInOn
              ? `Pre-roll (${beats} beats) → Recording on ${armedAudio.name}`
              : `Recording 24-bit WAV on ${armedAudio.name}`,
          );
        } catch (err) {
          get().showToast(`Record start failed: ${err instanceof Error ? err.message : String(err)}`);
        } finally { set({ recordingTransition: false }); }
      })();
      return;
    }

    if (armedMidi) {
      const target = (armedMidi.recordArm && state.tracks.find(t => t.kind === 'midi' && t.id === state.midiRouting.activeTrackId)) || armedMidi;
      if (armedMidi.recordArm && !target.recordArm) {
        get().showToast(`Arm ${target.name} or route MIDI to ${armedMidi.name} before recording.`);
        return;
      }
      if (
        isTauriRuntime() &&
        state.countInEnabled &&
        typeof window !== 'undefined' &&
        typeof window.setTimeout === 'function' &&
        typeof window.clearTimeout === 'function'
      ) {
        const preRollBeats = Math.max(1, state.timeSigNum * state.countInBars);
        const preRollStart = Math.max(0, startBeat - preRollBeats);
        const preRollMs = Math.max(120, (preRollBeats * 60_000) / Math.max(30, state.bpm));
        if (midiCountInTimer !== null) {
          window.clearTimeout(midiCountInTimer);
          midiCountInTimer = null;
        }
        set({ recordingTransition: true, isPlaying: true });
        engineBridge.setPlayheadBeats(preRollStart);
        engineBridge.sendTransport('metronome', 1);
        engineBridge.sendTransport('play');
        get().showToast(`Pre-roll (${preRollBeats} beats) → Recording MIDI on ${target.name}`);
        midiCountInTimer = window.setTimeout(() => {
          midiCountInTimer = null;
          const liveState = get();
          engineBridge.sendTransport('metronome', liveState.metronomeEnabled ? 1 : 0);
          if (!liveState.isPlaying || !liveState.recordingTransition) {
            set({ recordingTransition: false });
            return;
          }
          engineBridge.setPlayheadBeats(startBeat);
          liveState.updateMidiRouting({ activeTrackId: target.id });
          set({
            ...recordMidiAtBeat(liveState, target, startBeat, midiTake),
            tracks: armOnly(liveState.tracks, target.id),
            isPlaying: true,
            isRecording: true,
            recordingTransition: false,
            activeRecordTrackId: target.id,
          });
          scheduleEngineSync(true);
          get().showToast(`Recording live MIDI on ${target.name}`);
        }, preRollMs);
        return;
      }
      // Route this take without changing the user's MIDI input settings.
      get().updateMidiRouting({ activeTrackId: target.id });
      set({
        ...recordMidiAtBeat(state, target, startBeat, midiTake),
        tracks: armOnly(state.tracks, target.id),
        isPlaying: true, isRecording: true, activeRecordTrackId: target.id,
      });
      scheduleEngineSync(true);
      engineBridge.sendTransport('play');
      get().showToast(`Recording live MIDI on ${target.name}`);
      return;
    }

    get().showToast('Audio microphone recording requires Monolith Desktop');
  },

  seekToBeat: (beat) => {
    midiKeys.clock.reset();
    engineBridge.setPlayheadBeats(clamp(beat, 0, get().totalBars * get().timeSigNum));
  },

  setBpm: (bpm) => {
    const clean = Math.round(clamp(bpm, 40, 260) * 10) / 10;
    withHistory(
      `Change Tempo (${clean.toFixed(1)} BPM)`,
      () => {
        set({ bpm: clean });
        engineBridge.sendTransport('bpm', clean);
      },
      { coalesceKey: 'session:bpm' },
    );
  },

  tapTempo: () => {
    const now = Date.now();
    const prev = get().tapTimestamps.filter((t) => now - t < 2400);
    const next = [...prev, now];
    const computed = calculateTapTempo(next);
    if (computed !== null) {
      withHistory(
        `Tap Tempo (${computed.toFixed(1)} BPM)`,
        () => {
          set({ tapTimestamps: next, bpm: computed });
          engineBridge.sendTransport('bpm', computed);
        },
        { coalesceKey: 'session:bpm', coalesceWindowMs: 2400 },
      );
    } else {
      set({ tapTimestamps: next });
    }
  },

  setTimeSignature: (num, den) =>
    withHistory(`Change Time Signature (${num}/${den})`, () => {
      set({ timeSigNum: num, timeSigDen: den });
    }),

  setProjectKey: (keyRoot, keyScale) =>
    withHistory(`Change Project Key (${keyRoot} ${keyScale})`, () => {
      set({ keyRoot, keyScale });
    }),

  toggleLoop: () => {
    const next = !get().loopEnabled;
    withHistory(next ? 'Enable Loop Cycle' : 'Disable Loop Cycle', () => {
      set({ loopEnabled: next });
      engineBridge.sendLoop(next, get().loopStartBeat, get().loopEndBeat);
    });
  },

  captureSection: (name, fromSelection) => {
    const s = get();
    const selected = new Set(s.selectedRegionIds);
    const clips = s.regions.filter(r => selected.has(r.id));
    if (fromSelection && !clips.length) return s.showToast('Select clips to capture a section.');
    const start = fromSelection ? Math.min(...clips.map(r => r.startBeat)) : s.loopStartBeat;
    const end = fromSelection ? Math.max(...clips.map(r => r.startBeat + r.durationBeats)) : s.loopEndBeat;
    if (end <= start) return;
    const section = {id: crypto.randomUUID(), name: name.trim() || 'Section ' + (s.notebook.sections.length + 1), start, end};
    withHistory('Capture song section', () => set({notebook: {...s.notebook, sections: [...s.notebook.sections, section].sort((a,b)=>a.start-b.start)}}));
  },
  launchSection: (section, cycle) => {
    if (get().isRecording) return;
    if (cycle) withHistory('Cycle song section', () => {
      set({loopStartBeat: section.start, loopEndBeat: section.end, loopEnabled: true});
      engineBridge.sendLoop(true, section.start, section.end);
    });
    get().seekToBeat(section.start);
  },
  snapshotMix: name => {
    const {notebook, tracks} = get();
    const mix = { id: crypto.randomUUID(), name: name.trim() || 'Mix ' + (notebook.mixes.length + 1),
      channels: tracks.map(({id,faderDb,pan,mute,solo}) => ({id,faderDb,pan,mute,solo})) };
    withHistory('Capture mix version', () => set({notebook: {...notebook, mixes: [...notebook.mixes, mix]}}));
  },
  recallMix: id => {
    const s = get();
    const mix = s.notebook.mixes.find(m => m.id === id);
    if (!mix) return;
    const channels = new Map(mix.channels.map(ch => [ch.id, ch]));
    withHistory('Recall ' + mix.name, () => set({tracks:s.tracks.map(track => {
      const channel = channels.get(track.id);
      if (!channel) return track;
      const {faderDb, pan, mute, solo} = channel;
      const updated = {...track, faderDb, pan, mute, solo};
      engineBridge.sendTrackChannel(updated);
      return updated;
    })}));
    s.showToast('Recalled ' + mix.name);
  },
  removeNotebookItem: (kind, id) => withHistory('Remove saved ' + (kind === 'sections' ? 'section' : 'mix'), () => {
    const {notebook} = get();
    set({notebook: {...notebook, [kind]: notebook[kind].filter(item => item.id !== id)}});
  }),

  setLoopRange: (startBeat, endBeat) => {
    const s = Math.max(0, startBeat);
    const e = Math.max(s + 0.0625, endBeat);
    withHistory(
      'Adjust Loop Range',
      () => {
        set({ loopStartBeat: s, loopEndBeat: e });
        engineBridge.sendLoop(get().loopEnabled, s, e);
      },
      { coalesceKey: 'session:loop-range' },
    );
  },

  toggleMetronome: () => {
    const next = !get().metronomeEnabled;
    set({ metronomeEnabled: next });
    engineBridge.sendTransport('metronome', next ? 1 : 0);
  },

  setMetronomeVolume: (gain) => {
    const clean = clamp(Math.round(gain * 100) / 100, 0, 1.5);
    set({ metronomeVolume: clean });
    engineBridge.sendTransport('metronome_gain', clean);
  },

  setMidiInputTiming: timing => {
    if (get().isRecording || timing === get().midiInputTiming) return;
    saveMidiInputTiming(timing);
    set({ midiInputTiming: timing });
  },

  setCountInBars: bars => set(s => ({ countInEnabled: bars > 0, countInBars: [1,2,3,4].includes(bars) ? bars : s.countInBars })),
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
    if (get().sessionAudio?.phase === 'error') {
      if (nextB) return get().showToast('Retry session audio before using the reference.');
      // A missing reference must never prevent opening the user's own mix.
      set({ referenceTrack: { ...ref, activeB: false } });
      void get().prepareSessionAudio();
      return;
    }
    set({ referenceTrack: { ...ref, activeB: nextB } });
    engineBridge.sendReferenceAB(nextB, referenceGainDb(ref), ref.autoLoudnessMatch, message => {
      set({ referenceTrack: ref });
      get().showToast(message);
    });
  },

  toggleReferenceAutoMatch: () => {
    const ref = get().referenceTrack;
    const next = withReferenceGain({ ...ref, autoLoudnessMatch: !ref.autoLoudnessMatch });
    withHistory('Toggle Reference Loudness Match', () => {
      set({ referenceTrack: next });
      engineBridge.sendReferenceAB(next.activeB, next.gainOffsetDb, next.autoLoudnessMatch, message => {
        // The setting remains useful if no B media is audible. For an
        // active reference, retry the full graph only on control failure.
        if (!next.activeB || get().sessionAudio) return;
        void scheduleEngineSync(true, true).catch(() => {
          if (get().referenceTrack === next) get().showToast(message);
        });
      });
    });
  },

  loadReferenceTrack: (name, lufs) => {
    const cur = get().referenceTrack;
    withHistory(`Load Reference "${name}"`, () => {
      set({
        referenceTrack: withReferenceGain({
          ...cur,
          loaded: true,
          name,
          filePath: `audio/${name.toLowerCase().replace(/[^a-z0-9.]+/g, '_')}`,
          integratedLufs: lufs,
          truePeakDbtp: undefined,
        }),
      });
    });
    get().showToast(`Loaded reference track: ${name} (${lufs.toFixed(1)} LUFS)`);
  },

  setSnap: (snap) => set({ snap }),
  setZoom: (pxPerBeat) => set({ zoomPxPerBeat: clampHorizontalZoom(pxPerBeat) }),
  setVerticalZoom: (scale) => set({ verticalZoom: clampVerticalZoom(scale) }),
  resetTimelineZoom: () =>
    set({
      zoomPxPerBeat: DEFAULT_HORIZONTAL_ZOOM,
      verticalZoom: DEFAULT_VERTICAL_ZOOM,
    }),
  toggleTempoTrack: () => set((s) => ({ showTempoTrack: !s.showTempoTrack })),

  setCollabDisplayName: (name) => {
    const clean = sanitizeDisplayName(name, 'Producer');
    set({ collabDisplayName: clean });
    collabClient.renameSelf(clean);
  },

  setCollabMultiplayerView: (enabled) => set({ collabMultiplayerView: enabled }),

  createMultiplayerSession: async (displayName) => {
    const name = sanitizeDisplayName(displayName ?? get().collabDisplayName, 'Host');
    set({ collabDisplayName: name, collabError: null, collabStatus: 'connecting' });
    try {
      const res = await collabClient.createSession(name, captureSnapshot());
      set({
        collabRoomCode: res.roomCode,
        collabInviteUrl: res.inviteUrl,
        collabMultiplayerView: true,
        collabError: null,
      });
      get().showToast(`Live Session Created: ${res.roomCode}`);
      return res;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ collabStatus: 'disconnected', collabError: message });
      throw err;
    }
  },

  joinMultiplayerSession: async (roomOrUrl, displayName) => {
    const name = sanitizeDisplayName(displayName ?? get().collabDisplayName, 'Guest');
    set({ collabDisplayName: name, collabError: null, collabStatus: 'connecting' });
    try {
      const res = await collabClient.joinSession(roomOrUrl, name);
      set({
        collabRoomCode: res.roomCode,
        collabInviteUrl: res.inviteUrl,
        collabMultiplayerView: true,
        collabError: null,
      });
      get().showToast(`Joined Live Session: ${res.roomCode}`);
      return res;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({ collabStatus: 'disconnected', collabError: message });
      throw err;
    }
  },

  leaveMultiplayerSession: () => {
    collabClient.leaveSession();
    set({
      collabStatus: 'disconnected',
      collabRoomCode: null,
      collabInviteUrl: null,
      collabSelfPeerId: null,
      collabPeers: [],
      collabError: null,
      collabLastActivity: null,
    });
    if (typeof window !== 'undefined' && window.location.search.includes('session=')) {
      const url = new URL(window.location.href);
      url.searchParams.delete('session');
      window.history.replaceState({}, '', url.toString());
    }
    get().showToast('Left multiplayer studio session');
  },

  sendCollabCursor: (cursor) => {
    collabClient.sendCursor(cursor, get().selectedTrackId);
  },

  selectTrack: (trackId, opts) => {
    if (get().selectedTrackId !== trackId) set({ beatInfoRegionId: null });
    const state = get();
    const track = state.tracks.find((t) => t.id === trackId);
    if (!track) return;

    let nextSelectedIds: string[] = [trackId];
    let nextPrimary = trackId;

    if (opts?.range) {
      const selectable = state.tracks.filter((t) =>
        track.kind === 'master' ? true : t.kind !== 'master',
      );
      const anchorIdx = selectable.findIndex((t) => t.id === state.selectedTrackId);
      const targetIdx = selectable.findIndex((t) => t.id === trackId);
      if (anchorIdx >= 0 && targetIdx >= 0) {
        const lo = Math.min(anchorIdx, targetIdx);
        const hi = Math.max(anchorIdx, targetIdx);
        nextSelectedIds = selectable.slice(lo, hi + 1).map((t) => t.id);
      }
      nextPrimary = trackId;
    } else if (opts?.toggle) {
      const exists = state.selectedTrackIds.includes(trackId);
      if (exists) {
        const filtered = state.selectedTrackIds.filter((id) => id !== trackId);
        if (filtered.length > 0) {
          nextSelectedIds = filtered;
          nextPrimary = filtered[filtered.length - 1];
        } else {
          nextSelectedIds = [trackId];
          nextPrimary = trackId;
        }
      } else {
        nextSelectedIds = [...state.selectedTrackIds, trackId];
        nextPrimary = trackId;
      }
    }

    const primaryTrack = state.tracks.find((t) => t.id === nextPrimary) ?? track;
    const firstRegion = state.regions.find((r) => r.trackId === nextPrimary);
    set((s) => {
      const nextRegId = firstRegion ? firstRegion.id : s.selectedRegionId;
      return {
        selectedTrackId: nextPrimary,
        selectedTrackIds: nextSelectedIds,
        selectedRegionId: nextRegId,
        selectedRegionIds: nextRegId ? [nextRegId] : [],
      };
    });
    if (primaryTrack.kind === 'midi') get().updateMidiRouting({ activeTrackId: primaryTrack.id });
  },

  clearTrackSelection: () =>
    set((s) => ({
      selectedTrackIds: [s.selectedTrackId],
    })),

  deleteSelectedTracks: (ids) => {
    const state = get();
    const requested = new Set(ids ?? state.selectedTrackIds);
    const removed = state.tracks.filter(t => t.id !== 'master' && requested.has(t.id));
    if (removed.length === 0) return;
    const toDelete = new Set(removed.map(t => t.id));
    if (recordingBusy() || (state.activeRecordTrackId && toDelete.has(state.activeRecordTrackId)) ||
        state.regions.some(r => toDelete.has(r.trackId) && midiTake.containsClip(r.id))) {
      return state.showToast('Wait for the recording to finish before deleting tracks.');
    }

    const arrangeRemaining = state.tracks.filter(
      (t) => (t.kind === 'audio' || t.kind === 'midi') && !toDelete.has(t.id),
    );
    if (arrangeRemaining.length === 0) {
      state.showToast('At least one Audio or MIDI track must remain in the session');
      return;
    }

    return deleteTracksWithHistory(
      removed,
      `Delete ${toDelete.size} Track${toDelete.size > 1 ? 's' : ''}`,
      `Removed ${toDelete.size} selected track${toDelete.size > 1 ? 's' : ''}`,
      () => {
        set((s) => {
          const remaining = s.tracks
            .filter((t) => !toDelete.has(t.id))
            .map((t, idx) => ({ ...t, index: idx }));
          const remainingRegions = s.regions.filter((r) => !toDelete.has(r.trackId));
          const remainingSourceBeats = s.sourceBeats.filter((b) =>
            remainingRegions.some((r) => r.sourceBeatId === b.id),
          );
          const nextPrimary = remaining[0]?.id ?? 'master';
          const selectedRegValid = remainingRegions.some((r) => r.id === s.selectedRegionId);
          const nextSelRegId = selectedRegValid ? s.selectedRegionId : remainingRegions[0]?.id ?? null;
          const validMulti = s.selectedRegionIds.filter((id) =>
            remainingRegions.some((r) => r.id === id),
          );
          return {
            tracks: remaining,
            regions: remainingRegions,
            sourceBeats: remainingSourceBeats,
            selectedTrackId: toDelete.has(s.selectedTrackId) ? nextPrimary : s.selectedTrackId,
            selectedTrackIds: [toDelete.has(s.selectedTrackId) ? nextPrimary : s.selectedTrackId],
            selectedRegionId: nextSelRegId,
            selectedRegionIds:
              validMulti.length > 0 ? validMulti : nextSelRegId ? [nextSelRegId] : [],
            openPluginWindows: s.openPluginWindows.filter((w) => !toDelete.has(w.trackId)),
          };
        });
      },
    );
  },

  selectRegion: (regionId, opts) => {
    if (!regionId) {
      set({ selectedRegionId: null, selectedRegionIds: [] });
      return;
    }
    const state = get();
    const r = state.regions.find((item) => item.id === regionId);
    let nextIds: string[];
    let primaryId: string | null = regionId;

    if (opts?.toggle) {
      const exists = state.selectedRegionIds.includes(regionId);
      nextIds = exists
        ? state.selectedRegionIds.filter((id) => id !== regionId)
        : [...state.selectedRegionIds, regionId];
      primaryId = exists ? nextIds[nextIds.length - 1] ?? null : regionId;
    } else {
      nextIds = [regionId];
    }

    const primaryRegion = primaryId ? state.regions.find((item) => item.id === primaryId) : r;
    const track = primaryRegion ? state.tracks.find((t) => t.id === primaryRegion.trackId) : null;
    const nextTrackId = primaryRegion ? primaryRegion.trackId : state.selectedTrackId;
    set({
      selectedRegionId: primaryId,
      selectedRegionIds: nextIds,
      selectedTrackId: nextTrackId,
      selectedTrackIds:
        nextIds.length > 1
          ? Array.from(
              new Set(
                nextIds
                  .map((id) => state.regions.find((reg) => reg.id === id)?.trackId)
                  .filter((tid): tid is string => Boolean(tid)),
              ),
            )
          : state.selectedTrackIds.includes(nextTrackId)
            ? state.selectedTrackIds
            : [nextTrackId],
    });
    if (track?.kind === 'midi') get().updateMidiRouting({ activeTrackId: track.id });
  },

  setSelectedRegions: (regionIds) => {
    const state = get();
    const regionMap = new Map(state.regions.map((r) => [r.id, r]));
    const unique = Array.from(new Set(regionIds)).filter((id) => regionMap.has(id));
    if (unique.length === 0) {
      set({ selectedRegionId: null, selectedRegionIds: [] });
      return;
    }
    const primary = regionMap.get(unique[0])!;
    const track = state.tracks.find((t) => t.id === primary.trackId);
    const owningTracks = Array.from(new Set(unique.map((id) => regionMap.get(id)!.trackId)));
    set({
      selectedRegionId: primary.id,
      selectedRegionIds: unique,
      selectedTrackId: primary.trackId,
      selectedTrackIds: owningTracks.length > 0 ? owningTracks : [primary.trackId],
    });
    if (track?.kind === 'midi' && track.id !== state.midiRouting.activeTrackId) {
      get().updateMidiRouting({ activeTrackId: track.id });
    }
  },

  setActiveEditorTab: (tab) => set({ activeEditorTab: tab, drawerOpen: true }),
  setEditorExpanded: editorExpanded => set({editorExpanded}),
  focusWorkspace: view => {
    const fullscreen = view === 'mix' || view === 'master';
    set({editorExpanded: fullscreen, drawerOpen: fullscreen, inspectorOpen: view === 'record',
      activeEditorTab: view === 'master' ? 'master' : 'desk'});
  },
  setDrawerOpen: (open) => set({ drawerOpen: open }),
  setDrawerHeight: (px) => set({ drawerHeightPx: Math.max(45, Math.round(px)) }),
  setInspectorOpen: (open) => set({ inspectorOpen: open }),
  reviewAuxRouting: (trackId) => {
    if (!get().tracks.some(t => t.id === trackId && t.kind === 'aux')) return;
    get().selectTrack(trackId);
    set({ inspectorOpen: true, editorExpanded: false, drawerOpen: false });
  },
  setInspectorWidth: (px) => set({ inspectorWidthPx: clamp(px, 196, 440) }),
  setTrackHeaderWidth: (px) => set({ trackHeaderWidthPx: clamp(px, 180, 440) }),
  setMixerStripWidth: (px) => set({ mixerStripWidthPx: clamp(px, 96, 200) }),

  prepareRecordingTrack: () => {
    if (get().isRecording || recordingBusy()) return;
    get().addTrack('audio');
    const { selectedTrackId, audioSettings } = get();
    withHistory('Prepare vocal recording', () => set(s => ({
      tracks: s.tracks.map(t => t.id === selectedTrackId ? {
        ...t, name: 'Vocal ' + (1 + s.tracks.filter(track => track.name.startsWith('Vocal ')).length),
        recordArm: true, inputMonitor: false, inputSource: audioSettings.inputDevice || 'Audio input',
      } : t.recordArm ? { ...t, recordArm: false } : t),
      inspectorOpen: true,
    })));
    get().showToast('Vocal track armed. Press R to record, then Stop to keep the take.');
  },

  moveTimelineTrack: (id, targetId, after) => {
    const tracks = get().tracks;
    const visible = tracks.filter(t => t.kind === 'audio' || t.kind === 'midi');
    const from = visible.findIndex(t => t.id === id);
    const target = visible.findIndex(t => t.id === targetId);
    if (from < 0 || target < 0 || from === target) return;
    const to = target + Number(after) - Number(from < target);
    if (from === to) return;
    const [moving] = visible.splice(from, 1);
    visible.splice(to, 0, moving);
    let next = 0;
    const ordered = tracks.map((track, index) => {
      const item = track.kind === 'audio' || track.kind === 'midi' ? visible[next++] : track;
      return item.index === index ? item : { ...item, index };
    });
    withHistory('Reorder tracks', () => set({ tracks: ordered, hasUnsavedChanges: true }));
  },

  duplicateTrack: async (trackId, includeClips) => {
    const start = get();
    const source = start.tracks.find(t => t.id === trackId);
    if (!source || (source.kind !== 'audio' && source.kind !== 'midi')) return;
    const blocked = recordingBlocker();
    if (blocked) return start.showToast(blocked);
    let settings = source;
    if (isTauriRuntime() && source.inserts.some(p => p.kind === 'external')) {
      // Snapshot only this channel. Editing a live plug-in can change its
      // sound without changing the last preset stored in the document.
      const generation = projectGeneration;
      const changed = trackDocumentEdits();
      const current = () => generation === projectGeneration && start.currentBundleDir === get().currentBundleDir;
      try {
        const snapshot = await sequenceCapture(async () => {
          if (!current() || changed()) return;
          return engineBridge.snapshotTrackPlugins(engineBridge.recallLogicMix([source]));
        });
        if (!current()) return;
        if (!snapshot || changed() || recordingBlocker() || get().commandHistory.activeTransaction) {
          return get().showToast('The session changed. Try duplicating the track again.');
        }
        settings = snapshot[0];
      } catch (error) {
        if (current()) get().showToast('Could not duplicate track. ' + (error instanceof Error ? error.message : String(error)));
        return;
      }
    }
    const s = get();
    const { track, tracks, clips } = copyArrangeTrack(settings, s.tracks, includeClips ? s.regions : []);
    const monitored = new Set(s.monitoredInserts);
    source.inserts.forEach((insert, i) => {
      if (monitored.has(insert.id)) monitored.add(track.inserts[i].id);
    });
    const first = clips[0]?.id;
    withHistory(`Duplicate Track "${source.name}"`, () => set({
      tracks, regions: clips.length ? [...s.regions, ...clips] : s.regions,
      selectedTrackId: track.id, selectedTrackIds: [track.id],
      selectedRegionId: first ?? null, selectedRegionIds: first ? [first] : [],
      beatInfoRegionId: null, monitoredInserts: monitored, hasUnsavedChanges: true,
    }));
    // Selecting an unarmed copy must not divert input from a live instrument.
    if (track.kind === 'midi' && !s.tracks.some(t => t.kind === 'midi' && t.recordArm)) {
      get().updateMidiRouting({ activeTrackId: track.id });
    }
    s.showToast(`Created "${track.name}" ${includeClips ? 'with clips' : 'with settings and plug-ins only'}`);
  },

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
          ? (state.audioSettings.inputDevice || 'Audio input')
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
    withHistory(`Add Track "${newTrack.name}"`, () => {
      set({
        tracks: nextTracks,
        selectedTrackId: id,
        selectedTrackIds: [id],
        ...(openDesk ? { activeEditorTab: 'desk' as const, drawerOpen: true } : {}),
      });
    });
    if (kind === 'midi') get().updateMidiRouting({ activeTrackId: id });
    state.showToast(
      openDesk
        ? `Added ${newTrack.name} — opened in The Desk`
        : `Added ${newTrack.name} — double-click lane to add a clip`,
    );
  },

  deleteTrack: (trackId) => {
    if (trackId === 'master') return;
    const state = get();
    if (recordingBusy() || state.activeRecordTrackId === trackId ||
        state.regions.some(r => r.trackId === trackId && midiTake.containsClip(r.id))) {
      return state.showToast('Wait for the recording to finish before deleting tracks.');
    }
    const target = state.tracks.find((t) => t.id === trackId);
    if (!target) return;
    if (target.kind === 'audio' || target.kind === 'midi') {
      const arrangeCount = state.tracks.filter((t) => t.kind === 'audio' || t.kind === 'midi').length;
      if (arrangeCount <= 1) {
        state.showToast('At least one arrange track must remain in the session');
        return;
      }
    }
    return deleteTracksWithHistory([target], `Delete Track "${target.name}"`, `Removed track "${target.name}"`, () => {
      set((s) => {
        const remaining = s.tracks
          .filter((t) => t.id !== trackId)
          .map((t, idx) => ({ ...t, index: idx }));
        const remainingRegions = s.regions.filter((r) => r.trackId !== trackId);
        const selectedStillValid = remainingRegions.some((r) => r.id === s.selectedRegionId);
        const nextSel = s.selectedTrackId === trackId ? remaining[0]?.id ?? 'master' : s.selectedTrackId;
        const nextSelIds = s.selectedTrackIds.filter((id) => id !== trackId);
        const nextSelReg = selectedStillValid ? s.selectedRegionId : remainingRegions[0]?.id ?? null;
        const nextSelRegIds = s.selectedRegionIds.filter((id) =>
          remainingRegions.some((r) => r.id === id),
        );
        return {
          tracks: remaining,
          regions: remainingRegions,
          selectedTrackId: nextSel,
          selectedTrackIds: nextSelIds.length > 0 ? nextSelIds : [nextSel],
          selectedRegionId: nextSelReg,
          selectedRegionIds: nextSelRegIds.length > 0 ? nextSelRegIds : nextSelReg ? [nextSelReg] : [],
          openPluginWindows: s.openPluginWindows.filter((w) => w.trackId !== trackId),
        };
      });
    });
  },

  loadTrackPreset: async (id, preset, signal) => {
    const canceled = 'Apply canceled. The current track was not changed.';
    if (signal?.aborted) throw new Error(canceled);
    const start = get();
    const result = applyTrackPreset(preset, start.tracks, id, start.externalPlugins);
    const label = 'Apply track preset ' + preset.name;
    const apply = () => set(s => ({
      tracks: result.tracks,
      openPluginWindows: s.openPluginWindows.filter(w => w.trackId !== id),
    }));
    const leaving = isTauriRuntime() ? departingPlugins(start.tracks, result.tracks) : [];
    if (!leaving.length) {
      withHistory(label, apply);
    } else {
      // The incoming preset is a fresh chain. Undo needs the exact sound
      // of the outgoing chain, not the last document snapshot of it.
      let refused = 'The session changed. Check the destination and try again.';
      await retireForHistory(leaving, presets => {
        const before = rememberPresets(historySnapshot(), presets);
        apply();
        recordSnapshotTransition(label, before);
        void scheduleEngineSync(true);
        refused = '';
      }, 'Track kept', { signal, onError: message => { refused = message; } });
      if (refused) throw new Error(signal?.aborted ? canceled : refused);
    }
    return result.notes;
  },
  colorTrack: (id,color) => withHistory('Change track color', () => set(s => ({
    tracks:s.tracks.map(t=>t.id===id ? {...t,color} : t),
    regions:s.regions.map(r=>r.trackId===id ? {...r,color} : r),
  }))),
  crossfadeClips: (from,to,beats,equalPower) => {
    const s = get();
    const a=s.regions.find(r=>r.id===from), b=s.regions.find(r=>r.id===to);
    if (!a || !b || a===b || a.kind!=='audio' || b.kind!=='audio' || !Number.isFinite(beats) ||
        beats<=0 || beats>Math.min(a.durationBeats,b.durationBeats)) return;
    const start = a.startBeat+a.durationBeats-beats;
    const curve = equalPower === true ? -1 : 0;
    withHistory('Crossfade stems',()=>set({regions:s.regions.map(r=>
      r.id===from ? {...r, fadeOutBeats:beats,fadeOutCurve:curve,fadeOutMode:equalPower === 'sCurve' ? 'sCurve' : 'level',crossfadeOutBeats:beats} :
      r.id===to ? {...r,startBeat:start,fadeInBeats:beats,fadeInCurve:curve,fadeInMode:equalPower === 'sCurve' ? 'sCurve' : 'level'} : r),
      totalBars: Math.max(s.totalBars, Math.ceil((start+b.durationBeats)/s.timeSigNum))}));
  },
  updateTrack: (trackId, patch) => {
    const keys = Object.keys(patch);
    const isVisualOnly = keys.length === 1 && keys[0] === 'showAutomation';
    const { selectedTrackIds, tracks } = get();
    const changingArm = patch.recordArm !== undefined;
    if (changingArm) {
      // Keep deliberate live MIDI instrument changes possible. A microphone
      // take always stays on its original strip until the file is finalized.
      const switchingMidi = get().isRecording && patch.recordArm &&
        tracks.some(t => t.id === get().activeRecordTrackId && t.kind === 'midi') &&
        tracks.some(t => t.id === trackId && t.kind === 'midi');
      if ((get().isRecording && !switchingMidi) || recordingBusy()) {
        get().showToast('Stop the take before changing the recording track.');
        return;
      }
      if (patch.recordArm && !tracks.some(t => t.id === trackId && canRecord(t))) {
        get().showToast('Choose an Audio or MIDI track for recording.');
        return;
      }
    }
    const applyBatch = !changingArm && patch.name === undefined && selectedTrackIds.length > 1 && selectedTrackIds.includes(trackId);
    const batchSet = applyBatch ? new Set(selectedTrackIds) : null;
    if (patch.outputBusId && blockedAuxDestinations(tracks, applyBatch ? selectedTrackIds : [trackId]).has(patch.outputBusId)) {
      get().showToast('That output would create feedback. Choose a different bus or Stereo Out.');
      return;
    }
    const applyPatch = () => {
      set((s) => {
        const nextTracks = s.tracks.map((t) => {
          if (t.id !== trackId && !(batchSet && batchSet.has(t.id) && t.kind !== 'master')) return t;
          const updated = { ...t, ...patch };
          engineBridge.sendTrackChannel(updated);
          return updated;
        });
        return { tracks: patch.recordArm ? armOnly(nextTracks, trackId) : nextTracks };
      });
      if (patch.recordArm) {
        const target = tracks.find(t => t.id === trackId)!;
        if (target.kind === 'midi') {
          get().updateMidiRouting({ activeTrackId: trackId });
          if (get().isRecording) set({ activeRecordTrackId: trackId });
        }
        get().showToast('Record → ' + target.name);
      }
      if (changingArm || patch.inputMonitor !== undefined) void scheduleEngineSync();
    };

    if (isVisualOnly) {
      applyPatch();
      return;
    }

    const trk = get().tracks.find((t) => t.id === trackId);
    const trackName = trk?.name ?? 'Track';
    const isContinuous =
      patch.pan !== undefined || patch.trimDb !== undefined || patch.heightPx !== undefined;
    const label =
      patch.name !== undefined
        ? `Rename Track "${patch.name}"`
        : patch.pan !== undefined
          ? `Adjust Pan (${trackName})`
          : patch.trimDb !== undefined
            ? `Adjust Input Trim (${trackName})`
            : patch.phaseInvert !== undefined
              ? `Toggle Phase Invert (${trackName})`
              : patch.color !== undefined
                ? `Change Track Color (${trackName})`
                : patch.outputBusId !== undefined
                  ? `Change Output Routing (${trackName})`
                  : patch.groupId !== undefined
                    ? `Change Track Group (${trackName})`
                    : patch.automationMode !== undefined
                      ? `Automation Mode: ${patch.automationMode}`
                      : `Update ${trackName}`;

    withHistory(
      label,
      applyPatch,
      isContinuous ? { coalesceKey: `track:${trackId}:${keys.sort().join(',')}` } : undefined,
    );
  },

  applyImportedPluginAssignments: async (original, edited, signal) => {
    const canceled = 'Apply canceled. Your current assignments are unchanged.';
    if (signal?.aborted) throw new Error(canceled);
    const originals = new Map(original.map(track => [track.id, track.inserts]));
    const updated = new Map(edited.filter(track => track.inserts !== originals.get(track.id))
      .map(track => [track.id, track.inserts]));
    if (!updated.size) return;
    const current = get().tracks;
    const currentById = new Map(current.map(track => [track.id, track]));
    if ([...updated.keys()].some(id => currentById.get(id)?.inserts !== originals.get(id))) {
      throw new Error('Plug-in assignments changed during review. Reopen the review to apply your changes.');
    }

    const tracks = current.map(track => {
      const inserts = updated.get(track.id);
      return inserts ? { ...track, inserts } : track;
    });
    const activeSlots = new Set(tracks.flatMap(track => track.inserts.map(insert => insert.id)));
    const label = 'Apply imported plug-in assignments';
    const apply = () => set(state => ({
      tracks,
      openPluginWindows: state.openPluginWindows.filter(window => activeSlots.has(window.pluginId)),
    }));
    const leaving = isTauriRuntime() ? departingPlugins(current, tracks) : [];
    if (!leaving.length) {
      withHistory(label, apply);
      void scheduleEngineSync(true);
      return;
    }
    // A single group choice can replace several different live sounds.
    // Keep each old preset by slot, and commit the entire review or none of it.
    let refused = 'The session changed. Reopen the review to apply your changes.';
    await retireForHistory(leaving, presets => {
      const before = rememberPresets(historySnapshot(), presets);
      apply();
      recordSnapshotTransition(label, before);
      void scheduleEngineSync(true);
      refused = '';
    }, 'Assignments kept', { signal, onError: message => { refused = message; } });
    if (refused) throw new Error(signal?.aborted ? canceled : refused);
  },

  setTrackFaderLinked: (trackId, faderDb) => {
    const clean = clamp(Math.round(faderDb * 10) / 10, -72, 6);
    const state = get();
    const target = state.tracks.find((t) => t.id === trackId);
    if (!target) return;
    const delta = clean - target.faderDb;
    const multiBatch =
      state.selectedTrackIds.length > 1 && state.selectedTrackIds.includes(trackId)
        ? new Set(state.selectedTrackIds)
        : null;
    const writeAuto = state.isPlaying;
    const maxBeats = Math.max(state.totalBars * state.timeSigNum, 256);
    const liveBeat = Math.round(clamp(engineBridge.getLatestFrame().playheadBeats, 0, maxBeats) * 4) / 4;
    const writeTrackAuto = (t: Track, nextDb: number) => {
      if (!writeAuto || (t.automationMode !== 'Touch' && t.automationMode !== 'Latch')) {
        return { automationLanes: t.automationLanes, showAutomation: t.showAutomation };
      }
      const autoVal = clamp(Math.round(dbToFaderNorm(nextDb) * 100) / 100, 0, 1);
      const lane = t.automationLanes[0] ?? { param: 'volume' as const, visible: true, points: [] };
      const existingIdx = lane.points.findIndex((p) => Math.abs(p.beat - liveBeat) < 0.2);
      const nextPoints =
        existingIdx >= 0
          ? lane.points.map((p, i) => (i === existingIdx ? { ...p, value: autoVal } : p))
          : [...lane.points, { id: `ap_${Date.now()}_${Math.random()}`, beat: liveBeat, value: autoVal }].sort(
              (a, b) => a.beat - b.beat,
            );
      return {
        automationLanes: [{ ...lane, visible: true, points: nextPoints }, ...t.automationLanes.slice(1)],
        showAutomation: true,
      };
    };
    withHistory(
      `Adjust Fader (${target.name})`,
      () => {
        set((s) => ({
          tracks: s.tracks.map((t) => {
            if (t.id === trackId) {
              const autoPatch = writeTrackAuto(t, clean);
              const updated = { ...t, faderDb: clean, ...autoPatch };
              engineBridge.sendTrackChannel(updated);
              return updated;
            }
            if (
              (multiBatch && multiBatch.has(t.id) && t.kind !== 'master') ||
              (target.groupId && t.groupId === target.groupId && t.kind === target.kind)
            ) {
              const nextDb = clamp(Math.round((t.faderDb + delta) * 10) / 10, -72, 6);
              const autoPatch = writeTrackAuto(t, nextDb);
              const updated = {
                ...t,
                faderDb: nextDb,
                ...autoPatch,
              };
              engineBridge.sendTrackChannel(updated);
              return updated;
            }
            return t;
          }),
        }));
      },
      { coalesceKey: `fader:${trackId}` },
    );
  },

  toggleTrackMuteLinked: (trackId) => {
    const state = get();
    const target = state.tracks.find((t) => t.id === trackId);
    if (!target) return;
    const nextMute = !target.mute;
    const multiBatch =
      state.selectedTrackIds.length > 1 && state.selectedTrackIds.includes(trackId)
        ? new Set(state.selectedTrackIds)
        : null;
    withHistory(`${nextMute ? 'Mute' : 'Unmute'} ${target.name}`, () => {
      set((s) => ({
        tracks: s.tracks.map((t) => {
          if (
            t.id === trackId ||
            (multiBatch && multiBatch.has(t.id) && t.kind !== 'master') ||
            (target.groupId && t.groupId === target.groupId)
          ) {
            const updated = { ...t, mute: nextMute };
            engineBridge.sendTrackChannel(updated);
            return updated;
          }
          return t;
        }),
      }));
    });
  },

  toggleTrackSolo: (trackId) => {
    const state = get();
    const target = state.tracks.find((t) => t.id === trackId);
    if (!target) return;
    const nextSolo = !target.solo;
    const multiBatch =
      state.selectedTrackIds.length > 1 && state.selectedTrackIds.includes(trackId)
        ? new Set(state.selectedTrackIds)
        : null;
    withHistory(`${nextSolo ? 'Solo' : 'Unsolo'} ${target.name}`, () => {
      set((s) => ({
        tracks: s.tracks.map((t) => {
          if (t.id === trackId || (multiBatch && multiBatch.has(t.id) && t.kind !== 'master')) {
            const updated = { ...t, solo: nextSolo };
            engineBridge.sendTrackChannel(updated);
            return updated;
          }
          return t;
        }),
      }));
    });
  },

  setTrackAutomationMode: (trackId, automationMode) =>
    get().updateTrack(trackId, { automationMode }),

  toggleTrackAutomationVisible: (trackId) => {
    const t = get().tracks.find((item) => item.id === trackId);
    if (!t) return;
    get().updateTrack(trackId, { showAutomation: !t.showAutomation });
  },

  upsertAutomationPoint: (trackId, beat, value) => {
    const maxBeats = Math.max(get().totalBars * get().timeSigNum, 256);
    const cleanBeat = Math.round(clamp(beat, 0, maxBeats) * 4) / 4;
    const cleanVal = clamp(Math.round(value * 100) / 100, 0, 1);
    withHistory(
      'Edit Automation Curve',
      () => {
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
      { coalesceKey: `auto:${trackId}` },
    );
  },

  removeAutomationPoint: (trackId, pointId) => {
    withHistory('Remove Automation Point', () => {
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
    });
  },

  clearTrackAutomation: (trackId) => {
    const track = get().tracks.find((item) => item.id === trackId);
    if (!track) return;
    const maxBeats = Math.max(get().totalBars * get().timeSigNum, 256);
    const baseVal = clamp(Math.round(dbToFaderNorm(track.faderDb) * 100) / 100, 0, 1);
    withHistory(`Clear Automation (${track.name})`, () => {
      set((s) => ({
        tracks: s.tracks.map((t) => {
          if (t.id !== trackId) return t;
          const lane = t.automationLanes[0] ?? { param: 'volume' as const, visible: true, points: [] };
          return {
            ...t,
            automationLanes: [
              {
                ...lane,
                points: [
                  { id: `ap_reset_start_${Date.now()}`, beat: 0, value: baseVal },
                  { id: `ap_reset_end_${Date.now() + 1}`, beat: maxBeats, value: baseVal },
                ],
              },
              ...t.automationLanes.slice(1),
            ],
          };
        }),
      }));
    });
    scheduleEngineSync();
    get().showToast(`Reset volume automation on ${track.name}`);
  },

  addSend: (trackId, targetBusId) => {
    if (blockedAuxDestinations(get().tracks, [trackId]).has(targetBusId)) {
      get().showToast('That send would create feedback. Choose a different bus.');
      return;
    }
    const busName = get().tracks.find((t) => t.id === targetBusId)?.name ?? 'Bus';
    withHistory(`Add Send to ${busName}`, () => {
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
    });
  },

  updateSend: (trackId, sendId, patch) => {
    if (patch.enabled) {
      const { tracks } = get();
      const send = tracks.find(t => t.id === trackId)?.sends.find(s => s.id === sendId);
      if (send && blockedAuxDestinations(tracks, [trackId]).has(send.targetBusId)) {
        get().showToast('That send would create feedback. Change the return routing first.');
        return;
      }
    }
    const isLevel = patch.levelDb !== undefined;
    withHistory(
      isLevel ? 'Adjust Send Level' : 'Update Send Routing',
      () => {
        set((s) => ({
          tracks: s.tracks.map((t) =>
            t.id === trackId
              ? { ...t, sends: t.sends.map((snd) => (snd.id === sendId ? { ...snd, ...patch } : snd)) }
              : t,
          ),
        }));
      },
      isLevel ? { coalesceKey: `send:${trackId}:${sendId}` } : undefined,
    );
  },

  removeSend: (trackId, sendId) => {
    withHistory('Remove Send', () => {
      set((s) => ({
        tracks: s.tracks.map((t) =>
          t.id === trackId ? { ...t, sends: t.sends.filter((snd) => snd.id !== sendId) } : t,
        ),
      }));
    });
  },

  addStockPlugin: (trackId, kind) => {
    const inst = createStockPlugin(kind);
    const meta = STOCK_PLUGIN_CATALOG.find((item) => item.kind === kind);
    const nextRecent = recordRecentPlugin(get().recentPlugins, {
      type: 'stock',
      kind,
      name: inst.name,
      category: meta?.category ?? 'DSP',
    });
    saveRecentPlugins(nextRecent);
    withHistory(`Insert ${inst.name}`, () => {
      set((s) => ({
        recentPlugins: nextRecent,
        tracks: s.tracks.map((t) => (t.id === trackId ? { ...t, inserts: [...t.inserts, inst] } : t)),
      }));
    });
    get().openPluginWindow(trackId, inst.id);
  },

  addStockPluginChain: (trackId, kinds) => {
    if (!kinds.length || !get().tracks.some(track => track.id === trackId)) return;
    const inserts = kinds.map(kind => createStockPlugin(kind));
    let nextRecent = get().recentPlugins;
    for (const inst of inserts) {
      if (inst.kind === 'external') continue;
      const meta = STOCK_PLUGIN_CATALOG.find((item) => item.kind === inst.kind);
      nextRecent = recordRecentPlugin(nextRecent, {
        type: 'stock',
        kind: inst.kind,
        name: inst.name,
        category: meta?.category ?? 'DSP',
      });
    }
    saveRecentPlugins(nextRecent);
    withHistory(`Add ${inserts.map(insert => insert.name).join(', ')}`, () => {
      set((s) => ({
        recentPlugins: nextRecent,
        tracks: s.tracks.map((t) => (t.id === trackId ? { ...t, inserts: [...t.inserts, ...inserts] } : t)),
      }));
    });
    const last = inserts[inserts.length - 1];
    get().openPluginWindow(trackId, last.id);
    get().showToast(`Added ${inserts.map(insert => insert.name).join(', ')}`);
  },

  addExternalPlugin: (trackId, plugin) => {
    const inst: PluginInstance = {
      id: `ext_${crypto.randomUUID()}`,
      kind: 'external',
      name: plugin.name,
      vendor: plugin.vendor,
      externalUid: plugin.uid ?? '',
      externalFormat: plugin.format,
      externalPath: plugin.path,
      sandboxed: plugin.sandboxed,
      stateChunkB64: '',
      externalParams: {},
      bypass: false,
      mode: 'Stereo',
      sidechainSourceId: null,
      params: { mixPct: 100, outputDb: 0 },
    };
    const nextRecent = recordRecentPlugin(get().recentPlugins, {
      type: 'external',
      name: plugin.name,
      vendor: plugin.vendor,
      format: plugin.format,
      uid: plugin.uid,
      path: plugin.path,
      category: plugin.category,
    });
    saveRecentPlugins(nextRecent);
    withHistory(`Insert ${plugin.name}`, () => {
      set((s) => ({
        recentPlugins: nextRecent,
        tracks: s.tracks.map((t) => (t.id === trackId ? { ...t, inserts: [...t.inserts, inst] } : t)),
      }));
    });
    get().openPluginWindow(trackId, inst.id);
    get().showToast(`Inserted ${plugin.vendor} · ${plugin.name} (${plugin.format})`);
  },

  clearRecentPlugins: () => {
    saveRecentPlugins([]);
    set({ recentPlugins: [] });
  },

  duplicatePlugin: (trackId, pluginId) => {
    const track = get().tracks.find((t) => t.id === trackId);
    const idx = track?.inserts.findIndex((p) => p.id === pluginId) ?? -1;
    if (!track || idx < 0) return;
    const source = track.inserts[idx];
    const prefix = source.kind === 'external' ? 'ext' : 'plg';
    const cloned = clonePluginForInsert(source, `${prefix}_${crypto.randomUUID()}`);
    withHistory(`Duplicate ${source.name}`, () => {
      set((s) => ({
        tracks: s.tracks.map((t) => {
          if (t.id !== trackId) return t;
          const next = [...t.inserts];
          next.splice(idx + 1, 0, cloned);
          return { ...t, inserts: next };
        }),
      }));
    });
    get().openPluginWindow(trackId, cloned.id);
    get().showToast(`Duplicated ${source.name} into Insert ${idx + 2}`);
  },

  resetPluginDefaults: (trackId, pluginId) => {
    const track = get().tracks.find((t) => t.id === trackId);
    const insert = track?.inserts.find((p) => p.id === pluginId);
    if (!track || !insert || insert.kind === 'external') return;
    const template = createStockPlugin(insert.kind, insert.id);
    monitorInsert(trackId, pluginId);
    withHistory(`Reset ${insert.name} to defaults`, () => {
      set((s) => ({
        tracks: s.tracks.map((t) =>
          t.id === trackId
            ? {
                ...t,
                inserts: t.inserts.map((p) =>
                  p.id === pluginId
                    ? {
                        ...p,
                        params: { ...template.params },
                        eqBands: template.eqBands ? template.eqBands.map((b) => ({ ...b })) : undefined,
                      }
                    : p,
                ),
              }
            : t,
        ),
      }));
    });
    get().showToast(`Reset ${insert.name} to factory defaults`);
  },

  movePluginStep: (trackId, pluginId, delta) => {
    const track = get().tracks.find((t) => t.id === trackId);
    const idx = track?.inserts.findIndex((p) => p.id === pluginId) ?? -1;
    if (!track || idx < 0) return;
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= track.inserts.length) return;
    get().reorderPlugins(trackId, idx, nextIdx);
  },

  applyPluginSnapshot: (trackId, pluginId, patch) => {
    const insert = get().tracks.find((t) => t.id === trackId)?.inserts.find((p) => p.id === pluginId);
    if (!insert) return;
    monitorInsert(trackId, pluginId);
    withHistory(`Switch ${insert.name} A/B state`, () => {
      set((s) => ({
        tracks: s.tracks.map((t) =>
          t.id === trackId
            ? {
                ...t,
                inserts: t.inserts.map((p) =>
                  p.id === pluginId
                    ? {
                        ...p,
                        ...(patch.params ? { params: { ...patch.params } } : {}),
                        ...(patch.eqBands ? { eqBands: patch.eqBands.map((b) => ({ ...b })) } : {}),
                        ...(patch.mode ? { mode: patch.mode } : {}),
                        ...(patch.sidechainSourceId !== undefined ? { sidechainSourceId: patch.sidechainSourceId } : {}),
                      }
                    : p,
                ),
              }
            : t,
        ),
      }));
    });
  },

  copyFxChain: (trackId) => {
    const track = get().tracks.find((t) => t.id === trackId);
    if (!track || track.inserts.length === 0) {
      get().showToast('Track has no insert plug-ins to copy');
      return;
    }
    const copied = track.inserts.map((ins, i) => clonePluginForInsert(ins, `copy_${i}_${ins.id}`));
    set({ copiedFxChain: copied });
    get().showToast(`Copied ${copied.length} FX insert${copied.length === 1 ? '' : 's'} from ${track.name}`);
  },

  pasteFxChain: (trackId) => {
    const chain = get().copiedFxChain;
    const track = get().tracks.find((t) => t.id === trackId);
    if (!track || !chain || chain.length === 0) return;
    const appended = chain.map((ins) => {
      const prefix = ins.kind === 'external' ? 'ext' : 'plg';
      return clonePluginForInsert(ins, `${prefix}_${crypto.randomUUID()}`);
    });
    withHistory(`Paste FX Chain (${track.name})`, () => {
      set((s) => ({
        tracks: s.tracks.map((t) =>
          t.id === trackId ? { ...t, inserts: [...t.inserts, ...appended] } : t,
        ),
      }));
    });
    get().showToast(`Pasted ${appended.length} insert${appended.length === 1 ? '' : 's'} onto ${track.name}`);
  },

  setExternalPluginParamValue: (trackId, pluginId, paramId, valueNormalized) => {
    const clamped = Math.max(0, Math.min(1, valueNormalized));
    void engineBridge.setExternalPluginParam(pluginId, paramId, clamped);
    set((s) => ({
      tracks: s.tracks.map((t) =>
        t.id === trackId
          ? {
              ...t,
              inserts: t.inserts.map((p) =>
                p.id === pluginId
                  ? {
                      ...p,
                      externalParams: {
                        ...(p.externalParams ?? {}),
                        [paramId]: clamped,
                      },
                    }
                  : p,
              ),
            }
          : t,
      ),
    }));
  },

  captureExternalPluginState: async (trackId, pluginId) => {
    const generation = projectGeneration;
    try {
      const b64 = await engineBridge.getExternalPluginState(pluginId);
      if (generation !== projectGeneration) return;
      if (!b64) {
        get().showToast('No preset chunk returned by plugin');
        return;
      }
      set((s) => ({
        tracks: s.tracks.map((t) =>
          t.id === trackId
            ? {
                ...t,
                inserts: t.inserts.map((p) =>
                  p.id === pluginId ? { ...p, stateChunkB64: b64 } : p,
                ),
              }
            : t,
        ),
        projectDirty: true,
      }));
      get().showToast('Saved 3rd-party plugin preset state to project');
    } catch (err) {
      if (generation === projectGeneration) get().showToast(`Could not snapshot state: ${String(err)}`);
    }
  },

  removePlugin: (trackId, pluginId) => {
    const track = get().tracks.find(t => t.id === trackId);
    const insert = track?.inserts.find(p => p.id === pluginId);
    if (!track || !insert) return;
    const label = 'Remove ' + insert.name;
    const remove = () => set(s => ({
      tracks: s.tracks.map(t => t.id === trackId
        ? { ...t, inserts: t.inserts.filter(p => p.id !== pluginId) } : t),
      openPluginWindows: s.openPluginWindows.filter(w => w.pluginId !== pluginId),
    }));
    if (!isTauriRuntime() || insert.kind !== 'external' || !insert.externalPath) {
      return withHistory(label, remove);
    }
    return retireForHistory([{ ...track, inserts: [insert] }], presets => {
      const before = rememberPresets(historySnapshot(), presets);
      remove();
      recordSnapshotTransition(label, before);
      void scheduleEngineSync(true);
    });
  },

  togglePluginBypass: (trackId, pluginId) => {
    const plg = get()
      .tracks.find((t) => t.id === trackId)
      ?.inserts.find((p) => p.id === pluginId);
    if (!plg || plg.logicRecall === 'unmatched' || plg.logicRecall === 'skipped') {
      get().showToast('Choose a replacement in File → Review imported plug-in assignments.');
      return;
    }
    if (monitorInsert(trackId, pluginId) && !plg.bypass) {
      void scheduleEngineSync(true);
      return;
    }
    withHistory(`${plg?.bypass ? 'Enable' : 'Bypass'} ${plg?.name ?? 'Plugin'}`, () => {
      set((s) => ({
        tracks: s.tracks.map((t) =>
          t.id === trackId
            ? { ...t, inserts: t.inserts.map((p) => (p.id === pluginId ? { ...p, bypass: !p.bypass } : p)) }
            : t,
        ),
      }));
    });
  },

  setPluginMode: (trackId, pluginId, mode) => {
    const trk = get().tracks.find((t) => t.id === trackId);
    const slot = trk?.inserts.findIndex((p) => p.id === pluginId) ?? -1;
    const plgName = slot >= 0 && trk ? trk.inserts[slot].name : 'Plugin';
    withHistory(`${plgName} Mode: ${mode}`, () => {
      // The native rack omits skipped inserts, so UI slot indices are not stable.
      monitorInsert(trackId, pluginId);
      set((s) => ({
        tracks: s.tracks.map((t) =>
          t.id === trackId
            ? { ...t, inserts: t.inserts.map((p) => (p.id === pluginId ? { ...p, mode } : p)) }
            : t,
        ),
      }));
    });
  },

  setPluginSidechain: (trackId, pluginId, sidechainSourceId) => {
    const { tracks } = get();
    const insert = tracks.find(t => t.id === trackId)?.inserts.find(i => i.id === pluginId);
    // Do not offer or mutate a routing assignment the processor cannot read.
    // Legacy saved IDs are left intact for round trips.
    if (!insert || !supportsExternalSidechain(insert)) return;
    if (sidechainSourceId && auxSidechainFeedbackSources(tracks, trackId).has(sidechainSourceId)) {
      get().showToast(AUX_SIDECHAIN_LOOP);
      return;
    }
    monitorInsert(trackId, pluginId);
    withHistory('Set Plugin Sidechain', () => {
      set((s) => ({
        tracks: s.tracks.map((t) =>
          t.id === trackId
            ? { ...t, inserts: t.inserts.map((p) => (p.id === pluginId ? { ...p, sidechainSourceId } : p)) }
            : t,
        ),
      }));
    });
  },

  setPluginParam: (trackId, pluginId, key, value) => {
    if (key === 'selectedBand') {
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
      return;
    }
    const trk = get().tracks.find((t) => t.id === trackId);
    const slot = trk?.inserts.findIndex((p) => p.id === pluginId) ?? -1;
    const plgName = slot >= 0 && trk ? trk.inserts[slot].name : 'Plugin';
    withHistory(
      `Adjust ${plgName}`,
      () => {
        monitorInsert(trackId, pluginId);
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
      typeof value === 'number' ? { coalesceKey: `plg:${pluginId}:${key}` } : undefined,
    );
  },

  updateEqBand: (trackId, pluginId, bandId, patch) => {
    monitorInsert(trackId, pluginId);
    const isNumericDrag =
      patch.freq !== undefined ||
      patch.gain !== undefined ||
      patch.q !== undefined ||
      patch.dynamicRange !== undefined;
    withHistory(
      `Edit EQ Band ${bandId}`,
      () => {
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
      isNumericDrag
        ? { coalesceKey: `eq:${pluginId}:${bandId}:${Object.keys(patch).sort().join(',')}` }
        : undefined,
    );
  },

  reorderPlugins: (trackId, fromIndex, toIndex) => {
    if (fromIndex === toIndex) return;
    withHistory('Reorder Plugin Chain', () => {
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
    });
  },

  transferPlugin: (sourceTrackId, pluginId, targetTrackId, targetIndex, copy = false) => {
    const state = get();
    const srcTrack = state.tracks.find((t) => t.id === sourceTrackId);
    const dstTrack = state.tracks.find((t) => t.id === targetTrackId);
    const srcIndex = srcTrack?.inserts.findIndex((p) => p.id === pluginId) ?? -1;
    if (!srcTrack || !dstTrack || srcIndex < 0 || dstTrack.kind === 'vca') return;

    const source = srcTrack.inserts[srcIndex];
    if (source.logicRecall === 'unmatched' || source.logicRecall === 'skipped') {
      state.showToast('Choose a replacement in File → Review imported plug-in assignments.');
      return;
    }

    const sameTrack = sourceTrackId === targetTrackId;
    if (!copy && sameTrack) {
      const destSlot = clamp(targetIndex ?? srcTrack.inserts.length - 1, 0, Math.max(0, srcTrack.inserts.length - 1));
      if (destSlot !== srcIndex) {
        get().reorderPlugins(sourceTrackId, srcIndex, destSlot);
      }
      return;
    }

    const blockedSc = supportsExternalSidechain(source)
      ? auxSidechainFeedbackSources(state.tracks, targetTrackId)
      : new Set<string>();
    const safeSidechain =
      source.sidechainSourceId && !blockedSc.has(source.sidechainSourceId) ? source.sidechainSourceId : null;

    if (copy) {
      const prefix = source.kind === 'external' ? 'ext' : 'plg';
      const cloned = clonePluginForInsert(
        { ...source, sidechainSourceId: safeSidechain },
        `${prefix}_${crypto.randomUUID()}`,
      );
      const insertAt = clamp(targetIndex ?? dstTrack.inserts.length, 0, dstTrack.inserts.length);
      withHistory(`Copy ${source.name} to ${dstTrack.name}`, () => {
        set((s) => ({
          tracks: s.tracks.map((t) => {
            if (t.id !== targetTrackId) return t;
            const next = [...t.inserts];
            next.splice(insertAt, 0, cloned);
            return { ...t, inserts: next };
          }),
        }));
      });
      if (source.kind === 'external' && isTauriRuntime()) {
        void engineBridge.getExternalPluginState(source.id).then((chunk) => {
          if (!chunk) return;
          set((s) => ({
            tracks: s.tracks.map((t) =>
              t.id === targetTrackId
                ? {
                    ...t,
                    inserts: t.inserts.map((p) => (p.id === cloned.id ? { ...p, stateChunkB64: chunk } : p)),
                  }
                : t,
            ),
          }));
        }).catch(() => {});
      }
      get().showToast(`Copied ${source.name} to ${dstTrack.name}`);
      return;
    }

    const movedPlugin: PluginInstance = {
      ...source,
      params: { ...source.params },
      eqBands: source.eqBands ? source.eqBands.map((b) => ({ ...b })) : undefined,
      externalParams: source.externalParams ? { ...source.externalParams } : undefined,
      sidechainSourceId: safeSidechain,
    };
    const insertAt = clamp(targetIndex ?? dstTrack.inserts.length, 0, dstTrack.inserts.length);
    withHistory(`Move ${source.name} to ${dstTrack.name}`, () => {
      set((s) => ({
        tracks: s.tracks.map((t) => {
          if (t.id === sourceTrackId) {
            return { ...t, inserts: t.inserts.filter((p) => p.id !== pluginId) };
          }
          if (t.id === targetTrackId) {
            const next = [...t.inserts];
            next.splice(insertAt, 0, movedPlugin);
            return { ...t, inserts: next };
          }
          return t;
        }),
        openPluginWindows: s.openPluginWindows.map((w) =>
          w.pluginId === pluginId ? { ...w, trackId: targetTrackId } : w,
        ),
      }));
    });
    get().showToast(`Moved ${source.name} to ${dstTrack.name}`);
  },

  transferSend: (sourceTrackId, sendId, targetTrackId, copy = false) => {
    if (sourceTrackId === targetTrackId) return;
    const state = get();
    const srcTrack = state.tracks.find((t) => t.id === sourceTrackId);
    const dstTrack = state.tracks.find((t) => t.id === targetTrackId);
    const send = srcTrack?.sends.find((s) => s.id === sendId);
    if (!srcTrack || !dstTrack || !send || dstTrack.kind === 'vca' || dstTrack.kind === 'master') return;
    if (blockedAuxDestinations(state.tracks, [targetTrackId]).has(send.targetBusId)) {
      state.showToast('That send would create feedback. Choose a different track.');
      return;
    }
    const busName = state.tracks.find((t) => t.id === send.targetBusId)?.name ?? 'Bus';
    const nextSend: TrackSend = copy
      ? { ...send, id: `snd_${Date.now()}_${Math.random().toString(36).slice(2, 6)}` }
      : { ...send };

    withHistory(`${copy ? 'Copy' : 'Move'} Send (${busName}) to ${dstTrack.name}`, () => {
      set((s) => ({
        tracks: s.tracks.map((t) => {
          if (!copy && t.id === sourceTrackId) {
            return { ...t, sends: t.sends.filter((item) => item.id !== sendId) };
          }
          if (t.id === targetTrackId) {
            const existingIdx = t.sends.findIndex((item) => item.targetBusId === send.targetBusId);
            const sends =
              existingIdx >= 0
                ? t.sends.map((item, i) =>
                    i === existingIdx
                      ? { ...item, levelDb: send.levelDb, preFader: send.preFader, enabled: send.enabled }
                      : item,
                  )
                : [...t.sends, nextSend];
            return { ...t, sends };
          }
          return t;
        }),
      }));
    });
    get().showToast(`${copy ? 'Copied' : 'Moved'} ${busName} send to ${dstTrack.name}`);
  },

  openPluginWindow: (trackId, pluginId) => {
    const track = get().tracks.find(t => t.id === trackId);
    const plugin = track?.inserts.find(p => p.id === pluginId);
    if (!track || !plugin || get().logicPlaybackBusy) return;
    if (get().selectedTrackId !== trackId || get().selectedTrackIds.length > 1) get().selectTrack(trackId);
    if (plugin.logicRecall === 'unmatched' || plugin.logicRecall === 'skipped') {
      get().showToast('Choose a replacement in File → Review imported plug-in assignments.');
      return;
    }
    if (plugin.kind === 'external') {
      // The initial switch check quiesced the old project. File-menu
      // imports can wait for native I/O without a visible HTML dialog.
      if (foreignImportRunning()) {
        get().showToast('Wait for the project import to finish, then reopen this editor.');
        return;
      }
      const title = `${track.name} · Insert ${track.inserts.indexOf(plugin) + 1} · ${plugin.name}`;
      const session = openingSession;
      const epoch = engineBridge.editorOpenEpoch;
      const blocked = () => epoch === null || epoch !== engineBridge.editorOpenEpoch ||
        foreignImportRunning() || get().logicPlaybackBusy || get().updatingNow ||
        get().editRecoveryBusy || get().savingProject || !!bundleLoads;
      if (blocked()) return;
      monitorInsert(trackId, pluginId);
      void scheduleEngineSync(true, true).then(() => {
        if (session !== openingSession || blocked()) return;
        const current = get().tracks.find(t => t.id === trackId)?.inserts.find(p => p.id === pluginId);
        if (current) return engineBridge.openExternalPluginEditor(pluginId, engineBridge.recallLogicInsert(current), title);
      }).catch(error => {
        if (session === openingSession) get().showToast(`Could not open ${title}: ${String(error)}`);
      });
      return;
    }
    if (monitorInsert(trackId, pluginId)) void scheduleEngineSync(true);
    set(s => ({
      openPluginWindows: [
        ...s.openPluginWindows.filter(w => w.pluginId !== pluginId).slice(-2),
        { trackId, pluginId },
      ],
    }));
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

  scanExternalPlugins: async (customPath) => {
    if (get().scanningPlugins) return;
    set({ scanningPlugins: true });
    const trimmed = customPath?.trim();
    const extra = trimmed ? [trimmed] : (get().workspace?.custom_plugin_paths ?? []);
    try {
      const { plugins: discovered, skipped } = await engineBridge.scanExternalPlugins(extra, customPath === '');
      const stamp = new Date().toISOString().replace('T', ' ').slice(0, 16);
      set({ externalPlugins: discovered, skippedPluginModules: skipped, lastPluginScanAt: stamp });
      void get().refreshWorkspaceStatus();
      if (customPath !== undefined) {
        get().showToast(`Scanned VST3 & CLAP directories — ${discovered.length} installed`);
      }
    } catch {
      if (customPath !== undefined) get().showToast('Could not scan or save the plug-in folders. Check folder access and try again.');
    } finally {
      set({ scanningPlugins: false });
    }
  },

  createRegionOnTrack: (trackId, preferredStartBeat) => {
    const state = get();
    const track = state.tracks.find((t) => t.id === trackId);
    if (!track || (track.kind !== 'audio' && track.kind !== 'midi')) return;
    if (track.kind === 'audio' && isTauriRuntime()) {
      void get().importLocalAudioToTrack(trackId, Math.max(0, preferredStartBeat));
      return;
    }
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
              fadeInBeats: 0,
              fadeOutBeats: 0,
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

    withHistory(`Create Region "${newRegion.name}"`, () => {
      set((s) => ({
        regions: [...s.regions, newRegion],
        selectedTrackId: trackId,
        selectedRegionId: id,
        selectedRegionIds: [id],
        totalBars: neededBars,
      }));
    });
    state.showToast(`Created ${track.kind === 'midi' ? 'MIDI' : 'Audio'} region "${newRegion.name}"`);
  },

  updateRegion: (regionId, patch) => {
    const keys = Object.keys(patch);
    if (keys.some(k => ['startBeat', 'durationBeats', 'trackId', 'midiNotes', 'id', 'kind'].includes(k)) &&
        recordingIntoClip(regionId)) return;
    const isContinuous =
      patch.clipGainDb !== undefined ||
      patch.fadeInBeats !== undefined ||
      patch.fadeOutBeats !== undefined ||
      patch.fadeInPitch !== undefined || patch.fadeOutPitch !== undefined ||
      patch.fadeInRate !== undefined || patch.fadeOutRate !== undefined ||
      patch.fadeInCurve !== undefined ||
      patch.fadeOutCurve !== undefined ||
      patch.offsetBeats !== undefined;
    const label =
      patch.clipGainDb !== undefined
        ? 'Adjust Clip Gain'
        : patch.fadeInBeats !== undefined || patch.fadeOutBeats !== undefined
          ? 'Adjust Clip Fade'
          : patch.name !== undefined
            ? `Rename Clip "${patch.name}"`
            : 'Edit Clip';
    withHistory(
      label,
      () => {
        set((s) => ({
          regions: s.regions.map((r) => (r.id === regionId ? { ...r, ...patch } : r)),
        }));
      },
      isContinuous ? { coalesceKey: `region:${regionId}:${keys.sort().join(',')}` } : undefined,
    );
  },

  moveRegion: (regionId, startBeat, trackId) => {
    get().moveSelectedRegions([{ regionId, startBeat, trackId }]);
  },

  moveSelectedRegions: (moves) => {
    if (!moves.length || moves.some(m => recordingIntoClip(m.regionId))) return;
    const state = get();
    const placements = resolveRegionMoves(state.regions, state.tracks, moves);
    const changed = placements.filter(p => p.region.trackId !== p.trackId || p.region.startBeat !== p.startBeat);
    if (!changed.length) return;
    const moveMap = new Map(changed.map(p => [p.region.id, p]));
    let neededBars = state.totalBars;
    const nextRegions = state.regions.map((r) => {
      const move = moveMap.get(r.id);
      if (!move) return r;
      neededBars = Math.max(
        neededBars,
        Math.ceil((move.startBeat + r.durationBeats + 2) / state.timeSigNum),
      );
      return { ...r, trackId: move.trackId, startBeat: move.startBeat };
    });
    withHistory(
      moves.length > 1 ? `Move ${moves.length} Clips` : `Move "${changed[0].region.name}"`,
      () => {
        set({ regions: nextRegions, totalBars: neededBars });
        if (state.selectedRegionId && changed.some(p =>
          p.trackId !== p.region.trackId && state.selectedRegionIds.includes(p.region.id))) {
          state.setSelectedRegions([state.selectedRegionId, ...state.selectedRegionIds]);
        }
      },
    );
  },

  copySelectedRegionsToMoves: (moves) => {
    if (!moves.length) return;
    const state = get();
    const clones: TimelineRegion[] = [];
    let neededBars = state.totalBars;
    const occupied = [...state.regions];

    for (let i = 0; i < moves.length; i++) {
      const m = moves[i];
      const src = state.regions.find((r) => r.id === m.regionId);
      if (!src) continue;
      const destTrackId = m.trackId ?? src.trackId;
      const dstTrack = state.tracks.find((t) => t.id === destTrackId);
      if (!dstTrack || dstTrack.kind !== src.kind) continue;

      const siblings = occupied.filter((r) => r.trackId === destTrackId);
      const cleanStart = findNonOverlappingStartBeat(siblings, src.durationBeats, Math.max(0, m.startBeat));
      const copyId = `${src.id}_copy_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 5)}`;
      const cloned: TimelineRegion = {
        ...structuredClone(src),
        ...copyMidiContent(src),
        id: copyId,
        trackId: destTrackId,
        startBeat: cleanStart,
        name: src.name.endsWith(' Copy') ? src.name : `${src.name} Copy`,
      };
      clones.push(cloned);
      occupied.push(cloned);
      neededBars = Math.max(neededBars, Math.ceil((cleanStart + src.durationBeats + 2) / state.timeSigNum));
    }

    if (!clones.length) return;
    withHistory(
      clones.length > 1 ? `Copy ${clones.length} Clips` : `Copy "${clones[0].name}"`,
      () => {
        set({
          regions: [...state.regions, ...clones],
          totalBars: neededBars,
          selectedRegionId: clones[0].id,
          selectedRegionIds: clones.map((c) => c.id),
          hasUnsavedChanges: true,
        });
      },
    );
    state.showToast(`Copied ${clones.length} clip${clones.length === 1 ? '' : 's'}`);
  },

  trimRegionEdge: (regionId, edge, desiredBeat) => {
    const state = get();
    const target = state.regions.find((r) => r.id === regionId);
    if (!target || recordingIntoClip(regionId)) return;
    const siblings = state.regions.filter((r) => r.trackId === target.trackId);
    if (!Number.isFinite(desiredBeat)) return;
    const bounds = resolveNonOverlappingTrim(target, edge, desiredBeat, siblings, Math.min(0.5, target.durationBeats));
    const resolved = audioTrimBounds(target, edge, bounds, siblings);
    const shift = resolved.startBeat - target.startBeat;
    if (Math.abs(shift) < 1e-9 && Math.abs(resolved.durationBeats - target.durationBeats) < 1e-9) return;
    const neededBars = Math.max(
      state.totalBars,
      Math.ceil((resolved.startBeat + resolved.durationBeats + 2) / state.timeSigNum),
    );
    withHistory(
      `Trim "${target.name}"`,
      () => {
        set((s) => ({
          regions: s.regions.map((r) =>
            r.id === regionId
              ? {
                  ...r,
                  startBeat: resolved.startBeat,
                  durationBeats: resolved.durationBeats,
                  ...trimMidiContent(r, shift, resolved.durationBeats),
                  offsetBeats: edge === 'left' ? Math.max(0, Math.round((r.offsetBeats + shift) * 100) / 100) : r.offsetBeats,
                  ...trimAudioContent(r, shift, resolved.durationBeats),
                }
              : r,
          ),
          totalBars: neededBars,
        }));
      },
      { coalesceKey: `trim:${regionId}:${edge}` },
    );
  },

  splitRegionAtBeat: (regionId, splitBeat) => {
    const state = get();
    const target = state.regions.find((r) => r.id === regionId);
    if (!target || recordingIntoClip(regionId)) return;
    const effectiveSplit = resolveSmartSplitBeat(target, splitBeat, 0.25);
    if (effectiveSplit === null) {
      get().showToast('Region is too short to split');
      return;
    }
    // The absolute split was already rounded by resolveSmartSplitBeat.
    // Use one exact boundary for both clip edges and the MIDI note projection.
    const rel = effectiveSplit - target.startBeat;
    const rightDuration = target.durationBeats - rel;
    const midi = splitMidiContent(target, rel, rightDuration);

    const left: TimelineRegion = {
      ...target,
      durationBeats: rel,
      fadeInBeats: Math.min(target.fadeInBeats,rel),
      fadeOutBeats: 0,
      crossfadeOutBeats: 0,
      ...audioWindow(target, 0, rel),
      ...midi.left,
    };

    const rightId = `${target.id}_r_${Date.now()}`;
    const right: TimelineRegion = {
      ...target,
      id: rightId,
      name: `${target.name} (2)`,
      startBeat: effectiveSplit,
      durationBeats: rightDuration,
      offsetBeats: target.offsetBeats + rel,
      fadeOutBeats: Math.min(target.fadeOutBeats,target.durationBeats-rel),
      fadeInBeats: 0,
      ...audioWindow(target, rel, target.durationBeats),
      ...midi.right,
    };

    withHistory(`Split "${target.name}"`, () => {
      set((s) => ({
        regions: s.regions.flatMap((r) => (r.id === regionId ? [left, right] : [r])),
        selectedRegionId: rightId,
        selectedRegionIds: [rightId],
      }));
    });
    get().showToast(`Split "${target.name}" at beat ${effectiveSplit}`);
  },

  regionClipboard: null,

  copySelectedRegions: () => {
    const state = get();
    const regions = state.regions.filter(r => state.selectedRegionIds.includes(r.id));
    if (!regions.length) return;
    const sources = state.sourceBeats.filter(source => regions.some(r => r.sourceBeatId === source.id));
    set({ regionClipboard: structuredClone({ regions, sources, bundle: state.currentBundleDir }) });
  },

  pasteRegions: (beat, destinationId) => {
    const state = get();
    const clipboard = state.regionClipboard;
    if (!clipboard || clipboard.bundle !== state.currentBundleDir) return;
    const singleLane = clipboard.regions.every(r => r.trackId === clipboard.regions[0].trackId);
    const trackFor = (r: TimelineRegion) => singleLane ? destinationId : r.trackId;
    if (clipboard.regions.some(r => !state.tracks.some(t => t.id === trackFor(r) && t.kind === r.kind))) {
      state.showToast(singleLane ? 'Choose a track of the same type to paste clips' : 'The original tracks are needed for a multi-track paste');
      return;
    }
    const firstBeat = Math.min(...clipboard.regions.map(r => r.startBeat));
    const copies = structuredClone(clipboard.regions).map(r => ({
      ...r, ...copyMidiContent(r), id: crypto.randomUUID(), trackId: trackFor(r),
      startBeat: Math.max(0, beat) + r.startBeat - firstBeat,
    }));
    withHistory('Paste clips', () => {
      set({
        regions: [...state.regions, ...copies],
        sourceBeats: [...state.sourceBeats, ...clipboard.sources.filter(source => !state.sourceBeats.some(s => s.id === source.id))],
        totalBars: Math.max(state.totalBars, ...copies.map(r => Math.ceil((r.startBeat + r.durationBeats) / state.timeSigNum))),
      });
      get().setSelectedRegions(copies.map(r => r.id));
    });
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
      ...copyMidiContent(target),
    };
    withHistory(`Duplicate "${target.name}"`, () => {
      set((s) => ({
        regions: [...s.regions, copy],
        selectedRegionId: copyId,
        selectedRegionIds: [copyId],
        totalBars: neededBars,
      }));
    });
    const barNum = Math.floor(cleanStart / state.timeSigNum) + 1;
    state.showToast(`Duplicated "${target.name}" at Bar ${barNum}`);
  },

  duplicateSelectedRegions: () => {
    const state = get();
    const selSet = new Set(state.selectedRegionIds);
    const targets = state.regions.filter((r) => selSet.has(r.id));
    if (targets.length === 0) return;
    if (targets.length === 1) {
      state.duplicateRegion(targets[0].id);
      return;
    }
    const maxEnd = Math.max(...targets.map((r) => r.startBeat + r.durationBeats));
    const minStart = Math.min(...targets.map((r) => r.startBeat));
    const groupOffset = Math.max(1, maxEnd - minStart);
    const copies: TimelineRegion[] = [];
    let neededBars = state.totalBars;
    targets.forEach((t, idx) => {
      const siblings = [...state.regions, ...copies].filter((r) => r.trackId === t.trackId);
      const start = findNonOverlappingStartBeat(siblings, t.durationBeats, t.startBeat + groupOffset);
      neededBars = Math.max(neededBars, Math.ceil((start + t.durationBeats + 2) / state.timeSigNum));
      copies.push({
        ...t,
        id: `${t.id}_dup_${Date.now()}_${idx}`,
        startBeat: start,
        name: `${t.name} Copy`,
        ...copyMidiContent(t),
      });
    });
    const newIds = copies.map((c) => c.id);
    withHistory(`Duplicate ${copies.length} Clips`, () => {
      set((s) => ({
        regions: [...s.regions, ...copies],
        selectedRegionId: newIds[0] ?? s.selectedRegionId,
        selectedRegionIds: newIds,
        totalBars: neededBars,
      }));
    });
    state.showToast(`Duplicated ${copies.length} selected clips`);
  },

  deleteRegion: (regionId) => {
    const state = get();
    const target = state.regions.find((r) => r.id === regionId);
    if (!target || recordingIntoClip(regionId)) return;
    withHistory(`Delete "${target.name}"`, () => {
      set((s) => {
        const remaining = s.regions.filter((r) => r.id !== regionId);
        const remainingSourceBeats = s.sourceBeats.filter((b) =>
          remaining.some((r) => r.sourceBeatId === b.id),
        );
        const nextOnSameTrack = remaining.find((r) => r.trackId === target.trackId);
        const nextSelReg =
          s.selectedRegionId === regionId ? (nextOnSameTrack?.id ?? null) : s.selectedRegionId;
        const nextSelIds = s.selectedRegionIds.filter((id) => id !== regionId);
        return {
          regions: remaining,
          sourceBeats: remainingSourceBeats,
          selectedRegionId: nextSelReg,
          selectedRegionIds: nextSelIds.length > 0 ? nextSelIds : nextSelReg ? [nextSelReg] : [],
        };
      });
    });
    state.showToast(`Deleted region "${target.name}"`);
  },

  deleteSelectedRegions: () => {
    const state = get();
    if (state.selectedRegionIds.some(recordingIntoClip)) return;
    const selSet = new Set(state.selectedRegionIds);
    if (selSet.size === 0) return;
    if (selSet.size === 1) {
      state.deleteRegion([...selSet][0]);
      return;
    }
    withHistory(`Delete ${selSet.size} Clips`, () => {
      set((s) => {
        const remaining = s.regions.filter((r) => !selSet.has(r.id));
        const remainingSourceBeats = s.sourceBeats.filter((b) =>
          remaining.some((r) => r.sourceBeatId === b.id),
        );
        const nextSel = remaining[0]?.id ?? null;
        return {
          regions: remaining,
          sourceBeats: remainingSourceBeats,
          selectedRegionId: nextSel,
          selectedRegionIds: nextSel ? [nextSel] : [],
        };
      });
    });
    state.showToast(`Deleted ${selSet.size} selected clips`);
  },

  nudgeSelectedRegions: (direction) => {
    const state = get();
    const activeIds =
      state.selectedRegionIds.length > 0
        ? state.selectedRegionIds
        : state.selectedRegionId
          ? [state.selectedRegionId]
          : [];
    if (activeIds.length === 0) return;
    const step = snapToStepBeats(state.snap, state.timeSigNum) * direction;
    const idSet = new Set(activeIds);
    const moves = state.regions
      .filter((r) => idSet.has(r.id))
      .map((r) => ({ regionId: r.id, startBeat: Math.max(0, r.startBeat + step) }));
    withHistory(direction < 0 ? 'Nudge Clips Left' : 'Nudge Clips Right', () => {
      get().moveSelectedRegions(moves);
    });
  },

  toggleMuteSelectedRegions: () => {
    const state = get();
    const activeIds =
      state.selectedRegionIds.length > 0
        ? state.selectedRegionIds
        : state.selectedRegionId
          ? [state.selectedRegionId]
          : [];
    if (activeIds.length === 0) return;
    const idSet = new Set(activeIds);
    const targets = state.regions.filter((r) => idSet.has(r.id));
    if (targets.length === 0) return;
    const nextMuted = !targets.every((r) => r.muted);
    withHistory(nextMuted ? 'Mute Clips' : 'Unmute Clips', () => {
      set((s) => ({
        regions: s.regions.map((r) => (idSet.has(r.id) ? { ...r, muted: nextMuted } : r)),
      }));
    });
    state.showToast(nextMuted ? `Muted ${targets.length} clip(s)` : `Unmuted ${targets.length} clip(s)`);
  },

  undo: () => {
    const state = get();
    const result = undoHistory(state.commandHistory);
    if (!result.entry) return;
    return applyRestoredSnapshot(result, `Undo: ${result.entry.label}`);
  },

  redo: () => {
    const state = get();
    const result = redoHistory(state.commandHistory);
    if (!result.entry) return;
    return applyRestoredSnapshot(result, `Redo: ${result.entry.label}`);
  },

  undoTimeline: () => {
    get().undo();
  },

  jumpHistoryTo: (cursor) => {
    const state = get();
    const res = jumpToHistoryCursor(state.commandHistory, cursor);
    if (res.direction === 'none') return;
    const verb = res.direction === 'undo' ? 'Undid' : 'Redid';
    const toastText =
      res.steps === 1 && res.label
        ? `${res.direction === 'undo' ? 'Undo' : 'Redo'}: ${res.label}`
        : `${verb} ${res.steps} step${res.steps > 1 ? 's' : ''}`;
    return applyRestoredSnapshot(res, toastText);
  },

  clearCommandHistory: () => {
    const next = clearHistory(get().commandHistory);
    set(syncHistoryFlags(next));
    get().showToast('Cleared undo/redo history');
  },

  beginHistoryTransaction: (label) => {
    const state = get();
    const next = beginTransaction(state.commandHistory, label, historySnapshot());
    set(syncHistoryFlags(next));
  },

  commitHistoryTransaction: () => {
    const state = get();
    const next = commitTransaction(state.commandHistory, historySnapshot());
    set(syncHistoryFlags(next));
  },

  cancelHistoryTransaction: () => {
    const state = get();
    const next = cancelTransaction(state.commandHistory);
    set(syncHistoryFlags(next));
  },

  setThemeMode: (mode) => {
    const themeId = get().studioTheme;
    saveThemePrefs(mode, themeId);
    applyThemeToDocument(mode, themeId);
    set({ themeMode: mode });
    get().showToast(mode === 'light' ? 'Light Studio mode enabled' : 'Dark Studio mode enabled');
  },

  toggleThemeMode: () => {
    const next = get().themeMode === 'dark' ? 'light' : 'dark';
    get().setThemeMode(next);
  },

  setRiffEnabled: (enabled) => {
    set({ riffEnabled: enabled });
    if (!saveRiffPreference(enabled)) {
      get().showToast('Your RIFF preference applies for this session. This device could not save it.');
    }
  },

  setStudioTheme: (themeId) => {
    const mode = get().themeMode;
    saveThemePrefs(mode, themeId);
    applyThemeToDocument(mode, themeId);
    set({ studioTheme: themeId });
    const spec = getStudioThemeSpec(themeId);
    get().showToast(`Theme: ${spec.name}`);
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
    const gates: Array<[number, number]> = phrases.map((p) => [p.startBeat, p.endBeat]);
    withHistory(`Strip Silence (${thresholdDb} dB)`, () => {
      set((s) => ({
        regions: s.regions.map((item) =>
          item.id === regionId
            ? { ...item, stripSilenceThresholdDb: thresholdDb, peaks: cleanedPeaks, activeGates: gates,
                trimmedAudio: updateTrimmedGates(item, gates, threshLin) }
            : item,
        ),
        hasUnsavedChanges: true,
      }));
    });
    scheduleEngineSync(true);
    get().showToast(`Strip Silence isolated ${phrases.length} vocal phrases (${thresholdDb} dB gate)`);
  },

  toggleReverseRegion: (regionId) => {
    const r = get().regions.find((item) => item.id === regionId && item.kind === 'audio');
    if (!r) return;
    const nextReversed = !r.reversed;
    withHistory(nextReversed ? `Reverse "${r.name}"` : `Restore "${r.name}"`, () => {
      set((s) => ({
        regions: s.regions.map((item) => (item.id === regionId ? { ...item, reversed: nextReversed } : item)),
        hasUnsavedChanges: true,
      }));
    });
    scheduleEngineSync(true);
    get().showToast(nextReversed ? `Reversed "${r.name}"` : `Restored forward playback on "${r.name}"`);
  },

  normalizeRegion: (regionId) => {
    const r = get().regions.find((item) => item.id === regionId && item.kind === 'audio');
    if (!r || !r.peaks || r.peaks.length === 0) return;
    const maxPeak = r.peaks.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    if (maxPeak < 0.0001) {
      get().showToast('Clip is silent — cannot normalize');
      return;
    }
    const targetLin = Math.pow(10, -1 / 20);
    const rawGainDb = 20 * Math.log10(targetLin / maxPeak);
    const nextGainDb = clamp(Math.round(rawGainDb * 10) / 10, -18, 18);
    withHistory(`Normalize "${r.name}" (-1.0 dBFS)`, () => {
      set((s) => ({
        regions: s.regions.map((item) => (item.id === regionId ? { ...item, clipGainDb: nextGainDb } : item)),
        hasUnsavedChanges: true,
      }));
    });
    scheduleEngineSync(true);
    get().showToast(`Normalized "${r.name}" (${nextGainDb >= 0 ? '+' : ''}${nextGainDb.toFixed(1)} dB to -1.0 dBFS)`);
  },

  setCompSegmentTake: (regionId, segmentId, takeId) =>
    editComp(regionId, 'Switch Vocal Comp Take', r => switchCompTake(r, segmentId, takeId)),

  swipeCompRange: (regionId, takeId, startBeat, endBeat) =>
    editComp(regionId, 'Swipe Vocal Comp Range', r => paintCompRange(r, takeId, startBeat, endBeat)),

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
    withHistory('Add MIDI Note', () => {
      set((s) => ({
        regions: s.regions.map((r) =>
          r.id === regionId && r.kind === 'midi'
            ? { ...r, midiNotes: [...(r.midiNotes ?? []), newNote] }
            : r,
        ),
      }));
    });
  },

  copyMidiNotesBatch: (regionId, notes) => {
    if (!notes.length) return;
    const region = get().regions.find((r) => r.id === regionId && r.kind === 'midi');
    if (!region) return;
    const added: MidiNote[] = notes.map((n, i) => ({
      ...n,
      id: `mn_copy_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 6)}`,
    }));
    withHistory(`Copy ${added.length} MIDI Note${added.length === 1 ? '' : 's'}`, () => {
      set((s) => ({
        regions: s.regions.map((r) =>
          r.id === regionId && r.kind === 'midi'
            ? { ...r, midiNotes: [...(r.midiNotes ?? []), ...added] }
            : r,
        ),
      }));
    });
  },

  deleteMidiNote: (regionId, noteIds) => {
    const ids = typeof noteIds === 'string' ? new Set([noteIds]) : noteIds;
    if (!ids.size) return false;
    for (const id of ids) {
      if (midiTake.containsNote(regionId, id)) {
        get().showToast('Stop recording before deleting notes from this take.');
        return false;
      }
    }
    withHistory(ids.size === 1 ? 'Delete MIDI Note' : 'Delete MIDI Notes', () => {
      set((s) => ({
        regions: s.regions.map((r) =>
          r.id === regionId && r.kind === 'midi'
            ? { ...r, midiNotes: (r.midiNotes ?? []).filter(n => !ids.has(n.id)) }
            : r,
        ),
      }));
    });
    return true;
  },

  updateMidiNote: (regionId, noteId, patch, gesture) => {
    withHistory(
      patch.velocity !== undefined ? 'Adjust MIDI Velocity' : 'Edit MIDI Note',
      () => {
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
      gesture ? { coalesceKey: gesture, coalesceWindowMs: Infinity }
        : { coalesceKey: `midi-note:${regionId}:${noteId}` },
    );
  },

  updateMidiNotesBatch: (regionId, notes, action, gesture) => {
    // The pointer-down snapshot may be stale by the very next move: live MIDI
    // notes arrive and acquire their performed lengths independently. Patch
    // only the fields this tool owns, never replace the complete live list.
    const region = get().regions.find(r => r.id === regionId && r.kind === 'midi');
    if (!region?.midiNotes) return;
    const byId = new Map(notes.map(n => [n.id, n]));
    let changed = false;
    const midiNotes = region.midiNotes.map(current => {
      const edit = byId.get(current.id);
      if (!edit) return current;
      const velocity = action === 'velocity' ? edit.velocity : current.velocity;
      const pitch = action === 'velocity' ? current.pitch : edit.pitch;
      const startBeat = action === 'move' ? edit.startBeat : current.startBeat;
      if (velocity === current.velocity && pitch === current.pitch && startBeat === current.startBeat) return current;
      changed = true;
      return { ...current, velocity, pitch, startBeat };
    });
    if (!changed) return;
    const labels = {
      move: 'Move MIDI Notes',
      transpose: 'Transpose MIDI Notes',
      velocity: 'Edit MIDI Velocity Curve',
    };
    withHistory(
      labels[action],
      () => set(s => ({
        regions: s.regions.map(r => r === region ? { ...r, midiNotes } : r),
      })),
      // Coalesce one continuous drag, never independent edits performed
      // in quick succession (for example, transpose followed by delete).
      gesture ? { coalesceKey: gesture, coalesceWindowMs: Infinity } : undefined,
    );
  },

  applyMidiVelocityCurvePreset: (regionId, preset, selectedIds) => {
    const labels: Record<typeof preset, string> = {
      crescendo: 'Applied Crescendo velocity curve',
      decrescendo: 'Applied Decrescendo velocity curve',
      accent: 'Applied Downbeat Accent velocity pattern',
      compress: 'Compressed note velocity dynamics (50%)',
    };
    withHistory(`Velocity Preset: ${preset}`, () => {
      set((s) => ({
        regions: s.regions.map((r) =>
          r.id === regionId && r.kind === 'midi' && r.midiNotes
            ? { ...r, midiNotes: applyVelocityPreset(r.midiNotes, preset, selectedIds) }
            : r,
        ),
      }));
    });
    get().showToast(labels[preset]);
  },

  quantizeRegionMidi: (regionId, gridBeats, selectedIds) => {
    const gridLabel = gridBeats === 0.25 ? '1/16' : gridBeats === 0.5 ? '1/8' : '1/4';
    const count = editMidiTiming(regionId, `Quantize MIDI (${gridLabel})`, (notes, clipBeats) =>
      applyMidiQuantize(notes, gridBeats, 1, { clipBeats, selectedIds }));
    get().showToast(count
      ? `Quantized ${count} ${count === 1 ? 'note' : 'notes'} to the ${gridLabel} grid`
      : `No changes on the ${gridLabel} grid. Repeats and clip edges are protected.`);
  },

  humanizeRegionMidi: (regionId, selectedIds) => {
    const count = editMidiTiming(regionId, 'Humanize MIDI', (notes, clipBeats) =>
      applyMidiHumanize(notes, 0.045, 11, Date.now() & 0xffff, { clipBeats, selectedIds }));
    get().showToast(count ? `Humanized ${count} ${count === 1 ? 'note' : 'notes'}` : 'No timing or velocity changes');
  },

  updateMidiRouting: (patch) => {
    const state = get();
    // Keep recorded gates in sync with the native router when the old key-up
    // would be filtered out, transposed to another pitch or no longer routed.
    const previous = state.midiRouting;
    const requested = { ...previous, ...patch };
    const changed = requested.activeTrackId !== previous.activeTrackId ||
      requested.channelFilter !== previous.channelFilter ||
      requested.transposeSemitones !== previous.transposeSemitones ||
      requested.midiThru !== previous.midiThru;
    const off = changed ? allMidiNotesOff(state) : null;
    const next = off ? { ...off.midiRouting, ...patch, lastEvent: null } : requested;
    const targetTrack =
      state.tracks.find((t) => t.id === next.activeTrackId && t.kind === 'midi') ??
      state.tracks.find((t) => t.kind === 'midi');
    set({ ...off, midiRouting: { ...next, activeTrackId: targetTrack?.id ?? '' } });
    void engineBridge.setMidiRouting({
      activeTrackId: targetTrack?.id ?? '',
      channelFilter: next.channelFilter,
      transposeSemitones: next.transposeSemitones,
      velocityBias: next.velocityBias,
      midiThru: next.midiThru,
    });
  },

  triggerVirtualMidiNote: (pitch, velocity, isNoteOn) => {
    const state = get();
    const targetTrack =
      state.tracks.find((t) => t.id === state.midiRouting.activeTrackId && t.kind === 'midi') ??
      state.tracks.find((t) => t.kind === 'midi');
    if (!targetTrack) return;
    const ch = state.midiRouting.channelFilter > 0 ? state.midiRouting.channelFilter - 1 : 0;
    // Desktop virtual keys travel through the same native transform as
    // controllers. Only the browser preview needs a local transform.
    const native = isTauriRuntime();
    const transposed = clamp(pitch + (native ? 0 : state.midiRouting.transposeSemitones), 0, 127);
    const shapedVel = clamp(velocity + (native ? 0 : state.midiRouting.velocityBias), 1, 127);
    const bytes = isNoteOn ? [0x90 | ch, transposed, shapedVel] : [0x80 | ch, transposed, 0];
    void engineBridge.sendVirtualMidi(bytes, targetTrack.index);
  },

  sendMidiPanic: () => {
    set(allMidiNotesOff);
    void engineBridge.sendMidiPanic();
    get().showToast('MIDI Panic — All Notes Off sent to active instrument track');
  },

  handleIncomingMidiEvent: (evt) => {
    set((s) => {
      const beat = engineBridge.getLatestFrame().playheadBeats;
      const regions = midiKeys.release(s.regions, beat, evt);
      let recording: Partial<DawState> = {};
      if (evt.kind === 'note_on' && evt.note !== undefined && s.isRecording) {
        const track = s.tracks.find(t => t.id === evt.targetTrackId && t.kind === 'midi');
        if (track?.recordArm) {
          recording = recordMidiAtBeat(regions === s.regions ? s : { ...s, regions }, track, beat, midiTake,
            { event: evt, keys: midiKeys });
        }
      }

      return {
        regions,
        ...recording,
        midiRouting: {
          ...s.midiRouting,
          sustainDown: midiKeys.sustainDown,
          activeNotes: midiKeys.activeNotes,
          lastEvent: evt,
        },
      };
    });
  },

  setYoutubeModalOpen: (open) => set({ youtubeModalOpen: open }),
  setBandLabModalOpen: (open) => set({ bandLabModalOpen: open }),

  addImportedYouTubeBeat: (meta, syncTempo) => {
    const state = get();
    const nonMaster = state.tracks.filter((t) => t.kind !== 'master');
    const master = state.tracks.find((t) => t.kind === 'master')!;
    const trackId = `trk_yt_${Date.now()}`;
    const regionId = `reg_yt_${Date.now()}`;
    const seed = meta.videoTitle.split('').reduce((a, c) => a + c.charCodeAt(0), 77);
    const fallback = generateDeterministicPeaks(320, seed, 'beat');
    const peaks = meta.peaks && meta.peaks.length > 0 ? meta.peaks : fallback.peaks;
    const transients =
      meta.transients && meta.transients.length > 0 ? meta.transients : fallback.transients;
    const targetBpm = syncTempo ? meta.detectedBpm : state.bpm;
    const durationBeats = Math.max(4, Math.round(((meta.durationSeconds * targetBpm) / 60) * 4) / 4);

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
      synthPatch: 'analog-pad',
      automationMode: 'Read',
      showAutomation: false,
      automationLanes: [
        {
          param: 'volume',
          visible: true,
          points: [
            { id: `ap_${trackId}_1`, beat: 0, value: 0.76 },
            { id: `ap_${trackId}_2`, beat: durationBeats, value: 0.76 },
          ],
        },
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
      durationBeats,
      offsetBeats: 0,
      clipGainDb: 0,
      fadeInBeats: 0,
      fadeOutBeats: 0,
      fadeInCurve: 0,
      fadeOutCurve: -0.2,
      crossfadeOutBeats: 0,
      color: '#F59E0B',
      muted: false,
      wavPath: meta.wavRelativePath,
      peakCachePath: meta.wavRelativePath.replace(/^audio\//, 'peaks/').replace(/\.wav$/, '.peak'),
      bwfOriginSample: 0,
      detectedBpm: meta.detectedBpm,
      detectedKeyRoot: meta.detectedKeyRoot || 'C',
      detectedKeyScale: meta.detectedKeyScale === 'Major' ? 'Major' : 'Minor',
      keyConfidence: meta.keyConfidence ?? 0,
      sourceBeatId: meta.id,
      peaks,
      transients: transients.map((t) => Math.round(t * durationBeats * 100) / 100),
    };

    withHistory(`Import YouTube Beat "${meta.videoTitle.slice(0, 26)}"`, () => {
      set({
        tracks: [newTrack, ...nonMaster.map((t, i) => ({ ...t, index: i + 1 })), { ...master, index: nonMaster.length + 1 }],
        regions: [newRegion, ...state.regions],
        sourceBeats: [meta, ...state.sourceBeats],
        selectedTrackId: trackId,
        selectedRegionId: regionId,
        selectedRegionIds: [regionId],
        bpm: targetBpm,
        totalBars: Math.max(state.totalBars, Math.ceil((durationBeats + 4) / state.timeSigNum)),
        youtubeModalOpen: false,
        hasUnsavedChanges: true,
      });
    });
    if (syncTempo) {
      engineBridge.sendTransport('bpm', meta.detectedBpm);
    }
    scheduleEngineSync(true);
    state.showToast(
      `Imported "${meta.videoTitle.slice(0, 34)}" (24b/48kHz WAV · ${meta.detectedBpm} BPM · Tags embedded)`,
    );
  },

  openFindBpmForRegion: async (regionId) => {
    const r = get().regions.find((item) => item.id === regionId);
    if (!r || r.kind !== 'audio') return;
    try {
      const analysis = await engineBridge.analyzeRegionBpm(r, get().bpm, get().currentBundleDir);
      set((s) => ({
        regions: s.regions.map((item) =>
          item.id === r.id
            ? {
                ...item,
                detectedBpm: analysis.detectedBpm,
                detectedKeyRoot: analysis.detectedKeyRoot,
                detectedKeyScale: analysis.detectedKeyScale,
                keyConfidence: analysis.keyConfidence,
              }
            : item
        ),
        bpmModal: {
          open: true,
          regionId: r.id,
          regionName: r.name,
          detectedBpm: analysis.detectedBpm,
          halfTimeBpm: analysis.halfTimeBpm,
          doubleTimeBpm: analysis.doubleTimeBpm,
          selectedMultiplier: 1,
          confidence: analysis.confidence,
          onsetCount: analysis.onsetCount || (r.transients?.length ?? 0),
          detectedKeyRoot: analysis.detectedKeyRoot,
          detectedKeyScale: analysis.detectedKeyScale,
          keyConfidence: analysis.keyConfidence,
          altKeyRoot: analysis.altKeyRoot,
          altKeyScale: analysis.altKeyScale,
        },
      }));
    } catch (err) {
      get().showToast(`BPM & Key analysis unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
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
    withHistory(`Sync Tempo (${targetBpm.toFixed(1)} BPM)`, () => {
      set((s) => ({
        bpm: targetBpm,
        regions: s.regions.map((r) => (r.id === m.regionId ? { ...r, detectedBpm: targetBpm } : r)),
        bpmModal: { ...s.bpmModal, open: false },
      }));
    });
    engineBridge.sendTransport('bpm', targetBpm);
    get().showToast(`Synced project tempo to ${targetBpm.toFixed(1)} BPM`);
  },

  applyKeyModalToProject: (useAlt = false) => {
    const m = get().bpmModal;
    const root = useAlt ? m.altKeyRoot : m.detectedKeyRoot;
    const scale: 'Major' | 'Minor' =
      (useAlt ? m.altKeyScale : m.detectedKeyScale) === 'Major' ? 'Major' : 'Minor';
    withHistory(`Sync Key (${root} ${scale})`, () => {
      set((s) => ({
        keyRoot: root,
        keyScale: scale,
        bpmModal: { ...s.bpmModal, open: false },
      }));
    });
    get().showToast(`Synced project key to ${root} ${scale}`);
  },

  applyBpmAndKeyModalToProject: (useAlt = false) => {
    const m = get().bpmModal;
    const targetBpm =
      m.selectedMultiplier === 0.5
        ? m.halfTimeBpm
        : m.selectedMultiplier === 2
          ? m.doubleTimeBpm
          : m.detectedBpm;
    const root = useAlt ? m.altKeyRoot : m.detectedKeyRoot;
    const scale: 'Major' | 'Minor' =
      (useAlt ? m.altKeyScale : m.detectedKeyScale) === 'Major' ? 'Major' : 'Minor';
    withHistory(`Sync Tempo & Key (${targetBpm.toFixed(1)} BPM · ${root} ${scale})`, () => {
      set((s) => ({
        bpm: targetBpm,
        keyRoot: root,
        keyScale: scale,
        regions: s.regions.map((r) =>
          r.id === m.regionId
            ? { ...r, detectedBpm: targetBpm, detectedKeyRoot: root, detectedKeyScale: scale }
            : r
        ),
        bpmModal: { ...s.bpmModal, open: false },
      }));
    });
    engineBridge.sendTransport('bpm', targetBpm);
    get().showToast(`Synced project to ${targetBpm.toFixed(1)} BPM · ${root} ${scale}`);
  },

  closeBpmModal: () => set((s) => ({ bpmModal: { ...s.bpmModal, open: false } })),

  setExportModalOpen: (open) => set({ exportModalOpen: open }),
  setAudioSettingsModalOpen: (open) => set({ audioSettingsModalOpen: open }),

  updateAudioSettings: async (patch) => {
    const state = get();
    if (state.isRecording || state.recordingTransition) {
      set({ audioConfigError: RECORDING_AUDIO_SETTINGS_LOCK });
      return;
    }
    if (state.audioConfigBusy) return; // Never queue a manual change.
    const next = { ...state.audioSettings, ...patch };
    ++audioInventoryRevision;
    if (!isTauriRuntime()) {
      set({ audioSettings: next, audioConfigError: null });
      return;
    }
    set({ audioConfigBusy: true, audioConfigError: null });
    try {
      const inventory = await engineBridge.updateAudioConfig(next);
      if (!inventory) throw new Error('The audio engine did not confirm the change.');
      set(s => ({ audioSettings: withAudioInventory({ ...s.audioSettings, ...patch }, inventory) }));
    } catch (err) {
      set({ audioConfigError: err instanceof Error ? err.message : String(err) });
    } finally {
      set({ audioConfigBusy: false });
    }
  },

  toggleMidiInputPort: async (portId) => {
    const { midiPortBusy, audioSettings } = get();
    const current = audioSettings.midiInputs.find(port => port.id === portId);
    if (midiPortBusy !== null || !current) return;
    const portIndex = Number(portId);
    if (!isTauriRuntime() || !Number.isInteger(portIndex) || portIndex < 0) return;

    // Keep the last confirmed checkbox value until the native port manager replies.
    set({ midiPortBusy: portId, midiPortError: null });
    try {
      if (current.enabled) {
        await engineBridge.disconnectMidiInput(portIndex);
      } else {
        const actual = await engineBridge.connectMidiInput(portIndex);
        if (!actual?.connected || actual.index !== portIndex || actual.name !== current.name) {
          throw new Error('The selected controller did not confirm its connection. Refresh Hardware and retry.');
        }
      }
      set(s => ({
        // The native manager panics the routed instrument on disconnect.
        ...(current.enabled ? allMidiNotesOff(s) : {}),
        audioSettings: {
          ...s.audioSettings,
          midiInputs: s.audioSettings.midiInputs.map(p => p.id === portId ? { ...p, enabled: !current.enabled } : p),
        },
      }));
      get().showToast(`${current.enabled ? 'Disconnected' : 'Connected'} MIDI input: ${current.name}`);
    } catch (err) {
      const message = `${current.name}: ${err instanceof Error ? err.message : String(err)}`;
      set({ midiPortError: message });
      get().showToast(message);
      // The device may have moved or the acknowledgement may have been lost.
      // A failed rescan should never fabricate a new checked state.
      const ports = await engineBridge.getMidiInputs().catch(() => null);
      if (ports) set(s => ({ audioSettings: { ...s.audioSettings, midiInputs: midiInputsFrom(ports) } }));
    } finally {
      ++midiScanRevision;
      set({ midiPortBusy: null });
    }
  },

  setPluginManagerModalOpen: (open, targetId) => set({ pluginManagerModalOpen: open, pluginTargetId: targetId ?? null }),
  setBundleModalOpen: (open) => set({ bundleModalOpen: open }),
  setProjectTitle: (projectTitle) =>
    withHistory('Rename Project', () => {
      set({ projectTitle });
    }),

  // The JSON backup is a read-only capture, not a project Save. Use the
  // same live presets and ordering as Save without advancing any checkpoint,
  // replacing Undo, clearing the dirty indicator, or changing the active path.
  captureManifestBackup: () => {
    const generation = projectGeneration;
    const directory = get().currentBundleDir;
    const changed = trackDocumentEdits();
    const check = () => {
      requireIdleProjectFiles(true);
      if (generation !== projectGeneration || directory !== get().currentBundleDir || changed() ||
          get().logicPlaybackBusy || foreignImportRunning() || get().updatingNow) {
        throw new Error('The session changed. Review your latest edits and export the JSON backup again.');
      }
    };
    return sequenceCapture(async () => {
      check();
      const bundle = await engineBridge.snapshotProjectPlugins(get().exportMonoBundleJson());
      check();
      return bundle;
    });
  },

  updateAiMixConfig: (patch) => {
    const next: AiMixConfig = {
      ...get().aiMixConfig,
      ...patch,
    };
    saveAiMixConfig(next);
    set({
      aiMixConfig: next,
      aiMixConnectionStatus: null,
      aiMixError: null,
      ...(patch.enabled === false && get().activeEditorTab === 'ai-mix' ? { activeEditorTab: 'desk' } : {}),
    });
  },

  testAiMixConnection: async () => {
    const config = get().aiMixConfig;
    set({ aiMixBusy: true, aiMixError: null, aiMixConnectionStatus: null });
    try {
      const status = await testAiProviderLink(config);
      set({ aiMixBusy: false, aiMixConnectionStatus: status, aiMixError: null });
      get().showToast(status);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ aiMixBusy: false, aiMixConnectionStatus: null, aiMixError: msg });
      get().showToast(`AI link check failed: ${msg}`);
    }
  },

  runAiTrackMix: async (trackId, prompt) => {
    const start = get();
    if (!start.aiMixConfig.enabled) {
      const msg = 'Enable AI Mixing in Studio Settings first.';
      set({ aiMixError: msg });
      start.showToast(msg);
      return;
    }
    const cleanPrompt = prompt.trim();
    if (!cleanPrompt) {
      const msg = 'Describe how you want this track mixed before running AI Mix.';
      set({ aiMixError: msg });
      start.showToast(msg);
      return;
    }
    const sourceTrack = start.tracks.find((t) => t.id === trackId);
    if (!sourceTrack) return;

    set({ aiMixBusy: true, aiMixError: null });
    try {
      const auxTracks = start.tracks.filter((t) => t.kind === 'aux');
      const plan = await executeAiMixPrompt(start.aiMixConfig, {
        track: sourceTrack,
        regions: start.regions,
        auxTracks,
        bpm: start.bpm,
        keyRoot: start.keyRoot,
        keyScale: start.keyScale,
        prompt: cleanPrompt,
      });

      const current = get();
      const targetTrack = current.tracks.find((t) => t.id === trackId);
      if (!targetTrack) {
        set({ aiMixBusy: false });
        return;
      }

      const captureSnapshot = (trk: Track, regs: TimelineRegion[]): AiMixTrackSnapshot => ({
        faderDb: trk.faderDb,
        pan: trk.pan,
        trimDb: trk.trimDb,
        inserts: structuredClone(trk.inserts),
        sends: structuredClone(trk.sends),
        regionGains: Object.fromEntries(
          regs.filter((r) => r.trackId === trk.id).map((r) => [r.id, r.clipGainDb]),
        ),
      });

      const existingAiState = current.aiMixByTrack[trackId];
      // Preserve untouched original baseline BEFORE the first AI revision mutates the track.
      const originalSnapshot = existingAiState
        ? existingAiState.original
        : captureSnapshot(targetTrack, current.regions);

      const generatedInserts = materializeAiInserts(plan);
      const nextInserts =
        plan.replaceInserts === false
          ? [...structuredClone(targetTrack.inserts), ...generatedInserts]
          : generatedInserts;

      const nextSends = structuredClone(targetTrack.sends);
      if (typeof plan.sendLevelDb === 'number' && nextSends.length > 0) {
        const activeIdx = nextSends.findIndex((s) => s.enabled);
        const idx = activeIdx >= 0 ? activeIdx : 0;
        nextSends[idx] = { ...nextSends[idx], enabled: true, levelDb: plan.sendLevelDb };
      }

      const nextRegionGains: Record<string, number> = { ...originalSnapshot.regionGains };
      if (typeof plan.clipGainDb === 'number') {
        for (const r of current.regions) {
          if (r.trackId === trackId && r.kind === 'audio') {
            nextRegionGains[r.id] = clamp(plan.clipGainDb, -24, 24);
          }
        }
      }

      const aiSnapshot: AiMixTrackSnapshot = {
        faderDb: plan.faderDb ?? targetTrack.faderDb,
        pan: plan.pan ?? targetTrack.pan,
        trimDb: plan.trimDb ?? targetTrack.trimDb,
        inserts: nextInserts,
        sends: nextSends,
        regionGains: nextRegionGains,
      };

      const revision: AiMixRevision = {
        id: `aimix_${crypto.randomUUID()}`,
        prompt: cleanPrompt,
        summary: plan.summary,
        changes: plan.changes,
        providerLabel: plan.providerLabel,
        timestamp: Date.now(),
        state: aiSnapshot,
      };

      const nextRevisions = [...(existingAiState?.revisions ?? []), revision];
      let backupTrackId = existingAiState?.backupTrackId;
      let nextTracks = current.tracks;
      let nextRegions = current.regions;

      const canCreateBackup =
        !existingAiState &&
        current.aiMixConfig.keepOriginalBackupTrack &&
        (targetTrack.kind === 'audio' || targetTrack.kind === 'midi');

      if (canCreateBackup) {
        const copied = copyArrangeTrack(targetTrack, current.tracks, current.regions);
        const existingNames = new Set(current.tracks.map((t) => t.name));
        let backupName = `${targetTrack.name} (Original)`;
        for (let n = 2; existingNames.has(backupName); n++) {
          backupName = `${targetTrack.name} (Original ${n})`;
        }
        copied.track.name = backupName;
        copied.track.mute = true;
        copied.track.solo = false;
        copied.track.recordArm = false;
        backupTrackId = copied.track.id;
        nextTracks = copied.tracks;
        nextRegions = copied.clips.length > 0 ? [...current.regions, ...copied.clips] : current.regions;
      }

      const applySnapshotToTracks = (tracksIn: Track[], regsIn: TimelineRegion[], snap: AiMixTrackSnapshot) => {
        const updatedTracks = tracksIn.map((t) =>
          t.id === trackId
            ? {
                ...t,
                faderDb: snap.faderDb,
                pan: snap.pan,
                trimDb: snap.trimDb,
                inserts: structuredClone(snap.inserts),
                sends: structuredClone(snap.sends),
              }
            : t,
        );
        const updatedRegions = regsIn.map((r) =>
          r.trackId === trackId && r.id in snap.regionGains
            ? { ...r, clipGainDb: snap.regionGains[r.id] }
            : r,
        );
        return { updatedTracks, updatedRegions };
      };

      const applied = applySnapshotToTracks(nextTracks, nextRegions, aiSnapshot);
      const validIds = new Set(aiSnapshot.inserts.map((p) => p.id));

      withHistory(`AI Mix "${targetTrack.name}"`, () => {
        set((s) => ({
          tracks: applied.updatedTracks,
          regions: applied.updatedRegions,
          openPluginWindows: s.openPluginWindows.filter(
            (w) => w.trackId !== trackId || validIds.has(w.pluginId),
          ),
          aiMixBusy: false,
          aiMixError: null,
          aiMixByTrack: {
            ...s.aiMixByTrack,
            [trackId]: {
              trackId,
              ...(backupTrackId ? { backupTrackId } : {}),
              activeView: 'ai',
              activeRevisionIndex: nextRevisions.length - 1,
              original: originalSnapshot,
              revisions: nextRevisions,
            },
          },
          hasUnsavedChanges: true,
        }));
      });

      void scheduleEngineSync(true);
      get().showToast(
        backupTrackId && !existingAiState
          ? `AI mixed "${targetTrack.name}" · Muted "(Original)" backup saved`
          : `AI mixed "${targetTrack.name}"`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ aiMixBusy: false, aiMixError: msg });
      get().showToast(`AI Mix failed: ${msg}`);
    }
  },

  setAiMixCompareView: (trackId, view, revisionIndex) => {
    const s = get();
    const aiState = s.aiMixByTrack[trackId];
    if (!aiState || aiState.revisions.length === 0) return;

    const targetRevIdx =
      typeof revisionIndex === 'number'
        ? Math.max(0, Math.min(aiState.revisions.length - 1, revisionIndex))
        : aiState.activeRevisionIndex;
    const snap =
      view === 'original'
        ? aiState.original
        : aiState.revisions[targetRevIdx]?.state ?? aiState.original;
    const validIds = new Set(snap.inserts.map((p) => p.id));

    set((prev) => ({
      tracks: prev.tracks.map((t) =>
        t.id === trackId
          ? {
              ...t,
              faderDb: snap.faderDb,
              pan: snap.pan,
              trimDb: snap.trimDb,
              inserts: structuredClone(snap.inserts),
              sends: structuredClone(snap.sends),
            }
          : t,
      ),
      regions: prev.regions.map((r) =>
        r.trackId === trackId && r.id in snap.regionGains
          ? { ...r, clipGainDb: snap.regionGains[r.id] }
          : r,
      ),
      openPluginWindows: prev.openPluginWindows.filter(
        (w) => w.trackId !== trackId || validIds.has(w.pluginId),
      ),
      aiMixByTrack: {
        ...prev.aiMixByTrack,
        [trackId]: {
          ...aiState,
          activeView: view,
          activeRevisionIndex: targetRevIdx,
        },
      },
      hasUnsavedChanges: true,
    }));
    void scheduleEngineSync(true);
  },

  revertTrackFromAiMix: (trackId, removeBackupTrack = false) => {
    const s = get();
    const aiState = s.aiMixByTrack[trackId];
    const track = s.tracks.find((t) => t.id === trackId);
    if (!aiState || !track) return;

    const orig = aiState.original;
    const validIds = new Set(orig.inserts.map((p) => p.id));
    const backupId = removeBackupTrack ? aiState.backupTrackId : undefined;

    withHistory(`Revert AI Mix "${track.name}"`, () => {
      set((prev) => {
        const nextMap = { ...prev.aiMixByTrack };
        delete nextMap[trackId];
        const remainingTracks = prev.tracks
          .filter((t) => !backupId || t.id !== backupId)
          .map((t, index) => {
            const base =
              t.id === trackId
                ? {
                    ...t,
                    faderDb: orig.faderDb,
                    pan: orig.pan,
                    trimDb: orig.trimDb,
                    mute: false,
                    inserts: structuredClone(orig.inserts),
                    sends: structuredClone(orig.sends),
                  }
                : t;
            return base.index === index ? base : { ...base, index };
          });
        const remainingRegions = prev.regions
          .filter((r) => !backupId || r.trackId !== backupId)
          .map((r) =>
            r.trackId === trackId && r.id in orig.regionGains
              ? { ...r, clipGainDb: orig.regionGains[r.id] }
              : r,
          );
        return {
          tracks: remainingTracks,
          regions: remainingRegions,
          openPluginWindows: prev.openPluginWindows.filter(
            (w) =>
              w.trackId !== backupId &&
              (w.trackId !== trackId || validIds.has(w.pluginId)),
          ),
          aiMixByTrack: nextMap,
          hasUnsavedChanges: true,
        };
      });
    });
    void scheduleEngineSync(true);
    s.showToast(`Reverted "${track.name}" back to original mix`);
  },

  finalizeAiMix: (trackId, deleteBackupTrack = false) => {
    const s = get();
    const aiState = s.aiMixByTrack[trackId];
    const track = s.tracks.find((t) => t.id === trackId);
    if (!aiState || !track) return;

    const backupId = deleteBackupTrack ? aiState.backupTrackId : undefined;
    set((prev) => {
      const nextMap = { ...prev.aiMixByTrack };
      delete nextMap[trackId];
      return {
        tracks: backupId
          ? prev.tracks
              .filter((t) => t.id !== backupId)
              .map((t, index) => (t.index === index ? t : { ...t, index }))
          : prev.tracks,
        regions: backupId
          ? prev.regions.filter((r) => r.trackId !== backupId)
          : prev.regions,
        aiMixByTrack: nextMap,
        hasUnsavedChanges: backupId ? true : prev.hasUnsavedChanges,
      };
    });
    if (backupId) void scheduleEngineSync(true);
    s.showToast(
      deleteBackupTrack && backupId
        ? `Kept AI mix on "${track.name}" and removed backup track`
        : `Kept AI mix on "${track.name}"`,
    );
  },

  auditionAiBackupTrack: (trackId, listenToBackup) => {
    const s = get();
    const aiState = s.aiMixByTrack[trackId];
    if (!aiState?.backupTrackId) return;
    const backupId = aiState.backupTrackId;
    const mainTrack = s.tracks.find((t) => t.id === trackId);
    if (!mainTrack) return;

    set((prev) => ({
      tracks: prev.tracks.map((t) => {
        if (t.id === trackId) {
          return { ...t, mute: listenToBackup };
        }
        if (t.id === backupId) {
          return { ...t, mute: !listenToBackup, solo: listenToBackup ? mainTrack.solo : false };
        }
        return t;
      }),
    }));
    void scheduleEngineSync(true);
  },

  exportMonoBundleJson: (titleOverride) => {
    const s = get();
    return buildMonoProjectBundle({
      title: titleOverride?.trim() || s.projectTitle,
      playheadBeat: engineBridge.getLatestFrame().playheadBeats,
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
      notebook: s.notebook,
      tracks: engineBridge.recallLogicMix(s.tracks),
      regions: s.regions,
      sourceBeats: s.sourceBeats,
      referenceTrack: s.referenceTrack,
    });
  },

  importMonoBundleJson: (json) => {
    const blocked = recordingBlocker();
    if (blocked) return { ok: false, error: blocked };
    const parsed = parseMonoProjectBundle(json);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    const b = parsed.bundle;
    // Older Logic imports can have a missing meter. Avoid an infinite bar count.
    if (!b.session.timeSigNum || !b.session.timeSigDen) {
      b.session = { ...b.session, timeSigNum: 4, timeSigDen: 4 };
    }
    // A late completion must never announce readiness for a different project.
    ++openingSession;
    ++projectGeneration;
    recoverySession = null;
    recoveryChanged = null;
    get().clearToast();
    // Older builds restarted the stock ID counter each launch. Repair collisions
    // before any editor or native slot can accidentally share an instance.
    const ids = new Set<string>();
    const tracks = b.tracks.map(track => {
      const inserts = track.inserts.map(insert => {
        const id = insert.id && !ids.has(insert.id) ? insert.id : crypto.randomUUID();
        ids.add(id);
        return id === insert.id ? insert : { ...insert, id };
      });
      return inserts.some((p, i) => p !== track.inserts[i]) ? { ...track, inserts } : track;
    });
    const firstMidi = b.tracks.find((t) => t.kind === 'midi');
    engineBridge.beginPluginSession();
    engineBridge.beginMidiSession();
    midiKeys.release([], 0);
    set((s) => ({
      sessionAudio: null,
      launchOpenError: null,
      restartRevision: null,
      lastEditRecoveryAt: null,
      editRecoveryError: null,
      projectSaveError: null,
      stemImports: [],
      stemSaveQueued: false,
      monitoredInserts: new Set<string>(),
      openPluginWindows: [],
      aiMixByTrack: {},
      aiMixBusy: false,
      aiMixError: null,
      cleanLogicPlayback: b.tracks.some(track => track.logicProjectData != null),
      logicPlaybackBusy: false,
      projectTitle: b.session.title,
      bpm: b.session.bpm,
      timeSigNum: b.session.timeSigNum,
      timeSigDen: b.session.timeSigDen,
      keyRoot: b.session.keyRoot,
      keyScale: b.session.keyScale,
      loopEnabled: b.session.loopEnabled,
      loopStartBeat: b.session.loopStartBeat,
      loopEndBeat: b.session.loopEndBeat,
      beatInfoRegionId: null,
      notebook: isSessionNotebook(b.session.notebook) ? b.session.notebook : {sections: [], mixes: []},
      tracks,
      regions: b.regions,
      regionClipboard: null,
      totalBars: b.regions.reduce((bars, r) => Math.max(bars, Math.ceil((r.startBeat + r.durationBeats) / b.session.timeSigNum) + 1), 16),
      sourceBeats: b.sourceBeats ?? [],
      referenceTrack: withReferenceGain(b.referenceTrack ?? DEFAULT_REFERENCE_TRACK),
      referenceImportError: null,
      selectedTrackId: b.tracks[0]?.id ?? 'master',
      selectedTrackIds: [b.tracks[0]?.id ?? 'master'],
      selectedRegionId: b.regions[0]?.id ?? null,
      selectedRegionIds: b.regions[0] ? [b.regions[0].id] : [],
      ...syncHistoryFlags(clearHistory(s.commandHistory)),
      midiRouting: {
        ...s.midiRouting, activeTrackId: firstMidi?.id ?? '', activeNotes: [], sustainDown: false, lastEvent: null,
      },
    }));
    get().updateMidiRouting({});
    engineBridge.sendTransport('bpm', b.session.bpm);

    return { ok: true, playheadBeat: b.session.playheadBeat };
  },

  showToast: (msg, action) => {
    if (toastTimer) clearTimeout(toastTimer);
    set({ toastMessage: msg, toastAction: action ?? null });
    toastTimer = setTimeout(() => {
      set({ toastMessage: null, toastAction: null });
    }, action ? 15000 : 3400);
  },

  clearToast: () => {
    if (toastTimer) clearTimeout(toastTimer);
    set({ toastMessage: null, toastAction: null });
  },

  setUpdateModalOpen: (open) => set({ updateModalOpen: open }),

  refreshUpdatePrefs: async () => {
    try {
      const prefs = await engineBridge.getUpdateSettings();
      set({ updatePrefs: prefs });
    } catch {
      // Ignore if running in browser preview
    }
  },

  checkForAppUpdates: async (manual = false) => {
    if (!isTauriRuntime()) {
      if (manual) get().showToast('GitHub Auto-Updater requires the installed Windows desktop app.');
      return;
    }
    set({ checkingUpdates: true, updateError: null });
    try {
      const [info, prefs] = await Promise.all([
        engineBridge.checkForUpdates(manual),
        engineBridge.getUpdateSettings(),
      ]);
      set({
        updateInfo: info,
        updatePrefs: prefs,
        checkingUpdates: false,
      });

      if (!manual) {
        const isIgnored = prefs.ignored_update_versions.includes(info.latest_version);
        if (prefs.auto_check_updates && !prefs.never_ask_updates && !isIgnored && info.update_available &&
            !get().isRecording && !recordingBusy()) {
          set({ updateModalOpen: true });
        }
        return;
      }

      if (info.update_available) {
        set({ updateModalOpen: true });
      } else {
        get().showToast(`MONOLITH ${info.current_version} is up to date`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ checkingUpdates: false, updateError: msg });
      if (manual) {
        get().showToast(`Update check failed: ${msg}`);
      }
    }
  },

  installAvailableUpdate: async () => {
    const initial = get();
    if (initial.updatingNow) return;
    const info = initial.updateInfo;
    if (!info?.update_available || !info.installer_url) {
      get().showToast('No compatible installer found on this release.');
      return;
    }
    set({
      updatingNow: true,
      updateProgressPct: 2,
      updateStatusText: 'Starting download from GitHub Releases...',
      updateError: null,
    });
    try {
      const generation = projectGeneration;
      const changed = trackDocumentEdits();
      const assertSafeToRestart = () => {
        const state = get();
        if (state.logicPlaybackBusy) throw new Error('Let the playback switch finish before updating.');
        if (state.savingProject) throw new Error('Let the project finish saving before updating.');
        if (state.stemImports.length) throw new Error('Let the audio import finish before updating.');
        if (state.isRecording || recordingBusy()) {
          throw new Error('Stop recording and let the take finish saving before updating.');
        }
        if ('recordingFailure' in state && state.recordingFailure) {
          throw new Error('Resolve the unfinished recording before updating.');
        }
        if (state.currentBundleDir !== initial.currentBundleDir || projectGeneration !== generation || changed()) {
          throw new Error('The session changed while preparing the update. Save it and try again.');
        }
      };
      assertSafeToRestart();
      const probe = get().refreshPluginEdits();
      if (probe) {
        const warning = await probe;
        if (warning) throw new Error(warning);
        assertSafeToRestart();
      }
      if (get().hasUnsavedChanges) {
        if (initial.currentBundleDir) {
          const saved = await get().saveCurrentProject(true);
          assertSafeToRestart();
          const recheck = saved && get().refreshPluginEdits();
          if (recheck) {
            const warning = await recheck;
            if (warning) throw new Error(warning);
          }
          if (!saved || get().hasUnsavedChanges) {
            throw new Error('Save the latest project changes before updating.');
          }
        } else {
          // Never replace a previous recovery with the untouched launch session.
          const scratch = await engineBridge.snapshotProjectPlugins(initial.exportMonoBundleJson());
          assertSafeToRestart();
          const receipt = await engineBridge.saveRecoverySession(JSON.stringify(scratch, null, 2));
          if (!receipt) throw new Error('Cannot verify the restart backup. Save your project before updating.');
          if (generation === projectGeneration) set({ restartRevision: receipt });
        }
      }
      assertSafeToRestart();
      if (isAndroidTauriRuntime()) {
        await engineBridge.installAndroidUpdate(info);
        set({ updatingNow: false, updateModalOpen: false, updateProgressPct: 0, updateStatusText: '' });
        return;
      }
      await engineBridge.downloadAndInstallUpdate(
        info.installer_url,
        info.installer_name ?? `Monolith-Setup-${info.latest_version}.exe`,
        info.installer_size_bytes ?? 0,
        (pct, status) => {
          set({ updateProgressPct: pct, updateStatusText: status });
        },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({
        updatingNow: false,
        updateProgressPct: 0,
        updateStatusText: '',
        updateError: msg,
      });
      get().showToast(`Update installation failed: ${msg}`);
    }
  },

  deferUpdateLater: () => {
    set({ updateModalOpen: false });
  },

  ignoreUpdateForNow: async () => {
    const latest = get().updateInfo?.latest_version;
    set({ updateModalOpen: false });
    if (latest && isTauriRuntime()) {
      try {
        const prefs = await engineBridge.dismissUpdateVersion(latest);
        set({ updatePrefs: prefs });
      } catch {
        // Ignore persistence error cleanly
      }
    }
    if (latest) {
      get().showToast(`Ignored v${latest} — you can check anytime in Settings`);
    }
  },

  neverAskForUpdatesAgain: async () => {
    set({ updateModalOpen: false });
    if (isTauriRuntime()) {
      try {
        const prefs = await engineBridge.setUpdateSettings({
          auto_check_updates: false,
          never_ask_updates: true,
        });
        set({ updatePrefs: prefs });
      } catch {
        // Ignore persistence error cleanly
      }
    }
    get().showToast('Automatic update checks disabled (re-enable anytime in Settings)');
  },

  setAutoCheckUpdates: async (enabled) => {
    const prefs = await engineBridge.setUpdateSettings({
      auto_check_updates: enabled,
      never_ask_updates: !enabled,
      ignored_update_versions: enabled ? [] : undefined,
    });
    set({ updatePrefs: prefs });
    get().showToast(enabled ? 'Automatic update checks enabled' : 'Automatic update checks disabled');
  },
  };
});
