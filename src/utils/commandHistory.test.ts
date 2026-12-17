import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_REFERENCE_TRACK,
  createInitialRegions,
  createInitialTracks,
} from '../data/defaultSession';
import {
  beginTransaction,
  canRedoHistory,
  canUndoHistory,
  clearHistory,
  commitTransaction,
  createHistoryState,
  getRedoLabel,
  getUndoLabel,
  jumpToHistoryCursor,
  reconcileSelectionAfterSnapshot,
  recordCommand,
  recordLyricsEdit,
  redoHistory,
  undoHistory,
  type DawHistorySnapshot,
} from './commandHistory';

function makeSnapshot(overrides: Partial<DawHistorySnapshot> = {}): DawHistorySnapshot {
  return {
    projectTitle: 'Test Session',
    bpm: 140,
    timeSigNum: 4,
    timeSigDen: 4,
    keyRoot: 'F',
    keyScale: 'Minor',
    totalBars: 16,
    loopEnabled: true,
    loopStartBeat: 0,
    loopEndBeat: 16,
    tracks: createInitialTracks(),
    regions: createInitialRegions(),
    sourceBeats: [],
    referenceTrack: { ...DEFAULT_REFERENCE_TRACK },
    ...overrides,
  };
}

test('recordCommand, undoHistory, and redoHistory round-trip multi-step DAW edits cleanly', () => {
  const s0 = makeSnapshot({ bpm: 140 });
  const s1 = makeSnapshot({ bpm: 128 });
  const s2 = makeSnapshot({ bpm: 128, keyRoot: 'A', keyScale: 'Major' });

  let h = createHistoryState(50);
  assert.equal(canUndoHistory(h), false);
  assert.equal(canRedoHistory(h), false);

  h = recordCommand(h, 'Change Tempo', s0, s1, { timestamp: 1000 });
  h = recordCommand(h, 'Change Key', s1, s2, { timestamp: 2000 });

  assert.equal(canUndoHistory(h), true);
  assert.equal(canRedoHistory(h), false);
  assert.equal(getUndoLabel(h), 'Change Key');
  assert.equal(getRedoLabel(h), null);

  // Undo 1 -> back to s1
  const u1 = undoHistory(h);
  h = u1.history;
  assert.equal(u1.entry?.label, 'Change Key');
  assert.equal(u1.snapshot?.keyRoot, 'F');
  assert.equal(u1.snapshot?.bpm, 128);
  assert.equal(getUndoLabel(h), 'Change Tempo');
  assert.equal(getRedoLabel(h), 'Change Key');

  // Undo 2 -> back to s0
  const u2 = undoHistory(h);
  h = u2.history;
  assert.equal(u2.entry?.label, 'Change Tempo');
  assert.equal(u2.snapshot?.bpm, 140);
  assert.equal(canUndoHistory(h), false);
  assert.equal(canRedoHistory(h), true);

  // Extra undo is a safe no-op
  const u3 = undoHistory(h);
  assert.equal(u3.entry, null);
  assert.equal(u3.snapshot, null);

  // Redo 1 -> forward to s1
  const r1 = redoHistory(h);
  h = r1.history;
  assert.equal(r1.entry?.label, 'Change Tempo');
  assert.equal(r1.snapshot?.bpm, 128);

  // Redo 2 -> forward to s2
  const r2 = redoHistory(h);
  h = r2.history;
  assert.equal(r2.entry?.label, 'Change Key');
  assert.equal(r2.snapshot?.keyRoot, 'A');
  assert.equal(canRedoHistory(h), false);
});

test('recording a new command after undo truncates the redo future stack', () => {
  const s0 = makeSnapshot({ bpm: 120 });
  const s1 = makeSnapshot({ bpm: 130 });
  const s2 = makeSnapshot({ bpm: 140 });
  const sBranch = makeSnapshot({ bpm: 125 });

  let h = createHistoryState(50);
  h = recordCommand(h, 'Tempo 130', s0, s1, { timestamp: 100 });
  h = recordCommand(h, 'Tempo 140', s1, s2, { timestamp: 200 });

  h = undoHistory(h).history;
  assert.equal(canRedoHistory(h), true);
  assert.equal(getRedoLabel(h), 'Tempo 140');

  h = recordCommand(h, 'Tempo 125', s1, sBranch, { timestamp: 300 });
  assert.equal(canRedoHistory(h), false);
  assert.equal(getRedoLabel(h), null);
  assert.equal(getUndoLabel(h), 'Tempo 125');
  assert.equal(h.past.length, 2);
});

