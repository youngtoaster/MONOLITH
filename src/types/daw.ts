export type SynthPatch = 'analog-pad' | 'sub-808' | 'glass-keys' | 'poly-pluck' | 'studio-kit';

export type TrackKind = 'audio' | 'midi' | 'aux' | 'vca' | 'master';

export type ProcessingMode = 'Stereo' | 'DualMono' | 'MidSide';

export type AutomationMode = 'Off' | 'Read' | 'Touch' | 'Latch';

export type AutomationParam = 'volume' | 'pan' | 'mute' | 'send1';

export type SnapResolution = 'Bar' | '1/2' | '1/4' | '1/8' | '1/16' | 'Off';

export type EditorTab = 'desk' | 'waveform' | 'keymatrix' | 'drums' | 'loops' | 'master' | 'lyrics' | 'ai-mix';

export type StockPluginKind =
  | keyof typeof import('../data/studioEffects').studioEffects
  | 'chorus'
  | 'prism-eq'
  | 'pitch-shift'
  | 'gain'
  | 'sculpt-eq'
  | 'linear-eq'
  | 'glue-comp'
  | 'multiband-comp'
  | 'warmth'
  | 'de-esser'
  | 'horizon-reverb'
  | 'echocraft-delay'
  | 'stereofield'
  | 'clamp-limiter'
  | 'vocal-tune';

export type ExternalPluginFormat = 'VST3' | 'CLAP';

export interface EqBand {
  id: number;
  enabled: boolean;
  type: 'hp' | 'ls' | 'bell' | 'hs' | 'lp';
  freq: number; // Hz 20..20000
  gain: number; // dB -18..+18
  q: number; // 0.3..12
  slope?: 6 | 12 | 18 | 24 | 48;
  routing: 'Stereo' | 'Mid' | 'Side';
  dynamicEnabled: boolean;
  dynamicRange: number; // dB -12..+12
}

export interface ExternalPluginParamInfo {
  id: number;
  title: string;
  units: string;
  valueNormalized: number;
  defaultNormalized: number;
  display: string;
  stepCount: number;
  readOnly: boolean;
}

export interface LogicInsertSource {
  Role?: string;
  Name: string;
  Manufacturer: string;
  Slot: number;
  Setting: string;
  Subtype: string;
  Raw: string;
  WavesState?: string;
  WavesName?: string;
  GainDb?: number;
}
export interface PluginInstance {
  logicSource?: LogicInsertSource;
  logicRecall?: 'unmatched' | 'skipped' | 'review' | 'restored';
  id: string;
  kind: StockPluginKind | 'external';
  name: string;
  vendor: string;
  externalUid?: string;
  externalFormat?: ExternalPluginFormat;
  externalPath?: string;
  sandboxed?: boolean;
  stateChunkB64?: string;
  externalParams?: Record<number, number>;
  bypass: boolean;
  mode: ProcessingMode;
  sidechainSourceId: string | null; // track id or null ("Internal")
  params: Record<string, number | string | boolean>;
  eqBands?: EqBand[];
}

export interface TrackSend {
  id: string;
  targetBusId: string;
  levelDb: number; // -60..+6
  preFader: boolean;
  enabled: boolean;
}

export interface AutomationPoint {
  id: string;
  beat: number;
  value: number; // normalized 0..1
}

export interface AutomationLane {
  param: AutomationParam;
  visible: boolean;
  points: AutomationPoint[];
}

export interface MidiNote {
  id: string;
  pitch: number; // MIDI 0..127 (60 = C4)
  startBeat: number; // relative to region start
  durationBeats: number;
  velocity: number; // 1..127
  trimmedHeadBeats?: number; // source duration before a trimmed left edge
  trimmedTailBeats?: number; // source duration after a trimmed right edge
}

export interface VocalTake {
  id: string;
  name: string;
  recordedAt: string;
  color: string;
  wavPath?: string;
  peakCachePath?: string;
  sourceLeadBeats?: number; // head of a prior take before a new pass was recorded
  peaks: number[]; // normalized 0..1 amplitude envelope for crisp rendering
  transients: number[]; // relative beats
}

export interface CompSegment {
  id: string;
  startBeat: number; // relative to region start
  endBeat: number;
  takeId: string;
}

export interface TakeFolder {
  expanded: boolean;
  activeCompName: string;
  takes: VocalTake[];
  segments: CompSegment[];
}

