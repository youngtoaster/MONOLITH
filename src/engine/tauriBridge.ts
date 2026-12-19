import pkg from '../../package.json';
import { checkAndroidRelease } from './androidUpdates';
import { referenceGainDb } from './referenceLevels';
import type { EditRecoverySummary } from './editRecovery';
import { placeWaveform } from './importedAudioWindow';
import { invoke, Channel } from '@tauri-apps/api/core';
import { readCompWaveform } from './vocalComp';
import {
  AppUpdateInfo,
  AppUpdatePreferences,
  AudioDeviceInventory,
  AudioDeviceSettings,
  DecodedTelemetryFrame,
  DiscoveredExternalPlugin,
  DitherMode,
  ExportFormat,
  ExportProgress,
  ExportResult,
  ExportScope,
  ExternalPluginParamInfo,
  ImportedAudioAsset,
  ImporterToolStatus,
  MidiMonitorEvent,
  MonoProjectBundle,
  PluginInstance,
  ProcessingMode,
  RecordedTakeResult,
  ReferenceAudioResult,
  ReferenceTrackState,
  RegionWaveformDetail,
  SourceBeatMetadata,
  TimelineRegion,
  Track,
  WorkspaceBundleSummary,
  TrashedBundle,
  WorkspaceStatus,
  YouTubeTaskProgress,
  YouTubeVideoInfo,
} from '../types/daw';
import { createEmptyTelemetryFrame, decodeTelemetryFrameInto } from '../utils/telemetryProtocol';

interface DiskProject {
  bundle_dir: string;
  project_json: string;
  manifest_revision: string;
}

export interface RestartBackup {
  project_json: string;
  revision: string;
}

interface PublishedProjectImport extends DiskProject {
  media_revision: string;
}

interface LogicImportProgress {
  completed: number;
  total: number;
  source: string;
}

interface StagedProjectImport {
  token: string;
  project_json: string;
  assets: Record<string, ImportedAudioAsset>;
}

interface SavedProject {
  project_file: string;
  manifest_revision: string;
}

export type TelemetryListener = (frame: DecodedTelemetryFrame) => void;
export type MidiMonitorListener = (event: MidiMonitorEvent) => void;

// Match serde's MidiMonitorPacket: the tagged MIDI message is nested and
// the native clock is in microseconds, not the UI's milliseconds.
export interface RawMidiMonitorPacket {
  timestamp_us: number;
  port_index: number;
  port_name: string;
  target_track_key: number;
  message: Omit<MidiMonitorEvent, 'timestampMs' | 'portIndex' | 'portName' | 'targetTrackId'> |
    { kind: 'poly_aftertouch' | 'program_change' | 'channel_pressure' | 'clock' |
      'start' | 'continue' | 'stop' | 'active_sensing' };
}

export interface MidiPortInfoRaw {
  index: number;
  name: string;
  connected: boolean;
}

export interface SessionEngineSnapshot {
  cleanLogicPlayback?: boolean;
  monitoredInserts?: ReadonlySet<string>;
  bundleDir: string | null;
  bpm: number;
  timeSigNum: number;
  isPlaying: boolean;
  isRecording: boolean;
  playheadBeats: number;
  loopEnabled: boolean;
  loopStartBeat: number;
  loopEndBeat: number;
  metronomeEnabled: boolean;
  lowLatencyMode: boolean;
  monoCheck: boolean;
  tracks: Track[];
  regions: TimelineRegion[];
  referenceTrack: ReferenceTrackState;
}

export interface MixSessionSyncPayload {
  logic_monitor: boolean;
  bundle_dir: string | null;
  bpm: number;
  time_sig_num: number;
  loop_enabled: boolean;
  loop_start_beat: number;
  loop_end_beat: number;
  metronome_enabled: boolean;
  midi_track_keys?: number[];
  tracks: Array<{
    id: string;
    index: number;
    kind: string;
    trim_db: number;
    fader_db: number;
    pan: number;
    mute: boolean;
    solo: boolean;
    solo_safe: boolean;
    record_arm: boolean;
    input_monitor: boolean;
    phase_invert: boolean;
    output_bus_index: number | null;
    group_id: string | null;
    vca_target_group: string | null;
    synth_patch: string;
    automation_enabled: boolean;
    automation_points: Array<{ beat: number; value: number }>;
    sends: Array<{
      target_bus_index: number;
      level_db: number;
      pre_fader: boolean;
      enabled: boolean;
    }>;
    inserts: Array<{
      id: string;
      kind: string;
      bypass: boolean;
      mode: ProcessingMode;
      sidechain_track_index: number | null;
      params: Record<string, number | boolean | string>;
      external: {
        uid: string; path: string; format: string; name: string;
        state_chunk_b64: string; param_overrides: Record<number, number>;
      } | null;
      eq_bands: Array<{
        id: number;
        enabled: boolean;
        type: string;
        freq: number;
        gain: number;
        q: number;
        routing: string;
      }>;
    }>;
  }>;
  regions: Array<{
    id: string;
    track_index: number;
    kind: string;
    start_beat: number;
    duration_beats: number;
    offset_beats: number;
    clip_gain_db: number;
    fade_shape: { in_mode: string; out_mode: string; in_curve: number; out_curve: number; in_rate: number; out_rate: number; in_pitch: number; out_pitch: number };
    fade_in_beats: number;
    fade_out_beats: number;
    muted: boolean;
    wav_path: string | null;
    active_gates: Array<[number, number]>;
    take_segments: Array<{
      source_lead_beats?: number;
      start_beat: number;
      end_beat: number;
      wav_path: string | null;
    }>;
    midi_notes: Array<{
      pitch: number;
      start_beat: number;
      duration_beats: number;
      velocity: number;
    }>;
  }>;
  reference: {
    wav_path: string;
    active_b: boolean;
    gain_offset_db: number;
    auto_match: boolean;
  } | null;
}

export function isTauriRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as unknown as Record<string, unknown>;
  return Boolean(w.__TAURI_INTERNALS__ || w.__TAURI__);
}

export function isAndroidTauriRuntime(): boolean {
  return isTauriRuntime() && /\bAndroid\b/i.test(window.navigator?.userAgent ?? '');
}

function makeSnapshotFrame(
  playheadBeats = 0,
  bpm = 120,
  isPlaying = false,
  isRecording = false
): DecodedTelemetryFrame {
  const frame = createEmptyTelemetryFrame();
  frame.playheadBeats = Math.max(0, playheadBeats);
  frame.playheadSeconds = (frame.playheadBeats * 60) / Math.max(40, bpm);
  frame.isPlaying = isPlaying;
  frame.isRecording = isRecording;
  return frame;
}