test('continuous gestures sharing a coalesceKey within window merge into one undo step', () => {
  const s0 = makeSnapshot({ bpm: 120 });
  const s1 = makeSnapshot({ bpm: 121 });
  const s2 = makeSnapshot({ bpm: 124 });
  const s3 = makeSnapshot({ bpm: 128 });
  const s4 = makeSnapshot({ bpm: 132 });

  let h = createHistoryState(50);
  h = recordCommand(h, 'Set Tempo', s0, s1, {
    coalesceKey: 'bpm',
    coalesceWindowMs: 500,
    timestamp: 1000,
  });
  h = recordCommand(h, 'Set Tempo', s1, s2, {
    coalesceKey: 'bpm',
    coalesceWindowMs: 500,
    timestamp: 1120,
  });
  h = recordCommand(h, 'Set Tempo', s2, s3, {
    coalesceKey: 'bpm',
    coalesceWindowMs: 500,
    timestamp: 1250,
  });

  // Still only 1 coalesced entry preserving original before=120 and latest after=128
  assert.equal(h.past.length, 1);
  assert.ok(h.past[0].kind === 'session');
  assert.equal(h.past[0].before.bpm, 120);
  assert.equal(h.past[0].after.bpm, 128);

  // Outside the coalesce window creates a second distinct entry
  h = recordCommand(h, 'Set Tempo', s3, s4, {
    coalesceKey: 'bpm',
    coalesceWindowMs: 500,
    timestamp: 2500,
  });
  assert.equal(h.past.length, 2);
  assert.ok(h.past[1].kind === 'session');
  assert.equal(h.past[1].before.bpm, 128);
  assert.equal(h.past[1].after.bpm, 132);
});

test('coalescing back to the initial before snapshot pops the no-op command', () => {
  const s0 = makeSnapshot({ bpm: 120 });
  const s1 = makeSnapshot({ bpm: 126 });

  let h = createHistoryState(50);
  h = recordCommand(h, 'Set Tempo', s0, s1, { coalesceKey: 'bpm', timestamp: 1000 });
  assert.equal(h.past.length, 1);

  h = recordCommand(h, 'Set Tempo', s1, s0, { coalesceKey: 'bpm', timestamp: 1200 });
  assert.equal(h.past.length, 0);
  assert.equal(canUndoHistory(h), false);
});

test('maxEntries enforces bounded history stack size and clearHistory resets stacks', () => {
  let h = createHistoryState(3);
  let prev = makeSnapshot({ bpm: 100 });
  for (let i = 1; i <= 5; i++) {
    const next = makeSnapshot({ bpm: 100 + i });
    h = recordCommand(h, `Step ${i}`, prev, next, { timestamp: i * 1000 });
    prev = next;
  }

  assert.equal(h.past.length, 3);
  assert.deepEqual(
    h.past.map((e) => e.label),
    ['Step 3', 'Step 4', 'Step 5'],
  );

  h = clearHistory(h);
  assert.equal(h.past.length, 0);
  assert.equal(h.future.length, 0);
});

test('beginTransaction and commitTransaction group compound edits into one atomic command', () => {
  const s0 = makeSnapshot({ bpm: 120, keyRoot: 'C' });
  const sFinal = makeSnapshot({ bpm: 142, keyRoot: 'F' });

  let h = createHistoryState(20);
  h = beginTransaction(h, 'Sync Beat Tempo & Key', s0, 100);
  assert.ok(h.activeTransaction);
  h = commitTransaction(h, sFinal, 150);

  assert.equal(h.activeTransaction, null);
  assert.equal(h.past.length, 1);
  assert.equal(h.past[0].label, 'Sync Beat Tempo & Key');
  assert.ok(h.past[0].kind === 'session');
  assert.equal(h.past[0].before.bpm, 120);
  assert.equal(h.past[0].after.bpm, 142);
  assert.equal(h.past[0].after.keyRoot, 'F');
});

