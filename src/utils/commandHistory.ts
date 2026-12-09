import type {
  ActivePluginWindow,
  MidiRoutingState,
  ReferenceTrackState,
  SourceBeatMetadata,
  TimelineRegion,
  Track,
} from '../types/daw';

export type ProjectKeyScale = 'Major' | 'Minor' | 'Dorian' | 'Phrygian' | 'Harmonic Minor';

/**
 * Undoable DAW session document snapshot.
 * Excludes transient playback, modal, viewport, and hover UI state so
 * Undo/Redo cleanly reverts musical and mixing edits without jarring UI jumps.
 */
export interface DawHistorySnapshot {
  notebook?: import('../types/daw').SessionNotebook;
  projectTitle: string;
  bpm: number;
  timeSigNum: number;
  timeSigDen: number;
  keyRoot: string;
  keyScale: ProjectKeyScale;
  totalBars: number;
  loopEnabled: boolean;
  loopStartBeat: number;
  loopEndBeat: number;
  tracks: Track[];
  regions: TimelineRegion[];
  sourceBeats: SourceBeatMetadata[];
  referenceTrack: ReferenceTrackState;
}

export interface HistoryCommandEntry {
  id: string;
  label: string;
  before: DawHistorySnapshot;
  after: DawHistorySnapshot;
  timestamp: number;
  coalesceKey?: string;
}

export interface HistoryTransaction {
  label: string;
  before: DawHistorySnapshot;
  startedAt: number;
}

export interface CommandHistoryState {
  past: HistoryCommandEntry[];
  future: HistoryCommandEntry[];
  maxEntries: number;
  activeTransaction: HistoryTransaction | null;
}

export interface RecordCommandOptions {
  coalesceKey?: string;
  coalesceWindowMs?: number;
  timestamp?: number;
}

export const DEFAULT_MAX_HISTORY_ENTRIES = 100;
export const DEFAULT_COALESCE_WINDOW_MS = 650;

let commandSeq = 1;

export function cloneHistorySnapshot(snapshot: DawHistorySnapshot): DawHistorySnapshot {
  if (typeof structuredClone === 'function') {
    return structuredClone(snapshot);
  }
  return JSON.parse(JSON.stringify(snapshot)) as DawHistorySnapshot;
}

export function createHistoryState(
  maxEntries: number = DEFAULT_MAX_HISTORY_ENTRIES,
): CommandHistoryState {
  return {
    past: [],
    future: [],
    maxEntries: Math.max(1, Math.floor(maxEntries)),
    activeTransaction: null,
  };
}

export function snapshotsAreEqual(a: DawHistorySnapshot, b: DawHistorySnapshot): boolean {
  if (a === b) return true;
  if (
    (a.notebook !== b.notebook && JSON.stringify(a.notebook) !== JSON.stringify(b.notebook)) ||
    a.projectTitle !== b.projectTitle ||
    a.bpm !== b.bpm ||
    a.timeSigNum !== b.timeSigNum ||
    a.timeSigDen !== b.timeSigDen ||
    a.keyRoot !== b.keyRoot ||
    a.keyScale !== b.keyScale ||
    a.totalBars !== b.totalBars ||
    a.loopEnabled !== b.loopEnabled ||
    a.loopStartBeat !== b.loopStartBeat ||
    a.loopEndBeat !== b.loopEndBeat
  ) {
    return false;
  }
  if (
    a.tracks === b.tracks &&
    a.regions === b.regions &&
    a.sourceBeats === b.sourceBeats &&
    a.referenceTrack === b.referenceTrack
  ) {
    return true;
  }
  return (
    JSON.stringify(a.tracks) === JSON.stringify(b.tracks) &&
    JSON.stringify(a.regions) === JSON.stringify(b.regions) &&
    JSON.stringify(a.sourceBeats) === JSON.stringify(b.sourceBeats) &&
    JSON.stringify(a.referenceTrack) === JSON.stringify(b.referenceTrack)
  );
}

/**
 * Records a completed DAW command onto the undo stack, clearing any redo branch.
 * Continuous gestures sharing a `coalesceKey` within `coalesceWindowMs` are merged
 * into a single undoable command preserving the original `before` snapshot.
 */