// Kept only while a region is trimmed. The engine receives the visible
// window, never this full source or an accumulating chain of prior edits.
export interface AudioTrimSource {
  windowStartBeat: number;
  durationBeats: number;
  offsetBeats: number;
  peaks?: number[];
  transients?: number[];
  activeGates?: Array<[number, number]>;
  takeFolder?: TakeFolder;
}

export interface TimelineRegion {
  id: string;
  trackId: string;
  name: string;
  kind: 'audio' | 'midi';
  startBeat: number;
  durationBeats: number;
  offsetBeats: number; // non-destructive slip trim offset
  clipGainDb: number; // -24..+12
  fadeInBeats: number;
  fadeOutBeats: number;
  fadeInRate?: number;
  fadeOutRate?: number;
  fadeInPitch?: number;
  fadeOutPitch?: number;
  fadeInMode?: 'level'|'speed'|'sCurve';
  fadeOutMode?: 'level'|'speed'|'sCurve';
  fadeInCurve: number; // -1..1
  fadeOutCurve: number; // -1..1
  crossfadeOutBeats: number;
  color: string;
  muted: boolean;
  reversed?: boolean;
  wavPath?: string;
  peakCachePath?: string;
  bwfOriginSample?: number;
  detectedBpm?: number;
  detectedKeyRoot?: string;
  detectedKeyScale?: 'Major' | 'Minor';
  keyConfidence?: number;
  sourceBeatId?: string;
  sourceDurationSeconds?: number; // full WAV, before the imported placement offset and trim
  peaks?: number[]; // normalized envelope values
  transients?: number[]; // relative beats inside region
  takeFolder?: TakeFolder;
  midiNotes?: MidiNote[];
  trimmedAudio?: AudioTrimSource;
  trimmedMidiNotes?: Array<{ index: number; note: MidiNote }>; // fully hidden by a trim
  stripSilenceThresholdDb?: number;
  activeGates?: Array<[number, number]>;
}

export interface Track {
  logicProjectData?: string; // Original ProjectData, including opaque AU and mixer settings.

  id: string;
  index: number;
  name: string;
  kind: TrackKind;
  color: string;
  inputSource: string;
  outputBusId: string; // track id of aux or 'master'
  trimDb: number; // -24..+24
  faderDb: number; // -72..+6
  pan: number; // -1..+1
  mute: boolean;
  solo: boolean;
  soloSafe: boolean;
  recordArm: boolean;
  inputMonitor: boolean;
  phaseInvert: boolean;
  groupId: string | null; // e.g., 'A' | 'B' | null
  vcaTargetGroup?: string; // for VCA master tracks
  synthPatch?: SynthPatch;
  automationMode: AutomationMode;
  automationLanes: AutomationLane[];
  showAutomation: boolean;
  inserts: PluginInstance[];
  sends: TrackSend[];
  heightPx: number;
}

export interface SourceBeatMetadata {
  id: string;
  youtubeUrl: string;
  videoTitle: string;
  channelName: string;
  detectedBpm: number;
  halfTimeBpm: number;
  doubleTimeBpm: number;
  confidence: number;
  detectedKeyRoot?: string;
  detectedKeyScale?: 'Major' | 'Minor';
  keyConfidence?: number;
  altKeyRoot?: string;
  altKeyScale?: string;
  durationSeconds: number;
  wavRelativePath: string;
  sampleRate: number;
  bitDepth: number;
  importedAt: string;
  tagsEmbedded: boolean;
  peaks?: number[];
  transients?: number[];
  wavTags: {
    title: string;
    artist: string;
    comment: string;
    tbpm: string;
  };
}

export interface ReferenceTrackState {
  loaded: boolean;
  name: string;
  filePath: string;
  integratedLufs: number;
  mixIntegratedLufs: number;
  truePeakDbtp?: number;
  autoLoudnessMatch: boolean;
  activeB: boolean; // false = Active Mix (A), true = Reference (B)
  gainOffsetDb: number;
}

export interface AudioDeviceSettings {
  driver: 'WASAPI' | 'WASAPI Shared' | 'ASIO';
  outputDevice: string;
  inputDevice: string;
  availableOutputs?: string[];
  availableInputs?: string[];
  streamActive?: boolean;
  sampleRate: 44100 | 48000 | 96000;
  bitDepth: 16 | 24 | 32;
  bufferSize: 64 | 128 | 256 | 512 | 1024 | 2048;
  directMonitoring: boolean;
  punchInEnabled: boolean;
  midiInputs: Array<{ id: string; name: string; enabled: boolean }>;
}