test('jumpToHistoryCursor moves directly forward or backward across multiple steps', () => {
  const snaps = [100, 110, 120, 130].map((bpm) => makeSnapshot({ bpm }));
  let h = createHistoryState(20);
  h = recordCommand(h, 'Bpm 110', snaps[0], snaps[1], { timestamp: 100 });
  h = recordCommand(h, 'Bpm 120', snaps[1], snaps[2], { timestamp: 200 });
  h = recordCommand(h, 'Bpm 130', snaps[2], snaps[3], { timestamp: 300 });

  const back = jumpToHistoryCursor(h, 1);
  assert.equal(back.direction, 'undo');
  assert.equal(back.steps, 2);
  assert.equal(back.snapshot?.bpm, 110);
  assert.equal(back.history.past.length, 1);
  assert.equal(back.history.future.length, 2);

  const forward = jumpToHistoryCursor(back.history, 3);
  assert.equal(forward.direction, 'redo');
  assert.equal(forward.steps, 2);
  assert.equal(forward.snapshot?.bpm, 130);
  assert.equal(forward.history.past.length, 3);
  assert.equal(forward.history.future.length, 0);
});

test('reconcileSelectionAfterSnapshot cleans up deleted tracks, regions, and plugin windows', () => {
  const snap = makeSnapshot();
  const firstTrack = snap.tracks[0];
  const firstPlugin = firstTrack.inserts[0];

  const reconciled = reconcileSelectionAfterSnapshot(
    {
      selectedTrackId: 'trk_deleted',
      selectedTrackIds: ['trk_deleted'],
      selectedRegionId: 'reg_deleted',
      selectedRegionIds: ['reg_deleted'],
      openPluginWindows: [
        { trackId: 'trk_deleted', pluginId: 'plg_deleted' },
        ...(firstPlugin ? [{ trackId: firstTrack.id, pluginId: firstPlugin.id }] : []),
      ],
      midiRouting: {
        activeTrackId: 'trk_deleted',
        channelFilter: 0,
        transposeSemitones: 0,
        velocityBias: 0,
        midiThru: true,
        sustainDown: false,
        activeNotes: [],
        lastEvent: null,
      },
    },
    snap,
  );

  assert.equal(reconciled.selectedTrackId, firstTrack.id);
  assert.deepEqual(reconciled.selectedTrackIds, [firstTrack.id]);
  assert.equal(reconciled.openPluginWindows.length, firstPlugin ? 1 : 0);
  assert.ok(snap.tracks.some((t) => t.id === reconciled.midiRouting.activeTrackId));
});

test('lyric entries are time-bounded, capped and never merge through an undo branch', () => {
  let history = recordLyricsEdit(createHistoryState(3), undefined, 'Verse', 1000);
  history = recordLyricsEdit(history, 'Verse', 'Verse 1', 1300);
  assert.equal(history.past.length, 1);
  history = recordLyricsEdit(history, 'Verse 1', 'Chorus', 2500);
  history = recordLyricsEdit(history, 'Chorus', 'Bridge', 3700);
  history = recordLyricsEdit(history, 'Bridge', 'Outro', 4700);
  assert.equal(history.past.length, 3);
  const earlier = undoHistory(history);
  assert.equal(earlier.lyrics?.value, 'Bridge');
  const branch = recordLyricsEdit(earlier.history, 'Bridge', 'Bridge 2', 3740);
  assert.equal(branch.future.length, 0);
  assert.equal(undoHistory(branch).lyrics?.value, 'Bridge');
});

test('history jumps clone at most one session and never mutate an earlier entry', t => {
  let history = createHistoryState(50);
  let snapshot = makeSnapshot({ bpm: 120 });
  for (let i = 1; i <= 12; i++) {
    const next = { ...snapshot, bpm: 120 + i };
    history = recordCommand(history, 'Tempo', snapshot, next);
    snapshot = next;
  }
  history = recordLyricsEdit(history, undefined, 'Chorus');
  const clone = t.mock.method(globalThis, 'structuredClone');
  const first = jumpToHistoryCursor(history, 0);
  assert.equal(first.snapshot?.bpm, 120);
  assert.equal(clone.mock.callCount(), 1);
  const last = jumpToHistoryCursor(first.history, 13);
  assert.equal(last.snapshot?.bpm, 132);
  assert.equal(last.snapshot?.notebook?.lyrics, 'Chorus');
  assert.equal(clone.mock.callCount(), 2);
  const prior = undoHistory(last.history);
  assert.equal(prior.lyrics?.value, undefined);
  assert.equal(clone.mock.callCount(), 2);
  assert.equal(jumpToHistoryCursor(first.history, 12).snapshot?.notebook?.lyrics, undefined);
});