export function buildSyncPayload(
  state: SessionEngineSnapshot,
  externalSlot: (id: string) => string = id => id,
): MixSessionSyncPayload {
  const logic = state.tracks.some(t => t.logicProjectData != null);
  const clean = logic && state.cleanLogicPlayback;
  const trackIndexById = new Map<string, number>();
  const trackKindById = new Map<string, string>();
  state.tracks.forEach((t, idx) => {
    trackIndexById.set(t.id, idx);
    trackKindById.set(t.id, t.kind);
  });

  // In clean playback restore only signal paths feeding monitored aux inserts.
  // Walk backwards through bus chains, including nested returns, once per bus.
  const liveBuses = new Set<string>();
  if (clean && state.monitoredInserts?.size) {
    const upstream = new Map<string, string[]>();
    for (const t of state.tracks) {
      if (t.kind !== 'aux') continue;
      if (t.inserts.some(p => !p.bypass && state.monitoredInserts?.has(p.id))) liveBuses.add(t.id);
      if (t.outputBusId) {
        const inputs = upstream.get(t.outputBusId) ?? [];
        inputs.push(t.id);
        upstream.set(t.outputBusId, inputs);
      }
    }
    for (const bus of liveBuses) {
      for (const input of upstream.get(bus) ?? []) liveBuses.add(input);
    }
  }

  const tracks = state.tracks.map((t, idx) => {
    const destKind = t.outputBusId ? trackKindById.get(t.outputBusId) : undefined;
    const outIdx =
      t.outputBusId &&
      t.outputBusId !== 'hw_out' &&
      t.outputBusId !== 'master' &&
      destKind !== 'master'
        ? (trackIndexById.get(t.outputBusId) ?? null)
        : null;
    const volLane = t.automationLanes.find((l) => l.param === 'volume' && l.visible);
    const autoPoints = (volLane?.points ?? [])
      .slice()
      .sort((a, b) => a.beat - b.beat)
      .map((p) => ({ beat: p.beat, value: p.value }));

    return {
      id: t.id,
      index: idx,
      kind: t.kind,
      trim_db: t.trimDb,
      fader_db: t.faderDb,
      pan: t.pan,
      mute: t.mute,
      solo: clean && t.kind === 'aux' ? false : t.solo,
      solo_safe: t.soloSafe,
      record_arm: t.recordArm,
      input_monitor: t.inputMonitor,
      phase_invert: t.phaseInvert,
      output_bus_index: clean && !liveBuses.has(t.outputBusId ?? '') ? null : outIdx,
      group_id: t.groupId ?? null,
      vca_target_group: t.vcaTargetGroup ?? null,
      synth_patch: t.synthPatch ?? (t.kind === 'midi' ? 'analog-pad' : 'analog-pad'),
      automation_enabled: !clean && t.automationMode !== 'Off',
      automation_points: autoPoints,
      sends: t.sends
        .filter(s => trackIndexById.has(s.targetBusId) && (!clean || liveBuses.has(s.targetBusId)))
        .map((s) => ({
          target_bus_index: trackIndexById.get(s.targetBusId)!,
          level_db: s.levelDb,
          pre_fader: s.preFader,
          enabled: s.enabled,
        })),
      inserts: t.inserts.filter(ins => (!clean || state.monitoredInserts?.has(ins.id)) &&
        !(ins.logicSource && (ins.logicRecall === 'unmatched' || ins.logicRecall === 'skipped'))).map((ins) => ({
        id: ins.kind === 'external' ? externalSlot(ins.id) : ins.id,
        kind: ins.kind,
        bypass: ins.bypass,
        mode: ins.mode,
        sidechain_track_index: ins.sidechainSourceId
          ? (trackIndexById.get(ins.sidechainSourceId) ?? null)
          : null,
        params: ins.params ?? {},
        external:
          ins.kind === 'external' && ins.externalPath
            ? {
                uid: ins.externalUid ?? '',
                path: ins.externalPath,
                format: ins.externalFormat === 'CLAP' ? 'Clap' : 'Vst3',
                name: ins.name,
                state_chunk_b64: ins.stateChunkB64 ?? '',
                param_overrides: ins.externalParams ?? {},
              }
            : null,
        eq_bands: (ins.eqBands ?? []).map((b) => ({
          id: b.id,
          enabled: b.enabled,
          type: b.type,
          freq: b.freq,
          gain: b.gain,
          q: b.q,
          routing: b.routing,
        })),
      })),
    };
  });

  const regions = state.regions
    .filter((r) => trackIndexById.has(r.trackId))
    .map((r) => {
      const takeMap = new Map(r.takeFolder?.takes.map(take => [take.id, take]));
      const takeSegments = r.takeFolder?.segments.map(seg => {
        const take = takeMap.get(seg.takeId);
        return {
          start_beat: seg.startBeat,
          end_beat: seg.endBeat,
          wav_path: take?.wavPath ?? r.wavPath ?? null,
          ...(take?.sourceLeadBeats ? { source_lead_beats: take.sourceLeadBeats } : {}),
        };
      }) ?? [];

      return {
        id: r.id,
        track_index: trackIndexById.get(r.trackId)!,
        kind: r.kind,
        start_beat: r.startBeat,
        duration_beats: r.durationBeats,
        offset_beats: r.offsetBeats,
        clip_gain_db: clean ? Math.min(0, r.clipGainDb) : r.clipGainDb,
        fade_shape: {in_mode:r.fadeInMode ?? 'level',out_mode:r.fadeOutMode ?? 'level',in_curve: r.fadeInCurve ?? 0, out_curve: r.fadeOutCurve ?? 0,
          in_rate: r.fadeInRate ?? 1, out_rate: r.fadeOutRate ?? 1, in_pitch:r.fadeInPitch ?? 0, out_pitch:r.fadeOutPitch ?? 0},
        fade_in_beats: r.fadeInBeats,
        fade_out_beats: r.fadeOutBeats,
        muted: r.muted || !!(r.trimmedAudio?.activeGates?.length && !r.activeGates?.length),
        wav_path: r.wavPath ?? null,
        active_gates: r.activeGates ?? [],
        take_segments: takeSegments,
        midi_notes: (r.midiNotes ?? []).map((n) => ({
          pitch: Math.max(0, Math.min(127, Math.round(n.pitch))),
          start_beat: n.startBeat,
          duration_beats: n.durationBeats,
          velocity: Math.max(1, Math.min(127, Math.round(n.velocity))),
        })),
      };
    });

  return {
    logic_monitor: logic,
    bundle_dir: state.bundleDir,
    bpm: state.bpm,
    time_sig_num: state.timeSigNum,
    loop_enabled: state.loopEnabled,
    loop_start_beat: state.loopStartBeat,
    loop_end_beat: state.loopEndBeat,
    metronome_enabled: state.metronomeEnabled,
    tracks,
    regions,
    reference:
      state.referenceTrack.loaded && state.referenceTrack.filePath
        ? {
            wav_path: state.referenceTrack.filePath,
            active_b: state.referenceTrack.activeB,
            gain_offset_db: referenceGainDb(state.referenceTrack),
            auto_match: state.referenceTrack.autoLoudnessMatch,
          }
        : null,
  };
}

function compareEditorControls(
  before: Record<number, number> | null,
  current: Record<number, number> | null,
): 'unchanged' | 'edited' | 'unverified' {
  if (!current) return 'unverified';
  if (!before) return 'edited';
  let edited = Object.keys(current).some(key => !(Number(key) in before));
  for (const [id, value] of Object.entries(before)) {
    const now = current[Number(id)];
    if (!Number.isFinite(now)) return 'unverified';
    if (Math.abs(now - value) > 1e-6) edited = true;
  }
  return edited ? 'edited' : 'unchanged';
}

interface LogicPreset {
  source: PluginInstance;
  stateChunkB64: string;
  externalParams: Record<number, number>;
}

class NativeEngineBridge {
  private listeners = new Set<TelemetryListener>();
  private midiListeners = new Set<MidiMonitorListener>();
  private latestFrame: DecodedTelemetryFrame = makeSnapshotFrame();
  private started = false;
  private browserRafId: number | null = null;
  private lastTickMs = 0;
  private stateProvider: (() => SessionEngineSnapshot) | null = null;
  private playheadObserver: ((beats: number) => void) | null = null;
  private pendingSeekBeat: number | null = null;
  private pendingSeekUntilMs = 0;

  bindStateProvider(
    provider: NonNullable<NativeEngineBridge['stateProvider']>,
    onPlayheadBeat?: (beats: number) => void
  ): void {
    this.stateProvider = provider;
    if (onPlayheadBeat) this.playheadObserver = onPlayheadBeat;
  }

  subscribe(listener: TelemetryListener): () => void {
    this.listeners.add(listener);
    listener(this.latestFrame);
    return () => this.listeners.delete(listener);
  }

  subscribeMidi(listener: MidiMonitorListener): () => void {
    this.midiListeners.add(listener);
    return () => this.midiListeners.delete(listener);
  }

  getLatestFrame(): DecodedTelemetryFrame {
    return this.latestFrame;
  }