export function recordCommand(
  history: CommandHistoryState,
  label: string,
  before: DawHistorySnapshot,
  after: DawHistorySnapshot,
  options: RecordCommandOptions = {},
): CommandHistoryState {
  if (snapshotsAreEqual(before, after)) {
    return history;
  }

  const now = options.timestamp ?? Date.now();
  const windowMs = options.coalesceWindowMs ?? DEFAULT_COALESCE_WINDOW_MS;
  const coalesceKey = options.coalesceKey;
  const clonedAfter = cloneHistorySnapshot(after);

  if (coalesceKey && history.past.length > 0) {
    const last = history.past[history.past.length - 1];
    if (last.coalesceKey === coalesceKey && now - last.timestamp <= windowMs) {
      // If user dragged back to the exact starting state, pop the coalesced no-op entry
      if (snapshotsAreEqual(last.before, clonedAfter)) {
        return {
          ...history,
          past: history.past.slice(0, -1),
          future: [],
        };
      }
      const merged: HistoryCommandEntry = {
        ...last,
        label,
        after: clonedAfter,
        timestamp: now,
      };
      return {
        ...history,
        past: [...history.past.slice(0, -1), merged],
        future: [],
      };
    }
  }

  const entry: HistoryCommandEntry = {
    id: `cmd_${now.toString(36)}_${commandSeq++}`,
    label,
    before: cloneHistorySnapshot(before),
    after: clonedAfter,
    timestamp: now,
    coalesceKey,
  };

  const nextPast = [...history.past, entry];
  const trimmedPast =
    nextPast.length > history.maxEntries
      ? nextPast.slice(nextPast.length - history.maxEntries)
      : nextPast;

  return {
    ...history,
    past: trimmedPast,
    future: [],
  };
}

export function beginTransaction(
  history: CommandHistoryState,
  label: string,
  before: DawHistorySnapshot,
  timestamp: number = Date.now(),
): CommandHistoryState {
  if (history.activeTransaction) {
    // Preserve outermost transaction start snapshot if nested
    return history;
  }
  return {
    ...history,
    activeTransaction: {
      label,
      before: cloneHistorySnapshot(before),
      startedAt: timestamp,
    },
  };
}

export function commitTransaction(
  history: CommandHistoryState,
  after: DawHistorySnapshot,
  timestamp: number = Date.now(),
): CommandHistoryState {
  const tx = history.activeTransaction;
  if (!tx) return history;
  const cleared: CommandHistoryState = {
    ...history,
    activeTransaction: null,
  };
  return recordCommand(cleared, tx.label, tx.before, after, { timestamp });
}

export function cancelTransaction(history: CommandHistoryState): CommandHistoryState {
  if (!history.activeTransaction) return history;
  return {
    ...history,
    activeTransaction: null,
  };
}

export interface HistoryStepResult {
  history: CommandHistoryState;
  entry: HistoryCommandEntry | null;
  snapshot: DawHistorySnapshot | null;
}

export function undoHistory(history: CommandHistoryState): HistoryStepResult {
  if (history.past.length === 0) {
    return { history, entry: null, snapshot: null };
  }
  const entry = history.past[history.past.length - 1];
  const nextPast = history.past.slice(0, -1);
  const nextFuture = [entry, ...history.future];
  return {
    history: {
      ...history,
      past: nextPast,
      future: nextFuture,
      activeTransaction: null,
    },
    entry,
    snapshot: cloneHistorySnapshot(entry.before),
  };
}

export function redoHistory(history: CommandHistoryState): HistoryStepResult {
  if (history.future.length === 0) {
    return { history, entry: null, snapshot: null };
  }
  const [entry, ...restFuture] = history.future;
  const nextPast = [...history.past, entry];
  return {
    history: {
      ...history,
      past: nextPast,
      future: restFuture,
      activeTransaction: null,
    },
    entry,
    snapshot: cloneHistorySnapshot(entry.after),
  };
}

export interface HistoryJumpResult {
  history: CommandHistoryState;
  snapshot: DawHistorySnapshot | null;
  steps: number;
  direction: 'undo' | 'redo' | 'none';
  label: string | null;
}

/**
 * Jumps directly to a target cursor position in the combined timeline
 * (`0` = initial state before all commands, `past.length` = current state,
 * `past.length + future.length` = latest redo state).
 */