export interface MidiMonitorEvent {
  timestampMs: number;
  portIndex?: number;
  portName: string;
  targetTrackId: string;
  kind: 'note_on' | 'note_off' | 'control_change' | 'pitch_bend';
  channel: number;
  note?: number;
  velocity?: number;
  controller?: number;
  value?: number;
}

export interface MidiRoutingState {
  activeTrackId: string;
  channelFilter: number; // 0 = Omni, 1..16 = specific MIDI channel
  transposeSemitones: number; // -24..+24
  velocityBias: number; // -40..+40
  midiThru: boolean;
  sustainDown: boolean;
  activeNotes: number[];
  lastEvent: MidiMonitorEvent | null;
}

export interface DiscoveredExternalPlugin {
  id: string;
  uid?: string;
  name: string;
  vendor: string;
  format: ExternalPluginFormat;
  category: 'EQ' | 'Dynamics' | 'Saturation' | 'Reverb/Delay' | 'Synth' | 'Mastering';
  subCategories?: string;
  path: string;
  sandboxed: boolean;
  hasNativeGui: boolean;
  version: string;
}

export type ExportScope = 'master' | 'track-stems' | 'bus-stems';
export type ExportFormat = 'wav-16' | 'wav-24' | 'wav-32f' | 'mp3-320' | 'flac';
export type DitherMode = 'none' | 'tpdf' | 'noise-shaped';

export interface TempoEvent {
  beat: number;
  bpm: number;
  timeSigNum: number;
  timeSigDen: number;
}

export interface SongSection { id: string; name: string; start: number; end: number }
export interface MixVersion {
  id: string;
  name: string;
  channels: Array<Pick<Track, 'id' | 'faderDb' | 'pan' | 'mute' | 'solo'>>;
}
export interface SessionNotebook { lyrics?: string; sections: SongSection[]; mixes: MixVersion[] }

export interface MonoProjectBundle {
  format: 'monolith.project.bundle';
  schemaVersion: 1;
  bundleName: string;
  savedAt: string;
  session: {
    title: string;
    notebook?: SessionNotebook;
    playheadBeat?: number;
    sampleRate: number;
    bitDepth: number;
    bpm: number;
    timeSigNum: number;
    timeSigDen: number;
    keyRoot: string;
    keyScale: 'Major' | 'Minor' | 'Dorian' | 'Phrygian' | 'Harmonic Minor';
    tempoMap: TempoEvent[];
    loopEnabled: boolean;
    loopStartBeat: number;
    loopEndBeat: number;
  };
  tracks: Track[];
  regions: TimelineRegion[];
  sourceBeats: SourceBeatMetadata[];
  referenceTrack: ReferenceTrackState;
  directories: {
    audio: string[];
    peaks: string[];
  };
}

export interface TrackMeterValues {
  peakL: number;
  peakR: number;
  rmsL: number;
  rmsR: number;
  grDb: number;
}

export interface DecodedTelemetryFrame {
  playheadBeats: number;
  playheadSeconds: number;
  isPlaying: boolean;
  isRecording: boolean;
  loopEnabled: boolean;
  monoCheck: boolean;
  refActiveB: boolean;
  lowLatency: boolean;
  isCountingIn: boolean;
  countInBeatsLeft: number;
  countInTotalBeats: number;
  inputPeak: number;
  recordedSeconds: number;
  dspCpuPercent: number;
  masterPeakL: number;
  masterPeakR: number;
  masterRmsL: number;
  masterRmsR: number;
  masterGrDb: number;
  phaseCorrelation: number;
  lufsMomentary: number;
  lufsShortTerm: number;
  lufsIntegrated: number;
  lraLu: number;
  truePeakDbtp: number;
  trackCount: number;
  tracks: TrackMeterValues[];
  fftBins: Float32Array;
  goniometer: Float32Array; // 64 floats = 32 (l, r) pairs
}

export interface AiMixTrackSnapshot {
  faderDb: number;
  pan: number;
  trimDb: number;
  inserts: PluginInstance[];
  sends: TrackSend[];
  regionGains: Record<string, number>;
}

export interface AiMixRevision {
  id: string;
  prompt: string;
  summary: string;
  changes: string[];
  providerLabel: string;
  timestamp: number;
  state: AiMixTrackSnapshot;
}

