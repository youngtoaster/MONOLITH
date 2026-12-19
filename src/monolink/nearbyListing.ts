import type { StudioCandidate, StudioDiscoveryAdapter, StudioDiscoveryState } from './contract';

type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;
const PLUGIN = 'plugin:studio-nearby|';
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LABEL = /^MONOLITH Studio [A-Z0-9]{6,8}$/;
const MAX_TTL_MS = 12_000;
const SEARCH_MS = 21_000;

type Timers = {
  wall?: () => number;
  mono?: () => number;
  id?: () => string;
  schedule?: (action: () => void, delay: number) => () => void;
};

type Sample = {
  phase: 'scanning' | 'stopped' | 'permission' | 'unavailable';
  candidates: readonly StudioCandidate[];
};

function exactly(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every(k => Object.prototype.hasOwnProperty.call(value, k));
}

function readFrame(raw: unknown, scanId: string, receivedAt: number, elapsed: number): Sample | undefined {
  if (!exactly(raw, ['scanId', 'phase', 'rows']) || raw.scanId !== scanId || !Array.isArray(raw.rows) ||
      raw.rows.length > 8 || (raw.phase !== 'scanning' && raw.phase !== 'stopped' &&
       raw.phase !== 'permission' && raw.phase !== 'unavailable') ||
      (raw.phase !== 'scanning' && raw.rows.length !== 0) ||
      !Number.isFinite(receivedAt) || !Number.isFinite(elapsed) || elapsed < 0) return;
  const candidates: StudioCandidate[] = [];
  const ids = new Set<string>();
  for (const row of raw.rows) {
    if (!exactly(row, ['candidateId', 'label', 'ttlMs']) || typeof row.candidateId !== 'string' ||
        !ID.test(row.candidateId) || ids.has(row.candidateId) || typeof row.label !== 'string' ||
        !LABEL.test(row.label) || typeof row.ttlMs !== 'number' || !Number.isSafeInteger(row.ttlMs) ||
        row.ttlMs < 1 || row.ttlMs > MAX_TTL_MS) return;
    ids.add(row.candidateId);
    // Native TTL is relative to its monotonic clock, not Date.now(). Deduct the
    // whole IPC elapsed time conservatively before publishing a Unix deadline.
    const remaining = row.ttlMs - Math.ceil(elapsed);
    if (remaining > 0) candidates.push({
      candidateId: row.candidateId,
      label: row.label,
      expiresAt: receivedAt + remaining,
    });
  }
  return { phase: raw.phase, candidates };
}

export async function probeNearbyListing(invoke: Invoke, timers: Timers = {}): Promise<StudioDiscoveryAdapter | undefined> {
  const call = (command: string, args?: Record<string, unknown>) =>
    Promise.resolve().then(() => invoke(PLUGIN + command, args));
  if (await call('nearby_capability').catch(() => false) !== true) return;

  const wall = timers.wall ?? Date.now;
  const mono = timers.mono ?? (() => performance.now());
  const id = timers.id ?? (() => crypto.randomUUID());
  const schedule = timers.schedule ?? ((action, delay) => {
    const timer = setTimeout(action, delay);
    return () => clearTimeout(timer);
  });
  const base = { trusted: [] as const, autoReconnect: false } as const;
  let state: StudioDiscoveryState = { ...base, phase: 'idle' };
  const listeners = new Set<() => void>();
  type Run = { id: string; deadline: number; cancel?: () => void };
  let active: Run | undefined;
  // No new scan races a stop that is still clearing native state.
  let stopping: Promise<unknown> | undefined;

  const publish = (next: StudioDiscoveryState) => {
    state = next;
    for (const listener of listeners) listener();
  };

  function close(next: StudioDiscoveryState): Promise<void> {
    const run = active;
    active = undefined;
    run?.cancel?.();
    publish(next);
    if (!run) return stopping?.then(() => undefined) ?? Promise.resolve();
    const work = call('nearby_stop', { scanId: run.id });
    stopping = work;
    return work.finally(() => { if (stopping === work) stopping = undefined; }).then(() => undefined);
  }

  async function read(run: Run, command: 'nearby_start' | 'nearby_poll'): Promise<void> {
    if (active !== run) return;
    if (mono() >= run.deadline) { await close({ ...base, phase: 'none' }).catch(() => {}); return; }
    try {
      const start = mono();
      const raw = await call(command, { scanId: run.id });
      if (active !== run) return;
      const frame = readFrame(raw, run.id, wall(), mono() - start);
      if (!frame) throw new Error('Invalid nearby frame.');
      if (frame.phase === 'stopped') { await close({ ...base, phase: 'none' }); return; }
      if (frame.phase === 'permission') { await close({ ...base, phase: 'permission' }); return; }
      if (frame.phase === 'unavailable') { await close({ ...base, phase: 'error' }); return; }
      publish(frame.candidates.length ? { ...base, phase: 'results', candidates: frame.candidates }
        : { ...base, phase: 'searching' });
      if (active === run) run.cancel = schedule(() => void read(run, 'nearby_poll'), 350);
    } catch {
      if (active === run) await close({ ...base, phase: 'error' }).catch(() => {});
    }
  }

  const noEnrollment = async (): Promise<never> => { throw new Error('Nearby listing test only. Use a code to pair.'); };
  return {
    listingOnly: true,
    getState: () => state,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async search() {
      if (active || stopping) return;
      const scanId = id();
      if (!ID.test(scanId)) { publish({ ...base, phase: 'error' }); return; }
      const run: Run = { id: scanId, deadline: mono() + SEARCH_MS };
      active = run;
      publish({ ...base, phase: 'searching' });
      await read(run, 'nearby_start');
    },
    stop: () => close({ ...base, phase: 'idle' }),
    select: noEnrollment,
    approve: noEnrollment,
    cancel: noEnrollment,
    forget: noEnrollment,
    setAutoReconnect: async enabled => { if (enabled) await noEnrollment(); },
  };
}