  setPlayheadBeats(beats: number): void {
    const clamped = Math.max(0, beats);
    const bpm = this.stateProvider?.().bpm ?? 120;
    this.pendingSeekBeat = clamped;
    this.pendingSeekUntilMs = performance.now() + 200;
    this.latestFrame = {
      ...this.latestFrame,
      playheadBeats: clamped,
      playheadSeconds: (clamped * 60) / Math.max(30, bpm),
    };
    for (const listener of this.listeners) listener(this.latestFrame);
    void this.invokeSafe('transport_command', { action: 'seek', value: clamped });
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    if (isTauriRuntime()) {
      try {
        const invokeWithTimeout = <T>(cmd: string, args: Record<string, unknown>, ms = 3500) =>
          Promise.race([
            invoke<T>(cmd, args),
            new Promise<void>((resolve) => setTimeout(resolve, ms)),
          ]);

        const telemetryChannel = new Channel<number[] | Uint8Array | ArrayBuffer>();
        telemetryChannel.onmessage = (rawFrame) => {
          const bytes = rawFrame instanceof Uint8Array ? rawFrame : new Uint8Array(rawFrame);
          decodeTelemetryFrameInto(bytes, this.latestFrame);
          if (this.pendingSeekBeat !== null) {
            const now = performance.now();
            if (
              now < this.pendingSeekUntilMs &&
              Math.abs(this.latestFrame.playheadBeats - this.pendingSeekBeat) > 0.25
            ) {
              const bpm = this.stateProvider?.().bpm ?? 120;
              this.latestFrame.playheadBeats = this.pendingSeekBeat;
              this.latestFrame.playheadSeconds = (this.pendingSeekBeat * 60) / Math.max(30, bpm);
            } else {
              this.pendingSeekBeat = null;
            }
          }
          this.playheadObserver?.(this.latestFrame.playheadBeats);
          for (const listener of this.listeners) listener(this.latestFrame);
        };
        await invokeWithTimeout('start_telemetry_stream', { onFrame: telemetryChannel });

        const midiChannel = new Channel<RawMidiMonitorPacket>();
        midiChannel.onmessage = (pkt) => {
          const msg = pkt.message;
          if (!msg || (msg.kind !== 'note_on' && msg.kind !== 'note_off' &&
              msg.kind !== 'control_change' && msg.kind !== 'pitch_bend')) return;
          const route = this.activeMidiTrack;
          // A late packet cannot target whichever instrument happens to
          // occupy the old index, or cross a route/project replacement.
          if (!route || pkt.target_track_key !== route.key) return;
          const track = this.stateProvider?.().tracks.find(t => t.id === route.id && t.kind === 'midi');
          if (!track) return;
          const mapped: MidiMonitorEvent = {
            ...msg,
            timestampMs: pkt.timestamp_us / 1000,
            portIndex: pkt.port_index,
            portName: pkt.port_name,
            targetTrackId: track.id,
          };
          for (const ml of this.midiListeners) ml(mapped);
        };
        await invokeWithTimeout('start_midi_monitor_stream', { onEvent: midiChannel });
        return;
      } catch (err) {
        console.warn('[Monolith] Failed to attach native Tauri streams:', err);
      }
    }

    // Pure browser preview mode (when running Vite outside Tauri desktop host)
    this.lastTickMs = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - this.lastTickMs) / 1000));
      this.lastTickMs = now;
      const snap = this.stateProvider?.();
      if (snap) {
        let nextBeat = this.latestFrame.playheadBeats;
        if (snap.isPlaying) {
          nextBeat += dt * (snap.bpm / 60);
          if (snap.loopEnabled && snap.loopEndBeat > snap.loopStartBeat && this.latestFrame.playheadBeats < snap.loopEndBeat && nextBeat >= snap.loopEndBeat) {
            nextBeat = snap.loopStartBeat + (nextBeat - snap.loopEndBeat) % (snap.loopEndBeat - snap.loopStartBeat);
          }
        } else {
          nextBeat = snap.playheadBeats;
        }
        const frame = makeSnapshotFrame(
          nextBeat,
          snap.bpm,
          snap.isPlaying,
          snap.isRecording
        );
        this.latestFrame = frame;
        if (snap.isPlaying) this.playheadObserver?.(nextBeat);
        for (const l of this.listeners) l(frame);
      }
      this.browserRafId = requestAnimationFrame(tick);
    };
    this.browserRafId = requestAnimationFrame(tick);
  }

  stop(): void {
    this.started = false;
    if (this.browserRafId !== null) {
      cancelAnimationFrame(this.browserRafId);
      this.browserRafId = null;
    }
  }

  // One native graph build at a time. Edits made during a slow load share
  // one follow-up job, which snapshots the latest state when it starts.
  private syncing: Promise<void> | null = null;
  private queuedSync: Promise<void> | null = null;
  private referenceCommand: Promise<void> | null = null;

  private lastSync: SessionEngineSnapshot | null = null;
  private lastSyncGraphEpoch = 0;

  // Keys are only for the active mixer and are never serialized to a .mono
  // document. Don't reuse one after reopening even the same project.
  private midiTrackKeys = new Map<string, number>();
  private nextMidiTrackKey = 1;
  private activeMidiTrack: { id: string; key: number } | null = null;

  private midiTrackKey(id: string): number {
    const existing = this.midiTrackKeys.get(id);
    if (existing !== undefined) return existing;
    const key = this.nextMidiTrackKey++;
    this.midiTrackKeys.set(id, key);
    return key;
  }

  beginMidiSession(): void {
    this.midiTrackKeys.clear();
    this.activeMidiTrack = null;
  }

  // The native registry owns live plug-ins, not saved presets. A copied
  // project or even a reopen of the same song can have identical insert IDs.
  // Scope only native host keys; never rewrite document or history IDs.
  private readonly hostRun = globalThis.crypto?.randomUUID?.() ?? String(Date.now());
  private pluginSession = 0;
  private hostSlot = (id: string) => `${this.hostRun}-${this.pluginSession}:${id}`;
  private hostRequests = new Set<Promise<unknown>>();
  private retiringHosts: Promise<unknown> | null = null;
  private logicPresets = new Map<string, LogicPreset>();
  // Remember only evidence of a live host, never a substitute preset. A later
  // missing response must not overwrite its last verified save with old data.
  private capturedHosts = new Map<string, {
    uid: string; path: string; format: string; hadState: boolean; hadControls: boolean;
  }>();
  private openingEditors = new Set<Promise<void>>();
  private editorChecks = 0;
  private editorEpoch = 0;
  get editorOpenEpoch(): number | null { return this.editorChecks ? null : this.editorEpoch; }
  private watchedEditors = new Map<string, {
    uid?: string; path?: string; values: Record<number, number> | null;
  }>();

  beginPluginSession(): void {
    ++this.pluginSession;
    this.logicPresets.clear();
    this.capturedHosts.clear();
    this.watchedEditors.clear();
    this.openingEditors.clear();
    // The next accepted graph drops the old native slots. Keep them
    // available to outstanding snapshots, editor loads and offline bounces.
    this.retiringHosts = this.hostRequests.size ? Promise.allSettled(this.hostRequests) : null;
  }

  private keepHostsUntil<T>(request: Promise<T>): Promise<T> {
    this.hostRequests.add(request);
    return request.finally(() => this.hostRequests.delete(request));
  }

  // Avoid reloading every file and plug-in on Play for an unchanged session.
  canResumeLogic(): boolean {
    const prev = this.lastSync;
    const next = this.stateProvider?.();
    return !!(prev && next && !this.syncing && !this.queuedSync &&
      next.tracks.some(t => t.logicProjectData != null) &&
      prev.tracks === next.tracks && prev.regions === next.regions &&
      prev.monitoredInserts === next.monitoredInserts &&
      prev.cleanLogicPlayback === next.cleanLogicPlayback && prev.bundleDir === next.bundleDir &&
      prev.referenceTrack === next.referenceTrack && prev.bpm === next.bpm &&
      prev.timeSigNum === next.timeSigNum && prev.loopEnabled === next.loopEnabled &&
      prev.loopStartBeat === next.loopStartBeat && prev.loopEndBeat === next.loopEndBeat &&
      prev.metronomeEnabled === next.metronomeEnabled);
  }

  canCompanionTransport(expectedPlaying: boolean): boolean {
    const accepted = this.lastSync;
    const current = this.stateProvider?.();
    const frame = this.latestFrame;
    return !!(isTauriRuntime() && this.lastSyncGraphEpoch && !this.syncing && !this.queuedSync &&
      !this.retiringHosts && accepted && current && !current.isRecording && !frame.isRecording &&
      !frame.isCountingIn && frame.isPlaying === expectedPlaying && current.isPlaying === expectedPlaying &&
      accepted.tracks === current.tracks && accepted.regions === current.regions &&
      accepted.bundleDir === current.bundleDir && accepted.cleanLogicPlayback === current.cleanLogicPlayback &&
      accepted.monitoredInserts === current.monitoredInserts && accepted.referenceTrack === current.referenceTrack &&
      accepted.bpm === current.bpm && accepted.timeSigNum === current.timeSigNum &&
      accepted.loopEnabled === current.loopEnabled && accepted.loopStartBeat === current.loopStartBeat &&
      accepted.loopEndBeat === current.loopEndBeat && accepted.metronomeEnabled === current.metronomeEnabled &&
      accepted.lowLatencyMode === current.lowLatencyMode && accepted.monoCheck === current.monoCheck);
  }

  async applyCompanionTransport(
    operation: 'play' | 'pause' | 'stop' | 'seek', expectedPlaying: boolean, beat?: number,
  ): Promise<boolean> {
    if (!this.canCompanionTransport(expectedPlaying)) return false;
    try {
      return await invoke<boolean>('companion_transport_command', {
        operation, expectedPlaying, beat: beat ?? null, graphEpoch: this.lastSyncGraphEpoch,
      }) === true;
    } catch { return false; }
  }

  async syncSession(reportFailure = false): Promise<void> {
    if (!isTauriRuntime() || !this.stateProvider) return;
    const start = () => {
      this.queuedSync = null;
      const task = Promise.resolve().then(async () => {
        while (this.retiringHosts) {
          const pending = this.retiringHosts;
          await pending;
          if (this.retiringHosts === pending) this.retiringHosts = null;
        }
        const snapshot = this.stateProvider!();
        this.lastSync = null;
        this.lastSyncGraphEpoch = 0;
        const payload = buildSyncPayload({ ...snapshot, tracks: this.recallLogicMix(snapshot.tracks) }, this.hostSlot);
        payload.midi_track_keys = snapshot.tracks.map(t => t.kind === 'midi' ? this.midiTrackKey(t.id) : 0);
        return invoke<number>('sync_daw_session', { payload }).then(epoch => {
          this.lastSync = snapshot;
          this.lastSyncGraphEpoch = Number.isSafeInteger(epoch) && epoch > 0 && epoch <= 0xffffffff ? epoch : 0;
        });
      }).finally(() => { this.syncing = null; });
      this.syncing = task;
      return task;
    };
    try {
      await (this.queuedSync ?? (this.syncing
        ? (this.queuedSync = this.syncing.then(start, start))
        : start()));
    } catch (error) {
      if (reportFailure) throw error;
      console.warn('[Monolith IPC] sync_daw_session failed:', error);
    }
  }

  async confirmSessionAudio(): Promise<void> {
    if (isTauriRuntime()) await invoke<void>('confirm_session_audio');
  }

  sendTransport(action: string, value?: number): void {
    void this.invokeSafe('transport_command', { action, value: value ?? null });
  }

  sendLoop(enabled: boolean, startBeat: number, endBeat: number): void {
    void this.invokeSafe('set_loop_region', { enabled, startBeat, endBeat });
  }

  sendReferenceAB(
    activeB: boolean, matchGainDb: number, autoMatch: boolean, onFailure?: (message: string) => void,
  ): void {
    if (!isTauriRuntime()) return;
    const graph = this.queuedSync ?? this.syncing;
    const previous = this.referenceCommand;
    const expected = this.stateProvider?.();
    const current = () => {
      const now = this.stateProvider?.();
      return expected && now && expected.bundleDir === now.bundleDir &&
        expected.referenceTrack === now.referenceTrack;
    };
    const failed = (error: unknown) => {
      if (current()) onFailure?.('Reference switch failed: ' + String(error));
    };
    const send = async () => {
      const accepted = this.lastSync;
      if (!expected || !current()) return;
      // A failed graph leaves the previous project audible. An undo can
      // also restore a different reference just before its graph starts.
      // Never send a direct control to that old source.
      const { bundleDir, referenceTrack } = expected;
      if (!referenceTrack.loaded || !referenceTrack.filePath) return;
      if (!accepted?.referenceTrack.loaded || accepted.bundleDir !== bundleDir ||
          accepted.referenceTrack.filePath !== referenceTrack.filePath) {
        failed('The selected reference is not ready. Retry session audio.');
        return;
      }
      await invoke<void>('set_reference_ab', {
        bundleDir, wavPath: referenceTrack.filePath, activeB, matchGainDb, autoMatch,
      }).then(() => {
        // Keep unchanged Logic playback resumable. Do not mark any other
        // edit as accepted or overwrite a newer graph that just finished.
        if (this.lastSync === accepted && current()) {
          this.lastSync = { ...accepted, referenceTrack };
        }
      }, failed);
    };
    // A graph getting built still contains its old A/B selection. Send
    // only the latest immutable choice after that exact graph is queued,
    // never against a previous project's media if loading failed.
    const command = graph || previous
      ? Promise.all([graph, previous]).then(send, failed)
      : send();
    this.referenceCommand = command;
    void command.finally(() => {
      if (this.referenceCommand === command) this.referenceCommand = null;
    });
  }

  sendTrackChannel(track: Track): void {
    void this.invokeSafe('set_track_channel', {
      index: track.index,
      trimDb: track.trimDb,
      faderDb: track.faderDb,
      pan: track.pan,
      mute: track.mute,
      solo: track.solo,
      phaseInvert: track.phaseInvert,
    });
  }

  sendPluginMode(trackIndex: number, slot: number, mode: ProcessingMode): void {
    void this.invokeSafe('set_plugin_mode', { trackIndex, slot, mode });
  }

  sendPluginParam(
    trackIndex: number,
    slot: number,
    paramIndex: number,
    value: number,
    paramName?: string
  ): void {
    void this.invokeSafe('set_plugin_param', {
      trackIndex,
      slot,
      paramIndex,
      value,
      paramName: paramName ?? null,
    });
  }

  async startRecordingTake(
    bundleDir: string,
    countIn: boolean,
    timeSigNum: number
  ): Promise<string> {
    if (!isTauriRuntime()) {
      throw new Error('Microphone & audio recording require the Monolith Desktop runtime.');
    }
    return invoke<string>('start_recording_take', { bundleDir, countIn, timeSigNum });
  }

  async stopRecordingTake(bundleDir: string, expectedWav: string): Promise<RecordedTakeResult | { pending: true } | null> {
    if (!isTauriRuntime()) return null;
    return invoke<RecordedTakeResult | { pending: true } | null>('stop_recording_take', { bundleDir, expectedWav });
  }

  async getAudioInventory(): Promise<AudioDeviceInventory> {
    if (!isTauriRuntime()) {
      return {
        output_devices: [],
        input_devices: [],
        active_output: 'Browser Preview',
        selected_output: '',
        active_input: 'Unavailable',
        sample_rate: 48000,
        buffer_size: 256,
        stream_active: false,
      };
    }
    return invoke<AudioDeviceInventory>('get_audio_inventory');
  }

  async updateAudioConfig(settings: AudioDeviceSettings): Promise<AudioDeviceInventory | null> {
    if (!isTauriRuntime()) return null;
    // The native output restart can replace the acknowledged realtime graph.
    // A later ordinary sync refreshes companion capability without remote loading.
    this.lastSyncGraphEpoch = 0;
    return invoke<AudioDeviceInventory>('update_audio_config', {
      config: {
        driver: settings.driver,
        output_device: settings.outputDevice,
        input_device: settings.inputDevice,
        sample_rate: settings.sampleRate,
        buffer_size: settings.bufferSize,
        direct_monitoring: settings.directMonitoring,
      },
    });
  }

  async getMidiInputs(): Promise<MidiPortInfoRaw[]> {
    if (!isTauriRuntime()) return [];
    return invoke<MidiPortInfoRaw[]>('get_midi_inputs');
  }

  async connectMidiInput(portIndex: number): Promise<MidiPortInfoRaw> {
    return invoke<MidiPortInfoRaw>('connect_midi_input', { portIndex });
  }

  async disconnectMidiInput(portIndex: number): Promise<void> {
    await invoke('disconnect_midi_input', { portIndex });
  }

  async setMidiRouting(config: {
    activeTrackId: string;
    channelFilter: number;
    transposeSemitones: number;
    velocityBias: number;
    midiThru: boolean;
  }): Promise<void> {
    if (!isTauriRuntime()) return;
    const key = config.activeTrackId ? this.midiTrackKey(config.activeTrackId) : 0;
    this.activeMidiTrack = key ? { id: config.activeTrackId, key } : null;
    await this.invokeSafe('set_midi_routing', {
      config: {
        active_track_key: key,
        channel_filter: config.channelFilter,
        transpose_semitones: config.transposeSemitones,
        velocity_bias: config.velocityBias,
        midi_thru: config.midiThru,
      },
    });
  }

  async sendVirtualMidi(
    bytes: number[],
    targetTrackIndex: number,
    portName = 'KeyMatrix Virtual Keyboard'
  ): Promise<void> {
    if (isTauriRuntime()) {
      await this.invokeSafe('send_virtual_midi', { bytes });
      return;
    }
    const status = bytes[0] & 0xf0;
    const ch = (bytes[0] & 0x0f) + 1;
    const d1 = bytes[1] ?? 0;
    const d2 = bytes[2] ?? 0;
    const trackId =
      this.stateProvider?.().tracks[targetTrackIndex]?.id ??
      this.stateProvider?.().tracks[0]?.id ??
      'trk_drums';
    const ev: MidiMonitorEvent = {
      timestampMs: performance.now(),
      portName,
      targetTrackId: trackId,
      kind: status === 0x90 && d2 > 0 ? 'note_on' : 'note_off',
      channel: ch,
      note: d1,
      velocity: d2,
    };
    for (const ml of this.midiListeners) ml(ev);
  }

  async sendMidiPanic(): Promise<void> {
    await this.invokeSafe('midi_panic', {});
  }

  async scanExternalPlugins(extraPaths: string[] = [], rescan = false): Promise<{ plugins: DiscoveredExternalPlugin[]; skipped: string[] }> {
    if (!isTauriRuntime()) return { plugins: [], skipped: [] };
    const [list, skipped] = await invoke<[
      Array<{
        id: string;
        uid?: string;
        name: string;
        vendor: string;
        format: string;
        category: string;
        sub_categories?: string;
        path: string;
        sandboxed: boolean;
        has_native_gui: boolean;
        version: string;
      }>
    , string[]]>('scan_plugins', { extraPaths, rescan });
    const validCat = (c: string): DiscoveredExternalPlugin['category'] => {
      switch (c) {
        case 'EQ':
        case 'Dynamics':
        case 'Mastering':
        case 'Reverb/Delay':
        case 'Saturation':
        case 'Synth':
          return c;
        default:
          return 'Dynamics';
      }
    };
    return { skipped, plugins: list.map((p) => ({
      id: p.id,
      uid: p.uid ?? '',
      name: p.name,
      vendor: p.vendor,
      format: (p.format.toUpperCase() === 'CLAP' ? 'CLAP' : 'VST3') as 'VST3' | 'CLAP',
      category: validCat(p.category),
      subCategories: p.sub_categories ?? '',
      path: p.path,
      sandboxed: p.sandboxed,
      hasNativeGui: p.has_native_gui,
      version: p.version,
    })) };
  }

  private buildExternalSpec(ins: {
    externalUid?: string;
    externalPath?: string;
    externalFormat?: 'VST3' | 'CLAP';
    name: string;
    stateChunkB64?: string;
    externalParams?: Record<number, number>;
  }) {
    if (!ins.externalPath) return null;
    return {
      uid: ins.externalUid ?? '',
      path: ins.externalPath,
      format: ins.externalFormat === 'CLAP' ? 'Clap' : 'Vst3',
      name: ins.name,
      state_chunk_b64: ins.stateChunkB64 ?? '',
      param_overrides: ins.externalParams ?? {},
    };
  }

  async convertLogicPreset(ins: Parameters<typeof this.buildExternalSpec>[0], preset: string, nativeState = false): Promise<string | null> {
    return invoke('convert_logic_preset', { spec: this.buildExternalSpec(ins), preset, nativeState });
  }

  // Keep worker state out of the user’s undo history. A playback-mode
  // switch must not mutate the source insert or write a project to disk.
  recallLogicInsert(insert: PluginInstance): PluginInstance {
    const preset = this.logicPresets.get(insert.id);
    if (!preset || insert.kind !== 'external') return insert;
    const { source, stateChunkB64 } = preset;
    if (source.externalUid !== insert.externalUid || source.externalPath !== insert.externalPath ||
        source.externalFormat !== insert.externalFormat || source.stateChunkB64 !== insert.stateChunkB64) return insert;
    const externalParams = { ...preset.externalParams };
    // Local parameter changes made after capture take precedence.
    for (const [id, value] of Object.entries(insert.externalParams ?? {})) {
      if (value !== source.externalParams?.[Number(id)]) externalParams[Number(id)] = value;
    }
    return { ...insert, stateChunkB64, externalParams };
  }

  recallLogicMix(tracks: Track[]): Track[] {
    if (!this.logicPresets.size) return tracks;
    return tracks.map(track => ({
      ...track, inserts: track.inserts.map(insert => this.recallLogicInsert(insert)),
    }));
  }

  // Stage all already-live inserts first. A failure or superseding project
  // leaves both the previous cache and the currently audible graph untouched.
  async captureRetiringPlugins(tracks: Track[], signal?: AbortSignal) {
    const session = this.pluginSession;
    const pending = new Map<string, LogicPreset>();
    const captured = new Map<string, PluginInstance>();
    let edited = false;
    ++this.editorEpoch;
    ++this.editorChecks;
    try {
      await Promise.allSettled(this.openingEditors);
      for (const track of tracks) for (const insert of track.inserts) {
        if (signal?.aborted || session !== this.pluginSession) return;
        if (insert.kind !== 'external' || !insert.externalPath ||
            insert.logicRecall === 'skipped' || insert.logicRecall === 'unmatched') continue;
        const recalled = this.recallLogicInsert(insert);
        const spec = this.buildExternalSpec(recalled);
        if (!spec) continue;
        try {
          const saved = await this.keepHostsUntil(invoke<typeof spec | null>('capture_logic_plugin', {
            slotId: this.hostSlot(insert.id), spec,
          }));
          if (signal?.aborted || session !== this.pluginSession) return;
          const watch = this.watchedEditors.get(insert.id);
          const watched = watch && watch.path === insert.externalPath && watch.uid === insert.externalUid;
          const known = this.capturedHosts.get(insert.id);
          const wasLive = known?.uid === spec.uid && known.path === spec.path && known.format === spec.format;
          if (saved === null && !watched && !wasLive) {
            // Missing or dormant: do not load it just to create a history entry.
            captured.set(insert.id, recalled);
            const previous = this.logicPresets.get(insert.id);
            if (previous) pending.set(insert.id, previous);
            continue;
          }
          if (!saved || saved.uid !== spec.uid || saved.path !== spec.path || saved.format !== spec.format ||
              typeof saved.state_chunk_b64 !== 'string' || !saved.param_overrides ||
              typeof saved.param_overrides !== 'object' || Array.isArray(saved.param_overrides) ||
              Object.values(saved.param_overrides).some(value => !Number.isFinite(value)) ||
              (!saved.state_chunk_b64 && (spec.state_chunk_b64 || (wasLive && known.hadState))) ||
              (!saved.state_chunk_b64 && !Object.keys(saved.param_overrides).length &&
                (Object.keys(spec.param_overrides).length || (wasLive && known.hadControls)))) {
            throw new Error('Could not verify its live preset.');
          }
          const values = saved.param_overrides;
          if (watched) {
            const status = compareEditorControls(watch.values, values);
            if (status === 'unverified') throw new Error('Could not read its controls.');
            if (status === 'edited') edited = true;
          }
          captured.set(insert.id, { ...insert, stateChunkB64: saved.state_chunk_b64, externalParams: values });
          pending.set(insert.id, { source: insert, stateChunkB64: saved.state_chunk_b64, externalParams: values });
        } catch (error) {
          throw new Error(insert.name + ': ' + String(error));
        }
      }
      return {
        edited,
        acceptRemoval: () => {
          if (signal?.aborted || session !== this.pluginSession) return;
          // No host or editor reference is part of the undo snapshot.
          for (const id of captured.keys()) {
            this.logicPresets.delete(id);
            this.capturedHosts.delete(id);
            this.watchedEditors.delete(id);
          }
          return captured;
        },
        accept: () => {
          if (signal?.aborted || session !== this.pluginSession) return;
          this.logicPresets = pending;
          // These editors were closed and checked before releasing the
          // workers. Reopening one starts a new watch on the recalled host.
          for (const id of pending.keys()) {
            this.watchedEditors.delete(id);
            this.capturedHosts.delete(id);
          }
        },
      };
    } finally { --this.editorChecks; }
  }

  async snapshotProjectPlugins(bundle: MonoProjectBundle): Promise<MonoProjectBundle> {
    if (!isTauriRuntime()) return bundle;
    const playback = this.stateProvider?.();
    const tracks = await Promise.all(bundle.tracks.map(async (track) => ({
      ...track,
      inserts: await Promise.all(track.inserts.map(async (insert) => {
        if (insert.kind !== 'external' ||
            (playback?.cleanLogicPlayback && !playback.monitoredInserts?.has(insert.id))) return insert;
        const spec = this.buildExternalSpec(insert);
        if (!spec) return insert;
        const session = this.pluginSession;
        const previous = this.capturedHosts.get(insert.id);
        const known = previous?.path === spec.path && previous.uid === spec.uid && previous.format === spec.format;
        const watch = this.watchedEditors.get(insert.id);
        const baseline = watch?.path === spec.path && watch.uid === insert.externalUid ? watch.values : null;
        try {
          const snapshot = await this.keepHostsUntil(invoke<typeof spec | null>('snapshot_external_plugin', {
            slotId: this.hostSlot(insert.id), spec,
          }));
          if (snapshot === null && !known && !baseline) return insert; // Genuinely missing, preserve exact bytes.
          if (!snapshot || snapshot.uid !== spec.uid || snapshot.path !== spec.path ||
              snapshot.format !== spec.format || typeof snapshot.state_chunk_b64 !== 'string' ||
              !snapshot.param_overrides || typeof snapshot.param_overrides !== 'object' ||
              Array.isArray(snapshot.param_overrides) ||
              Object.values(snapshot.param_overrides).some(value => !Number.isFinite(value))) {
            throw new Error('The live preset was not verified.');
          }
          const hadState = !!snapshot.state_chunk_b64;
          const hadControls = Object.keys(snapshot.param_overrides).length > 0;
          if ((!hadState && (spec.state_chunk_b64 || (known && previous.hadState))) ||
              (!hadState && !hadControls && (Object.keys(spec.param_overrides).length || (known && previous.hadControls))) ||
              compareEditorControls(baseline, snapshot.param_overrides) === 'unverified') {
            throw new Error('The plug-in returned an incomplete preset.');
          }
          if (session === this.pluginSession) this.capturedHosts.set(insert.id,
            { uid: spec.uid, path: spec.path, format: spec.format, hadState, hadControls });
          return { ...insert, stateChunkB64: snapshot.state_chunk_b64, externalParams: snapshot.param_overrides };
        } catch (error) {
          const reason = (error instanceof Error ? error.message : String(error))
            .replace(' Remove and reinsert this effect to retry.', '').replace(/[. ]+$/, '');
          throw new Error('Could not capture plug-in: ' + track.name + ' / ' + insert.name + '. ' + reason +
            '. Keep this project open and retry. Back up your last save before reopening.');
        }
      })),
    })));
    return { ...bundle, tracks };
  }

  // Native editors change the live worker without touching the document.
  // Probe only writable values of an already-loaded slot, never its meters,
  // display strings or opaque state (which can change during playback).
  private async editorValues(slotId: string, finishEditing: boolean, probePath?: string) {
    const result = await this.keepHostsUntil(invoke<{
      missing_plugin?: boolean;
      editor_closed: boolean;
      parameters: { id: number; read_only: boolean; value_normalized: number }[];
    }>('get_external_plugin_params', {
      slotId: this.hostSlot(slotId), spec: null, finishEditing, probePath,
    })).catch(() => null);
    // Only this explicit pre-open result proves there is no host and no
    // plug-in file. Do not dispatch Open or arm an uncertain editor watch.
    if (probePath && result?.missing_plugin === true) {
      throw new Error('Plug-in file not found. Restore it at its saved location or remove this insert.');
    }
    // A failed probe or an old worker's bare [] is never proof of absence.
    if (result?.editor_closed !== finishEditing || !Array.isArray(result.parameters)) return null;
    const values: Record<number, number> = {};
    for (const p of result.parameters) {
      if (p?.read_only === true) continue;
      if (p?.read_only !== false || !Number.isInteger(p.id) || !Number.isFinite(p.value_normalized)) return null;
      values[p.id] = p.value_normalized;
    }
    return values;
  }

  // On-demand only. Polling a plug-in while playing would contend with audio.
  checkNativePluginEdits(tracks: Track[]): Promise<'edited' | 'unchanged' | 'unverified'> | undefined {
    ++this.editorEpoch;
    if (!this.watchedEditors.size && !this.openingEditors.size) return;
    ++this.editorChecks;
    const session = this.pluginSession;
    return Promise.allSettled(this.openingEditors).then(async () => {
      let edited = false;
      for (const track of tracks) for (const insert of track.inserts) {
        if (session !== this.pluginSession) return 'unverified';
        const watch = this.watchedEditors.get(insert.id);
        if (!watch || insert.kind !== 'external' ||
            watch.path !== insert.externalPath || watch.uid !== insert.externalUid) continue;
        // The worker removes this editor on its GUI thread before sampling,
        // so a knob cannot move between the sample and the IPC reply.
        const now = await this.editorValues(insert.id, true);
        // If a previously readable editor stops responding, err on the
        // side of asking rather than silently discarding an unknown edit.
        const status = compareEditorControls(watch.values, now);
        if (status === 'unverified') return status;
        if (status === 'edited') edited = true;
      }
      return edited ? 'edited' : 'unchanged';
    }).finally(() => { --this.editorChecks; });
  }

  acceptSavedPluginEdits(bundle: MonoProjectBundle): void {
    if (!this.watchedEditors.size) return;
    // Use the captured values actually committed, not the live state now:
    // the artist could turn another knob before the write finishes.
    for (const track of bundle.tracks) for (const insert of track.inserts) {
      const watch = this.watchedEditors.get(insert.id);
      if (watch && insert.kind === 'external' &&
          watch.path === insert.externalPath && watch.uid === insert.externalUid &&
          insert.externalParams) {
        watch.values = { ...insert.externalParams };
      }
    }
  }

  async openExternalPluginEditor(
    slotId: string,
    ins: {
      externalUid?: string;
      externalPath?: string;
      externalFormat?: 'VST3' | 'CLAP';
      name: string;
      stateChunkB64?: string;
      externalParams?: Record<number, number>;
    },
    title = ins.name,
  ): Promise<void> {
    if (!isTauriRuntime()) {
      throw new Error('Native VST3/CLAP GUI hosting requires desktop runtime');
    }
    if (this.editorChecks) throw new Error('Wait for the project check to finish, then reopen this editor.');
    const session = this.pluginSession;
    const existing = this.watchedEditors.get(slotId);
    const watched = existing && existing.path === ins.externalPath && existing.uid === ins.externalUid;
    const open = (async () => {
      // The only trustworthy baseline is one read before exposing the
      // editor. If it fails, the next transition must ask, even after recovery.
      const before = watched ? null : await this.editorValues(slotId, false, ins.externalPath);
      if (session !== this.pluginSession) return;
      // An editor may already be visible when the desktop IPC times out.
      // Guard before dispatch and keep the baseline on ambiguous failure.
      if (!watched && (!before || Object.keys(before).length) &&
          this.watchedEditors.get(slotId) === existing) {
        this.watchedEditors.set(slotId, { path: ins.externalPath, uid: ins.externalUid, values: before });
      }
      await invoke<void>('open_external_plugin_editor', {
        slotId: this.hostSlot(slotId), name: title, spec: this.buildExternalSpec(ins),
      });
    })();
    this.openingEditors.add(open);
    try { await this.keepHostsUntil(open); }
    finally { this.openingEditors.delete(open); }
  }

  async closeExternalPluginEditor(slotId: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await this.invokeSafe('close_external_plugin_editor_cmd', { slotId: this.hostSlot(slotId) });
  }

  async getExternalPluginParams(
    slotId: string,
    ins: {
      externalUid?: string;
      externalPath?: string;
      externalFormat?: 'VST3' | 'CLAP';
      name: string;
      stateChunkB64?: string;
      externalParams?: Record<number, number>;
    }
  ): Promise<ExternalPluginParamInfo[]> {
    if (!isTauriRuntime()) return [];
    const raw = await this.keepHostsUntil(invoke<
      Array<{
        id: number;
        title: string;
        units: string;
        value_normalized: number;
        default_normalized: number;
        display: string;
        step_count: number;
        read_only: boolean;
      }>
    >('get_external_plugin_params', {
      slotId: this.hostSlot(slotId),
      spec: this.buildExternalSpec(ins),
    }));
    return raw.map((p) => ({
      id: p.id,
      title: p.title,
      units: p.units,
      valueNormalized: p.value_normalized,
      defaultNormalized: p.default_normalized,
      display: p.display,
      stepCount: p.step_count,
      readOnly: p.read_only,
    }));
  }

  async setExternalPluginParam(
    slotId: string,
    paramId: number,
    valueNormalized: number
  ): Promise<void> {
    await this.invokeSafe('set_external_plugin_param', {
      slotId: this.hostSlot(slotId),
      paramId,
      valueNormalized,
    });
  }

  async getExternalPluginState(slotId: string): Promise<string> {
    if (!isTauriRuntime()) return '';
    return invoke<string>('get_external_plugin_state', { slotId: this.hostSlot(slotId) });
  }

  async setExternalPluginState(slotId: string, stateChunkB64: string): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invoke<boolean>('set_external_plugin_state', { slotId: this.hostSlot(slotId), stateChunkB64 });
  }

  async getYtToolStatus(): Promise<ImporterToolStatus> {
    if (!isTauriRuntime()) {
      return {
        yt_dlp_found: false,
        yt_dlp_path: null,
        ffmpeg_found: false,
        ffmpeg_path: null,
        bin_dir: '',
      };
    }
    return invoke<ImporterToolStatus>('get_yt_tool_status');
  }

  async installYtTools(onProgress?: (event: YouTubeTaskProgress) => void): Promise<ImporterToolStatus> {
    if (!isTauriRuntime()) {
      throw new Error('Downloading yt-dlp and ffmpeg requires the Monolith Desktop app.');
    }
    const ch = new Channel<YouTubeTaskProgress>();
    if (onProgress) {
      ch.onmessage = onProgress;
    }
    return invoke<ImporterToolStatus>('install_yt_tools', { onProgress: ch });
  }

  async fetchYouTubeInfo(rawUrl: string): Promise<YouTubeVideoInfo> {
    if (!isTauriRuntime()) {
      throw new Error('YouTube video inspection requires the Monolith Desktop app.');
    }
    return invoke<YouTubeVideoInfo>('fetch_youtube_info', { url: rawUrl });
  }

  async showImportMessage(message: string): Promise<void> {
    return invoke<void>('show_project_import_message', { message });
  }

  async importLocalAudio(sourcePath: string, bundleDir: string): Promise<ImportedAudioAsset> {
    if (!isTauriRuntime()) {
      throw new Error('Local audio decoding requires the Monolith Desktop app.');
    }
    return invoke<ImportedAudioAsset>('import_local_audio', { sourcePath, bundleDir });
  }

  async analyzeReferenceAudio(
    sourcePath: string,
    bundleDir: string
  ): Promise<ReferenceAudioResult> {
    if (!isTauriRuntime()) {
      throw new Error('Reference track LUFS analysis requires the Monolith Desktop app.');
    }
    return invoke<ReferenceAudioResult>('analyze_reference_audio', { sourcePath, bundleDir });
  }

  async importYouTubeBeat(
    rawUrl: string,
    bundleDir: string,
    onProgress?: (event: YouTubeTaskProgress) => void
  ): Promise<SourceBeatMetadata> {
    if (!isTauriRuntime()) {
      throw new Error('YouTube Beat Importer requires the Monolith Desktop app.');
    }
    const ch = new Channel<YouTubeTaskProgress>();
    if (onProgress) {
      ch.onmessage = onProgress;
    }
    const raw = await invoke<{
      id: string;
      youtube_url: string;
      video_title: string;
      channel_name: string;
      detected_bpm: number;
      half_time_bpm: number;
      double_time_bpm: number;
      confidence: number;
      detected_key_root?: string;
      detected_key_scale?: string;
      key_confidence?: number;
      alt_key_root?: string;
      alt_key_scale?: string;
      duration_seconds: number;
      wav_relative_path: string;
      sample_rate: number;
      bit_depth: number;
      imported_at: string;
      tags_embedded: boolean;
      peaks?: number[];
      transients?: number[];
    }>('import_youtube_beat', { url: rawUrl, bundleDir, onProgress: ch });

    const normScale = (s?: string): 'Major' | 'Minor' => (s === 'Major' ? 'Major' : 'Minor');
    return {
      id: raw.id,
      youtubeUrl: raw.youtube_url,
      videoTitle: raw.video_title,
      channelName: raw.channel_name,
      detectedBpm: raw.detected_bpm,
      halfTimeBpm: raw.half_time_bpm,
      doubleTimeBpm: raw.double_time_bpm,
      confidence: raw.confidence,
      detectedKeyRoot: raw.detected_key_root || 'C',
      detectedKeyScale: normScale(raw.detected_key_scale),
      keyConfidence: raw.key_confidence ?? 0,
      altKeyRoot: raw.alt_key_root || 'D#',
      altKeyScale: normScale(raw.alt_key_scale),
      durationSeconds: raw.duration_seconds,
      wavRelativePath: raw.wav_relative_path,
      sampleRate: raw.sample_rate,
      bitDepth: raw.bit_depth,
      importedAt: raw.imported_at,
      tagsEmbedded: raw.tags_embedded,
      peaks: raw.peaks,
      transients: raw.transients,
      wavTags: {
        title: raw.video_title,
        artist: raw.channel_name,
        comment: `Source: ${raw.youtube_url} | Imported: ${raw.imported_at} | Detected BPM: ${raw.detected_bpm} | Monolith DAW`,
        tbpm: String(Math.round(raw.detected_bpm)),
      },
    };
  }

  async analyzeRegionBpm(
    region: TimelineRegion,
    sessionBpm: number,
    bundleDir: string | null = null
  ): Promise<{
    detectedBpm: number;
    halfTimeBpm: number;
    doubleTimeBpm: number;
    confidence: number;
    onsetCount: number;
    detectedKeyRoot: string;
    detectedKeyScale: 'Major' | 'Minor';
    keyConfidence: number;
    altKeyRoot: string;
    altKeyScale: string;
  }> {
    if (!isTauriRuntime()) {
      throw new Error('Real PCM transient BPM & Key detection requires the Monolith Desktop engine.');
    }
    if (!region.wavPath) {
      return {
        detectedBpm: sessionBpm,
        halfTimeBpm: Number((sessionBpm / 2).toFixed(1)),
        doubleTimeBpm: Number((sessionBpm * 2).toFixed(1)),
        confidence: 1,
        onsetCount: region.transients?.length ?? 0,
        detectedKeyRoot: region.detectedKeyRoot ?? 'C',
        detectedKeyScale: region.detectedKeyScale ?? 'Minor',
        keyConfidence: region.keyConfidence ?? 0,
        altKeyRoot: 'D#',
        altKeyScale: 'Major',
      };
    }
    const res = await invoke<{
      detected_bpm: number;
      half_time_bpm: number;
      double_time_bpm: number;
      confidence: number;
      onset_peaks_count: number;
      detected_key_root: string;
      detected_key_scale: string;
      key_confidence: number;
      alt_key_root: string;
      alt_key_scale: string;
    }>('find_region_bpm', {
      wavPath: region.wavPath,
      bundleDir,
      offsetBeats: region.offsetBeats ?? 0,
      durationBeats: region.durationBeats,
      sessionBpm,
    });
    const normScale = (s?: string): 'Major' | 'Minor' => (s === 'Major' ? 'Major' : 'Minor');
    return {
      detectedBpm: res.detected_bpm,
      halfTimeBpm: res.half_time_bpm,
      doubleTimeBpm: res.double_time_bpm,
      confidence: res.confidence,
      onsetCount: res.onset_peaks_count,
      detectedKeyRoot: res.detected_key_root || 'C',
      detectedKeyScale: normScale(res.detected_key_scale),
      keyConfidence: res.key_confidence ?? 0,
      altKeyRoot: res.alt_key_root || 'D#',
      altKeyScale: normScale(res.alt_key_scale),
    };
  }

  async getRegionWaveform(
    region: TimelineRegion,
    sessionBpm: number,
    bundleDir: string | null = null,
    buckets = 1600,
    sliceStartRatio = 0,
    sliceEndRatio = 1
  ): Promise<RegionWaveformDetail> {
    const startR = Math.max(0, Math.min(1, sliceStartRatio));
    const endR = Math.max(startR + 0.002, Math.min(1, sliceEndRatio));
    const baseOffset = region.offsetBeats ?? 0;
    const subOffsetBeats = baseOffset + startR * region.durationBeats;
    const subDurationBeats = (endR - startR) * region.durationBeats;
    const secondsPerBeat = 60 / Math.max(30, sessionBpm);
    const pastEnd = region.sourceDurationSeconds !== undefined &&
      subOffsetBeats * secondsPerBeat >= region.sourceDurationSeconds;

    if (isTauriRuntime()) {
      const read = (wavPath: string, offsetBeats: number, durationBeats: number, buckets: number) =>
        invoke<RegionWaveformDetail>('get_region_waveform', {
          wavPath, bundleDir, offsetBeats, durationBeats, sessionBpm, buckets,
        });
      try {
        if (region.takeFolder?.segments.length) {
          return await readCompWaveform(region, sessionBpm, startR, endR, buckets, read);
        }
        if (region.wavPath && !pastEnd) {
          // Native hosts require a minimum request length even at high zoom.
          const requested = Math.max(0.02, subDurationBeats);
          const detail = await read(region.wavPath, subOffsetBeats, requested, buckets);
          return placeWaveform(detail, subDurationBeats * secondsPerBeat, requested * secondsPerBeat,
            subOffsetBeats * secondsPerBeat, region.sourceDurationSeconds);
        }
      } catch {
        // Use the selected comp preview below, never an unrelated backing take.
      }
    }

    const src = region.peaks?.length ? region.peaks : [0.02];
    const minPeaks: number[] = [];
    const maxPeaks: number[] = [];
    const rmsPeaks: number[] = [];
    const count = Math.max(64, Math.min(2048, buckets));
    for (let i = 0; i < count; i++) {
      const r = startR + (i / (count - 1)) * (endR - startR);
      const pos = r * (src.length - 1);
      const i0 = Math.floor(pos);
      const i1 = Math.min(src.length - 1, i0 + 1);
      const frac = pos - i0;
      const silent = region.sourceDurationSeconds !== undefined &&
        (baseOffset + r * region.durationBeats) * secondsPerBeat >= region.sourceDurationSeconds;
      const amp = silent ? 0 : Math.max(0, Math.min(1, src[i0] * (1 - frac) + src[i1] * frac));
      maxPeaks.push(amp);
      minPeaks.push(-amp);
      rmsPeaks.push(amp * 0.58);
    }
    return {
      minPeaks,
      maxPeaks,
      rmsPeaks,
      sampleRate: 0, // project peaks, not a PCM measurement
      durationSeconds: subDurationBeats * secondsPerBeat,
    };
  }

  private activeBounce: { id?: string } | null = null;
  get bounceBusy(): boolean { return this.activeBounce !== null; }

  async cancelBounce(jobId: string): Promise<'requested' | 'publishing' | 'inactive'> {
    if (!jobId || this.activeBounce?.id !== jobId) return 'inactive';
    return invoke('cancel_export_bounce', { jobId });
  }

  async bounceOffline(req: {
    scope: ExportScope;
    format: ExportFormat;
    dither: DitherMode;
    sampleRate: 44100 | 48000 | 96000;
    normalizeLoudness: boolean;
    targetLufs: number;
    ceilingDbtp: number;
    outputDir: string;
    baseName: string;
  }, report?: (progress: ExportProgress) => void): Promise<ExportResult | null> {
    if (!isTauriRuntime()) {
      throw new Error('Offline audio bounce rendering requires the Monolith Desktop app.');
    }
    const scopeMap: Record<ExportScope, string> = {
      master: 'MasterMix',
      'track-stems': 'TrackStems',
      'bus-stems': 'BusStems',
    };
    const fmtMap: Record<ExportFormat, string> = {
      'wav-16': 'Wav16',
      'wav-24': 'Wav24',
      'wav-32f': 'Wav32Float',
      'mp3-320': 'Mp3320',
      flac: 'Flac',
    };
    const ditherMap: Record<DitherMode, string> = {
      none: 'None',
      tpdf: 'Tpdf',
      'noise-shaped': 'NoiseShaped',
    };
    const snap = this.stateProvider?.() ?? null;
    if (this.activeBounce) throw new Error('An export is already running in this window.');
    const job: { id?: string } = {};
    const onProgress = report ? new Channel<ExportProgress>() : undefined;
    if (onProgress && report) {
      onProgress.onmessage = (progress) => {
        // Ignore progress delivered after the result or from a prior command.
        if (this.activeBounce !== job || !progress.jobId || (job.id && job.id !== progress.jobId)) return;
        job.id = progress.jobId;
        report(progress);
      };
    }
    this.activeBounce = job;
    try {
      const result = invoke<ExportResult | null>('export_bounce', {
        onProgress,
        request: {
          scope: scopeMap[req.scope],
          format: fmtMap[req.format],
          dither: ditherMap[req.dither],
          sample_rate: req.sampleRate,
          normalize_loudness: req.normalizeLoudness,
          target_lufs: req.targetLufs,
          ceiling_dbtp: req.ceilingDbtp,
          output_dir: req.outputDir,
          base_name: req.baseName,
          session: snap ? buildSyncPayload({
            ...snap, cleanLogicPlayback: false, tracks: this.recallLogicMix(snap.tracks),
          }, this.hostSlot) : null,
        },
      });
      return await (snap?.tracks.some(track => track.inserts.some(i => i.kind === 'external'))
        ? this.keepHostsUntil(result) : result);
    } finally {
      this.activeBounce = null;
    }
  }

  async getWorkspaceStatus(): Promise<WorkspaceStatus> {
    if (!isTauriRuntime()) {
      return {
        needs_setup: false,
        projects_root: null,
        last_opened_bundle: null,
        suggested_default: 'Documents/Monolith Projects',
        bounces_dir: null,
        library_dir: null,
        projects: [],
        templates: [],
        custom_plugin_paths: [],
      };
    }
    return invoke<WorkspaceStatus>('workspace_status');
  }

  async saveEditRecovery(
    sessionId: string, bundleDir: string | null, projectJson: string, expectedRevision: string | null,
  ) {
    return invoke<EditRecoverySummary>('save_edit_recovery', { sessionId, bundleDir, projectJson, expectedRevision });
  }

  async listEditRecoveries() {
    return invoke<EditRecoverySummary[]>('list_edit_recoveries');
  }

  async restoreEditRecovery(id: string) {
    return invoke<DiskProject>('restore_edit_recovery', { id });
  }

  async recordOpenedEditRecovery(bundleDir: string) {
    return invoke<void>('record_opened_edit_recovery', { bundleDir });
  }

  async removeEditRecovery(id: string) {
    return invoke<void>('remove_edit_recovery', { id });
  }

  async saveRecoverySession(projectJson: string): Promise<string> {
    if (!isTauriRuntime()) throw new Error('Use the desktop app to protect an unsaved session before updating.');
    return invoke<string>('save_recovery_session', { projectJson });
  }

  async loadRecoverySession(): Promise<RestartBackup | null> {
    if (!isTauriRuntime()) return null;
    return invoke<RestartBackup | null>('load_recovery_session');
  }

  async clearRecoverySession(expectedRevision: string): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invoke<boolean>('clear_recovery_session', { expectedRevision });
  }

  async initializeWorkspace(rootDir: string, installTemplates: boolean): Promise<WorkspaceStatus> {
    if (!isTauriRuntime()) {
      throw new Error('Projects Folder management requires the Monolith Desktop app.');
    }
    return invoke<WorkspaceStatus>('workspace_initialize', { rootDir, installTemplates });
  }

  async createProject(
    templateBundleDir: string | null,
    projectName: string,
    deferActivation = false,
    expectedTemplateRevision: string | null = null,
  ): Promise<DiskProject> {
    if (!isTauriRuntime()) {
      throw new Error('Creating disk .mono bundles requires the Monolith Desktop app.');
    }
    return invoke<DiskProject>('workspace_create_project', {
      templateBundleDir,
      projectName,
      deferActivation,
      expectedTemplateRevision,
    });
  }

  async stageLogicImport(projectName: string, sources: string[], report: (event: LogicImportProgress) => void) {
    const onProgress = new Channel<LogicImportProgress>();
    onProgress.onmessage = report;
    return invoke<StagedProjectImport>('stage_logic_import', { projectName, sources, onProgress });
  }

  async stageFlImport(projectName: string, projectsRoot: string, sources: string[]) {
    return invoke<StagedProjectImport>('stage_fl_import', { projectName, projectsRoot, sources });
  }

  async publishProjectImport(token: string, projectJson: string) {
    return invoke<PublishedProjectImport>('publish_project_import', { token, projectJson });
  }

  async verifyPublishedProjectImport(bundleDir: string, manifestRevision: string, mediaRevision: string) {
    await invoke<void>('verify_published_project_import', { bundleDir, manifestRevision, mediaRevision });
  }

  async discardProjectImport(token: string) {
    await invoke<void>('discard_project_import', { token });
  }

  async publishLogicImport(token: string, projectJson: string) {
    return invoke<PublishedProjectImport>('publish_logic_import', { token, projectJson });
  }

  async discardLogicImport(token: string) {
    await invoke<void>('discard_logic_import', { token });
  }

  async recordCreatedProject(bundleDir: string): Promise<void> {
    return invoke<void>('workspace_record_created_project', { bundleDir });
  }

  async saveProjectBundle(bundleDir: string, projectJson: string, expectedRevision: string | null): Promise<SavedProject> {
    if (!isTauriRuntime()) {
      throw new Error('Saving .mono bundles requires the Monolith Desktop app.');
    }
    return invoke<SavedProject>('save_project_bundle', { bundleDir, projectJson, expectedRevision });
  }

  async saveProjectAs(params: {
    sourceBundleDir: string | null;
    targetParentDir: string | null;
    projectName: string;
    projectJson: string;
    switchActive: boolean;
    expectedRevision: string | null;
    namingScratch: boolean;
  }): Promise<DiskProject> {
    if (!isTauriRuntime()) {
      throw new Error('Saving .mono bundles requires the Monolith Desktop app.');
    }
    return invoke<DiskProject>('workspace_save_project_as', {
      sourceBundleDir: params.sourceBundleDir,
      targetParentDir: params.targetParentDir,
      projectName: params.projectName,
      projectJson: params.projectJson,
      switchActive: params.switchActive,
      expectedRevision: params.expectedRevision,
      namingScratch: params.namingScratch,
    });
  }

  async loadProjectBundle(bundleDir: string, deferActivation = false): Promise<DiskProject> {
    if (!isTauriRuntime()) {
      throw new Error('Loading .mono bundles requires the Monolith Desktop app.');
    }
    return invoke<DiskProject>('load_project_bundle', { bundleDir, deferActivation });
  }

  async importManifestCopy(sourceBundleDir: string, projectJson: string, expectedRevision: string | null): Promise<DiskProject> {
    return invoke<DiskProject>('workspace_import_manifest_copy', { sourceBundleDir, projectJson, expectedRevision });
  }

  async recordOpenedBundle(bundleDir: string, expectedRevision: string): Promise<void> {
    return invoke<void>('workspace_record_opened_bundle', { bundleDir, expectedRevision });
  }

  async saveAsTemplate(
    sourceBundleDir: string | null,
    templateName: string,
    projectJson: string,
    expectedRevision: string | null,
  ): Promise<WorkspaceBundleSummary> {
    if (!isTauriRuntime()) {
      throw new Error('Saving templates requires the Monolith Desktop app.');
    }
    return invoke<WorkspaceBundleSummary>('workspace_save_as_template', {
      sourceBundleDir,
      templateName,
      projectJson,
      expectedRevision,
    });
  }

  async listWorkspaceTrash(): Promise<TrashedBundle[]> {
    return invoke<TrashedBundle[]>('workspace_list_trash');
  }

  async moveWorkspaceBundle(bundleDir: string, expectedRevision: string, activeBundleDir: string | null, restore: boolean): Promise<string> {
    if (!isTauriRuntime()) throw new Error('Manage project files in the desktop app.');
    return invoke<string>('workspace_move_bundle', { bundleDir, expectedRevision, activeBundleDir, restore });
  }

  async openPathInExplorer(path: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke('workspace_open_explorer', { path });
  }

  async openExternalUrl(url: string): Promise<void> {
    const clean = url.trim();
    if (!clean) return;
    if (!isTauriRuntime()) {
      window.open(clean, '_blank', 'noopener,noreferrer');
      return;
    }
    await invoke('open_external_url', { url: clean });
  }

  async pickProjectFile(logicOnly = false, flOnly = false): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    return invoke('dialog_project_file', { logicOnly, flOnly });
  }

  async confirmSeparateProjectImport(format: string, warning?: string): Promise<boolean> {
    const message = (warning ? warning + '\n\n' : '') +
      `Import the ${format} project as a separate copy? Your current project will stay open with its edits and history.`;
    if (!isTauriRuntime()) return window.confirm(message);
    return invoke('confirm_project_action', { title: 'Import a separate project', message });
  }

  async confirmProjectSwitch(warning?: string): Promise<boolean> {
    const message = (warning ? warning + '\n\n' : '') +
      'Leave the current project and discard its unsaved changes?';
    if (!isTauriRuntime()) return window.confirm(message);
    return invoke('confirm_project_action', { title: 'Open project', message });
  }

  async launchProjectPath(): Promise<string | null> {
    return invoke('launch_project_path');
  }

  async pickFolder(title: string, initialDir?: string | null): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    return invoke<string | null>('dialog_pick_folder', {
      title,
      initialDir: initialDir ?? null,
    });
  }

  async pickAudioFile(title: string): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    return invoke<string | null>('dialog_pick_audio_file', { title });
  }

  async pickAudioFiles(title: string): Promise<string[]> {
    if (!isTauriRuntime()) return [];
    return invoke<string[]>('dialog_pick_audio_files', { title });
  }

  async pickMonoBundle(initialDir?: string | null): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    return invoke<string | null>('dialog_pick_mono_bundle', {
      initialDir: initialDir ?? null,
    });
  }

  async getUpdateSettings(): Promise<AppUpdatePreferences> {
    if (!isTauriRuntime()) {
      return { auto_check_updates: true, never_ask_updates: false, ignored_update_versions: [] };
    }
    return invoke<AppUpdatePreferences>('get_update_settings');
  }

  async setUpdateSettings(prefs: Partial<AppUpdatePreferences>): Promise<AppUpdatePreferences> {
    if (!isTauriRuntime()) {
      return {
        auto_check_updates: prefs.auto_check_updates ?? true,
        never_ask_updates: prefs.never_ask_updates ?? false,
        ignored_update_versions: prefs.ignored_update_versions ?? [],
      };
    }
    return invoke<AppUpdatePreferences>('set_update_settings', {
      autoCheckUpdates: prefs.auto_check_updates ?? null,
      neverAskUpdates: prefs.never_ask_updates ?? null,
      clearIgnored: prefs.ignored_update_versions && prefs.ignored_update_versions.length === 0 ? true : null,
    });
  }

  async dismissUpdateVersion(version: string): Promise<AppUpdatePreferences> {
    if (!isTauriRuntime()) {
      return { auto_check_updates: true, never_ask_updates: false, ignored_update_versions: [version] };
    }
    return invoke<AppUpdatePreferences>('dismiss_update_version', { version });
  }

  async checkForUpdates(force = false): Promise<AppUpdateInfo> {
    if (!isTauriRuntime()) {
      throw new Error('Checking GitHub Releases requires the Monolith Desktop app.');
    }
    if (isAndroidTauriRuntime()) return checkAndroidRelease(pkg.version, force);
    return invoke<AppUpdateInfo>('check_for_updates', { force });
  }

  async downloadAndInstallUpdate(
    installerUrl: string,
    installerName: string,
    expectedSizeBytes = 0,
    onProgress?: (pct: number, status: string) => void
  ): Promise<void> {
    if (!isTauriRuntime() || isAndroidTauriRuntime()) {
      throw new Error('Automatic installer launch is available only in the Windows app.');
    }
    const ch = new Channel<{ stage: string; percent: number; message: string }>();
    ch.onmessage = (evt) => {
      onProgress?.(evt.percent, evt.message);
    };
    await invoke('download_and_install_update', {
      installerUrl,
      installerName,
      expectedSizeBytes,
      onProgress: ch,
    });
  }

  private async invokeSafe(cmd: string, args: Record<string, unknown>): Promise<void> {
    if (!isTauriRuntime()) return;
    try {
      await invoke(cmd, args);
    } catch (err) {
      console.warn(`[Monolith IPC] ${cmd} failed:`, err);
    }
  }
}

export const engineBridge = new NativeEngineBridge();