export function jumpToHistoryCursor(
  history: CommandHistoryState,
  targetCursor: number,
): HistoryJumpResult {
  const currentCursor = history.past.length;
  const totalEntries = history.past.length + history.future.length;
  const clamped = Math.max(0, Math.min(totalEntries, Math.floor(targetCursor)));

  if (clamped === currentCursor) {
    return { history, snapshot: null, steps: 0, direction: 'none', label: null };
  }

  let cur = history;
  let lastSnapshot: DawHistorySnapshot | null = null;
  let lastLabel: string | null = null;

  if (clamped < currentCursor) {
    const steps = currentCursor - clamped;
    for (let i = 0; i < steps; i++) {
      const res = undoHistory(cur);
      cur = res.history;
      if (res.snapshot) lastSnapshot = res.snapshot;
      if (res.entry) lastLabel = res.entry.label;
    }
    return {
      history: cur,
      snapshot: lastSnapshot,
      steps,
      direction: 'undo',
      label: lastLabel,
    };
  }

  const steps = clamped - currentCursor;
  for (let i = 0; i < steps; i++) {
    const res = redoHistory(cur);
    cur = res.history;
    if (res.snapshot) lastSnapshot = res.snapshot;
    if (res.entry) lastLabel = res.entry.label;
  }
  return {
    history: cur,
    snapshot: lastSnapshot,
    steps,
    direction: 'redo',
    label: lastLabel,
  };
}

export function clearHistory(history: CommandHistoryState): CommandHistoryState {
  return createHistoryState(history.maxEntries);
}

export function canUndoHistory(history: CommandHistoryState): boolean {
  return history.past.length > 0;
}

export function canRedoHistory(history: CommandHistoryState): boolean {
  return history.future.length > 0;
}

export function getUndoLabel(history: CommandHistoryState): string | null {
  return history.past.length > 0 ? history.past[history.past.length - 1].label : null;
}

export function getRedoLabel(history: CommandHistoryState): string | null {
  return history.future.length > 0 ? history.future[0].label : null;
}

export interface SelectionContext {
  selectedTrackId: string;
  selectedTrackIds: string[];
  selectedRegionId: string | null;
  selectedRegionIds: string[];
  openPluginWindows: ActivePluginWindow[];
  midiRouting: MidiRoutingState;
}

/**
 * Ensures UI selection, open plugin windows, and MIDI target track remain valid
 * after restoring a historical tracks/regions snapshot.
 */
export function reconcileSelectionAfterSnapshot(
  current: SelectionContext,
  snapshot: Pick<DawHistorySnapshot, 'tracks' | 'regions'>,
): SelectionContext {
  const trackIds = new Set(snapshot.tracks.map((t) => t.id));
  const regionIds = new Set(snapshot.regions.map((r) => r.id));

  const validTrackIds = current.selectedTrackIds.filter((id) => trackIds.has(id));
  const fallbackTrackId =
    snapshot.tracks.find((t) => t.kind !== 'master')?.id ??
    snapshot.tracks[0]?.id ??
    'master';
  const nextSelectedTrackId = trackIds.has(current.selectedTrackId)
    ? current.selectedTrackId
    : (validTrackIds[0] ?? fallbackTrackId);
  const nextSelectedTrackIds =
    validTrackIds.length > 0 ? validTrackIds : [nextSelectedTrackId];

  const validRegionIds = current.selectedRegionIds.filter((id) => regionIds.has(id));
  const fallbackRegionId =
    snapshot.regions.find((r) => r.trackId === nextSelectedTrackId)?.id ??
    snapshot.regions[0]?.id ??
    null;
  const nextSelectedRegionId =
    current.selectedRegionId && regionIds.has(current.selectedRegionId)
      ? current.selectedRegionId
      : (validRegionIds[0] ?? fallbackRegionId);
  const nextSelectedRegionIds =
    validRegionIds.length > 0
      ? validRegionIds
      : nextSelectedRegionId
        ? [nextSelectedRegionId]
        : [];

  const nextOpenPluginWindows = current.openPluginWindows.filter((win) => {
    const trk = snapshot.tracks.find((t) => t.id === win.trackId);
    return Boolean(trk && trk.inserts.some((p) => p.id === win.pluginId));
  });

  const midiTrackValid = snapshot.tracks.some(
    (t) => t.id === current.midiRouting.activeTrackId && t.kind === 'midi',
  );
  const fallbackMidiTrackId =
    snapshot.tracks.find((t) => t.kind === 'midi')?.id ?? nextSelectedTrackId;

  return {
    selectedTrackId: nextSelectedTrackId,
    selectedTrackIds: nextSelectedTrackIds,
    selectedRegionId: nextSelectedRegionId,
    selectedRegionIds: nextSelectedRegionIds,
    openPluginWindows: nextOpenPluginWindows,
    midiRouting: midiTrackValid
      ? current.midiRouting
      : { ...current.midiRouting, activeTrackId: fallbackMidiTrackId },
  };
}
