export type NearbyCandidate = { candidateId: string; label: string; expiresAt: number };
export type NearbyState = { phase: 'idle' | 'none' | 'searching' | 'permission' | 'interrupted' | 'error' }
  | { phase: 'results'; candidates: readonly NearbyCandidate[] };
export interface NearbyListing {
  getState(): NearbyState;
  subscribe(listener: () => void): () => void;
  search(): Promise<void>;
  stop(): Promise<void>;
}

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
  phase: 'scanning' | 'stopped' | 'finished' | 'permission' | 'unavailable';
  candidates: readonly NearbyCandidate[];
};

function exactly(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every(k => Object.prototype.hasOwnProperty.call(value, k));
}

function readFrame(raw: unknown, scanId: string, receivedAt: number, elapsed: number): Sample | undefined {
  if (!exactly(raw, ['scanId', 'phase', 'rows']) || raw.scanId !== scanId || !Array.isArray(raw.rows) ||
      raw.rows.length > 8 || (raw.phase !== 'scanning' && raw.phase !== 'stopped' &&
       raw.phase !== 'finished' && raw.phase !== 'permission' && raw.phase !== 'unavailable') ||
      (raw.phase !== 'scanning' && raw.rows.length !== 0) ||
      !Number.isFinite(receivedAt) || !Number.isFinite(elapsed) || elapsed < 0) return;
  const candidates: NearbyCandidate[] = [];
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

export async function probeNearbyListing(invoke: Invoke, timers: Timers = {}): Promise<NearbyListing | undefined> {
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
  let state: NearbyState = { phase: 'idle' };
  const listeners = new Set<() => void>();
  type Run = { id: string; deadline: number; cancel?: () => void };
  let active: Run | undefined;
  // No new scan races a stop that is still clearing native state.
  let stopping: Promise<unknown> | undefined;

  const publish = (next: NearbyState) => {
    state = next;
    for (const listener of listeners) listener();
  };

  function close(next: NearbyState): Promise<void> {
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
    if (mono() >= run.deadline) { await close({ phase: 'none' }).catch(() => {}); return; }
    try {
      const start = mono();
      const raw = await call(command, { scanId: run.id });
      if (active !== run) return;
      const frame = readFrame(raw, run.id, wall(), mono() - start);
      if (!frame) throw new Error('Invalid nearby frame.');
      if (frame.phase === 'finished') { await close({ phase: 'none' }); return; }
      if (frame.phase === 'stopped') { await close({ phase: 'interrupted' }); return; }
      if (frame.phase === 'permission') { await close({ phase: 'permission' }); return; }
      if (frame.phase === 'unavailable') { await close({ phase: 'error' }); return; }
      publish(frame.candidates.length ? { phase: 'results', candidates: frame.candidates }
        : { phase: 'searching' });
      if (active === run) run.cancel = schedule(() => void read(run, 'nearby_poll'), 350);
    } catch {
      if (active === run) await close({ phase: 'error' }).catch(() => {});
    }
  }

  return {
    getState: () => state,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async search() {
      if (active || stopping) return;
      const scanId = id();
      if (!ID.test(scanId)) { publish({ phase: 'error' }); return; }
      const run: Run = { id: scanId, deadline: mono() + SEARCH_MS };
      active = run;
      publish({ phase: 'searching' });
      await read(run, 'nearby_start');
    },
    stop: () => close({ phase: 'idle' }),
  };
}