export interface AiMixTrackState {
  trackId: string;
  backupTrackId?: string;
  activeView: 'original' | 'ai';
  activeRevisionIndex: number;
  original: AiMixTrackSnapshot;
  revisions: AiMixRevision[];
}

export interface BpmAnalysisModalState {
  open: boolean;
  regionId: string | null;
  regionName: string;
  detectedBpm: number;
  halfTimeBpm: number;
  doubleTimeBpm: number;
  selectedMultiplier: 0.5 | 1 | 2;
  confidence: number;
  onsetCount: number;
  detectedKeyRoot: string;
  detectedKeyScale: 'Major' | 'Minor';
  keyConfidence: number;
  altKeyRoot: string;
  altKeyScale: string;
}

export interface ActivePluginWindow {
  trackId: string;
  pluginId: string;
}

export interface WorkspaceBundleSummary {
  name: string;
  title: string;
  bundle_dir: string;
  is_template: boolean;
  bpm: number;
  sample_rate: number;
  key_root: string;
  key_scale: string;
  track_count: number;
  region_count: number;
  saved_at: string;
  manifest_revision?: string;
}

export interface TrashedBundle extends WorkspaceBundleSummary {
  trashed_at: string;
}

export interface WorkspaceStatus {
  needs_setup: boolean;
  projects_root: string | null;
  last_opened_bundle: string | null;
  suggested_default: string;
  bounces_dir: string | null;
  library_dir: string | null;
  projects: WorkspaceBundleSummary[];
  templates: WorkspaceBundleSummary[];
  custom_plugin_paths: string[];
}

export interface AudioDeviceInventory {
  output_devices: string[];
  input_devices: string[];
  active_output: string;
  selected_output: string;
  active_input: string;
  sample_rate: number;
  buffer_size: number;
  stream_active: boolean;
}

export interface ImporterToolStatus {
  yt_dlp_found: boolean;
  yt_dlp_path: string | null;
  ffmpeg_found: boolean;
  ffmpeg_path: string | null;
  bin_dir: string;
}

export interface LibraryLoop {
  name: string;
  path: string;
}

export interface ImportedAudioAsset {
  title: string;
  wav_relative_path: string;
  peak_relative_path: string;
  sample_rate: number;
  bit_depth: number;
  duration_seconds: number;
  detected_bpm: number;
  half_time_bpm: number;
  double_time_bpm: number;
  confidence: number;
  detected_key_root: string;
  detected_key_scale: string;
  key_confidence: number;
  alt_key_root: string;
  alt_key_scale: string;
  integrated_lufs: number;
  peaks: number[];
  transients: number[];
}

export interface RecordedTakeResult {
  wav_relative_path: string;
  peak_relative_path: string;
  duration_seconds: number;
  capture_start_beat: number | null;
  peaks: number[];
  transients: number[];
}

export interface ReferenceAudioResult {
  name: string;
  wav_relative_path: string;
  integrated_lufs: number;
  true_peak_dbtp?: number;
}

export type ExportProgress = { jobId: string } & (
  | { stage: 'preparing' }
  | { stage: 'rendering'; percent: number }
  | { stage: 'encoding'; file: number; total: number }
  | { stage: 'publishing' }
);

export interface ExportResult {
  output_dir?: string;
  files: string[];
  integrated_lufs: number;
  true_peak_dbtp: number;
  dither_applied: string;
}

export interface RegionWaveformDetail {
  minPeaks: number[];
  maxPeaks: number[];
  rmsPeaks: number[];
  sampleRate: number;
  durationSeconds: number;
}

export interface AppUpdateInfo {
  current_version: string;
  latest_version: string;
  update_available: boolean;
  release_name: string;
  release_notes: string;
  release_url: string;
  published_at: string;
  installer_url: string | null;
  installer_name: string | null;
  installer_size_bytes: number;
  installer_sha256?: string;
}

export interface YouTubeVideoInfo {
  url: string;
  video_id: string;
  title: string;
  channel: string;
  duration_seconds: number;
  upload_date: string;
  format_note: string;
}

export interface YouTubeTaskProgress {
  stage: string;
  percent: number;
  message: string;
  detail: string;
  video_info: YouTubeVideoInfo | null;
}

export type SaveDialogMode = 'first-save' | 'save-as' | 'save-copy';

export interface AppUpdatePreferences {
  auto_check_updates: boolean;
  never_ask_updates: boolean;
  ignored_update_versions: string[];
}
