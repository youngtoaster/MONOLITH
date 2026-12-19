import { LanCompanionLink, type ApprovedLanChannel } from '../engine/lanCompanionLink';
import type { LanPairingIssue } from '../components/LanPairingDialog';
import { looksLikeLanPairingCode } from '../utils/lanPairingCode';
import type { MonoLinkAdapter, MonoLinkState } from './contract';

const NATIVE = 'plugin:studio-link|';
const opaque = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const phaseSet = new Set(['starting', 'awaiting-approval', 'paired', 'stopped']);
type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;
type Options = { rpcMs?: number; pollMs?: number; pairingMs?: number };
export type NativeMonoLinkAdapter = MonoLinkAdapter & { suspend(): void; dispose(): void };
type Attempt = {
  runId?: string; leaseId?: string; channel?: ApprovedLanChannel; seq: number;
  sawWaiting: boolean; stopped: boolean; pollTimer?: ReturnType<typeof setTimeout>;
  deadline?: ReturnType<typeof setTimeout>; link: LanCompanionLink;
};
type Event = { seq: number; type: 'waiting-for-approval' | 'paired' | 'payload'; payload?: unknown };
type Batch = {
  phase: string; events: Event[]; nextSeq: number; leaseId: string | null;
  terminal: string | null; mustReset: boolean;
};

function batchFor(raw: unknown, runId: string, after: number): Batch | null {
  const p = record(raw);
  if (!p || p.runId !== runId || typeof p.phase !== 'string' || !phaseSet.has(p.phase) ||
      !Array.isArray(p.events) || p.events.length > 12 || !Number.isSafeInteger(p.nextSeq) ||
      (p.nextSeq as number) < after || typeof p.mustReset !== 'boolean' ||
      !(p.terminal === null || (typeof p.terminal === 'string' && p.terminal.length <= 32)) ||
      !(p.leaseId === null || opaque(p.leaseId))) return null;
  if (p.mustReset || p.terminal !== null || p.phase === 'stopped') {
    if (p.events.length || p.leaseId !== null) return null;
    return { phase:p.phase, nextSeq:p.nextSeq as number, events:[], leaseId:null,
      terminal:p.terminal, mustReset:true };
  }
  if ((p.phase === 'paired') !== (p.leaseId !== null)) return null;
  const events: Event[] = [];
  for (const event of p.events) {
    const e = record(event);
    const seq = after + events.length + 1;
    if (!e || e.seq !== seq ||
        (e.type !== 'waiting-for-approval' && e.type !== 'paired' && e.type !== 'payload')) return null;
    const keys = Object.keys(e);
    if (e.type === 'payload' ? keys.length !== 3 || !keys.includes('payload') : keys.length !== 2) return null;
    events.push(e.type === 'payload' ? { seq, type:e.type, payload:e.payload } : { seq, type:e.type });
  }
  if (p.nextSeq !== after + events.length) return null;
  return { phase:p.phase, events, nextSeq:p.nextSeq, leaseId:p.leaseId,
    terminal:p.terminal, mustReset:false };
}

function bounded<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Native Studio Link response timed out')), ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

const initial = (): MonoLinkState => ({
  pairing: { role:'guest', phase:'setup' }, companion: { status:'unpaired' },
});

export async function probeMonoLinkGuest(invoke: Invoke, options: Options = {}): Promise<NativeMonoLinkAdapter | undefined> {
  const rpcMs = options.rpcMs ?? 2_500;
  const pollMs = options.pollMs ?? 100;
  const pairingMs = options.pairingMs ?? 45_000;
  const call = (name: string, args?: Record<string, unknown>) =>
    Promise.resolve().then(() => invoke(NATIVE + name, args));
  // A failed/missing/disabled native plugin is the unsupported state, not
  // permission to find a service, guess an endpoint or try another transport.
  if (await bounded(call('get_lan_native_capability'), rpcMs).catch(() => false) !== true) return undefined;

  const listeners = new Set<() => void>();
  let state = initial();
  let active: Attempt | null = null;
  let disposed = false;
  const current = (attempt: Attempt) => !disposed && active === attempt;
  const callActive = (attempt: Attempt, name: string, args: Record<string, unknown>) =>
    Promise.resolve().then(() => {
      if (!current(attempt)) throw new Error('Studio Link attempt closed');
      return invoke(NATIVE + name, args);
    });
  const publish = (next: MonoLinkState) => {
    if (disposed) return;
    state = next;
    for (const listener of listeners) listener();
  };
  const stopNative = (attempt: Attempt) => {
    const runId = attempt.runId;
    if (!runId || attempt.stopped) return;
    attempt.stopped = true;
    void bounded(call('lan_stop', { runId }), rpcMs).catch(() => {});
  };
  const end = (attempt: Attempt, issue?: LanPairingIssue) => {
    if (active !== attempt) return;
    active = null;
    clearTimeout(attempt.deadline);
    clearTimeout(attempt.pollTimer);
    attempt.link.disconnect();
    stopNative(attempt);
    publish(issue ? { pairing:{role:'guest',phase:'error',issue}, companion:{status:'error'} } : initial());
  };
  const poll = async (attempt: Attempt) => {
    if (!current(attempt) || !attempt.runId) return;
    const runId = attempt.runId;
    try {
      const raw = await bounded(callActive(attempt, 'lan_poll', { runId, afterSeq:attempt.seq }), rpcMs);
      if (!current(attempt)) return;
      const batch = batchFor(raw, runId, attempt.seq);
      if (!batch) { end(attempt, 'failed'); return; }
      if (batch.mustReset) { end(attempt, batch.terminal === 'timed-out' ? 'expired' : 'network-loss'); return; }
      if (attempt.leaseId && batch.leaseId !== attempt.leaseId) { end(attempt, 'network-loss'); return; }
      for (const event of batch.events) {
        if (!current(attempt)) return;
        if (event.type === 'waiting-for-approval') {
          if (attempt.sawWaiting || attempt.channel) { end(attempt, 'failed'); return; }
          attempt.sawWaiting = true;
          publish({ pairing:{role:'guest',phase:'waiting-approval'}, companion:{status:'pairing'} });
        } else if (event.type === 'paired') {
          const leaseId = batch.leaseId;
          if (!attempt.sawWaiting || attempt.channel || !leaseId) { end(attempt, 'failed'); return; }
          const channel: ApprovedLanChannel = {
            send: async payload => {
              if (!current(attempt) || attempt.channel !== channel || attempt.leaseId !== leaseId) {
                throw new Error('Studio Link lease was closed');
              }
              await bounded(callActive(attempt, 'lan_send', { runId, leaseId, payload }), rpcMs);
            },
            disconnect: async () => { stopNative(attempt); },
          };
          attempt.channel = channel;
          attempt.leaseId = leaseId;
          if (!attempt.link.attachApproved(channel)) { end(attempt, 'failed'); return; }
        } else {
          if (!attempt.channel) { end(attempt, 'failed'); return; }
          attempt.link.accept(attempt.channel, event.payload);
        }
      }
      if (!current(attempt)) return;
      // A returned lease itself never admits payloads: a matching Paired event
      // must be delivered. It may be on the next bounded page.
      attempt.seq = batch.nextSeq;
      attempt.pollTimer = setTimeout(() => { void poll(attempt); }, pollMs);
    } catch {
      if (current(attempt)) end(attempt, 'network-loss');
    }
  };

  const adapter: NativeMonoLinkAdapter = {
    getState: () => state,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async pairingAction(action) {
      if (disposed) return 'failed';
      if (action.kind === 'request-permission') return 'permission';
      if (action.kind !== 'join') {
        if (active) end(active);
        else publish(initial());
        return 'ok';
      }
      if (active || !looksLikeLanPairingCode(action.code)) return 'failed';
      const attempt: Attempt = { seq:0, sawWaiting:false, stopped:false,
        link: new LanCompanionLink(companion => {
          if (!current(attempt)) return;
          if (companion.status === 'error') { end(attempt, 'failed'); return; }
          const snapshot = companion.snapshot;
          if (companion.status === 'paired' && snapshot) {
            clearTimeout(attempt.deadline);
            publish({ pairing:{role:'guest',phase:'connected'}, companion:{status:'paired',
              sessionId:snapshot.sessionId,revision:snapshot.revision,session:snapshot.session} });
          }
        }),
      };
      active = attempt;
      publish({ pairing:{role:'guest',phase:'connecting'}, companion:{status:'pairing'} });
      if (!current(attempt)) return 'failed';
      attempt.deadline = setTimeout(() => end(attempt, 'expired'), pairingMs);
      // The private code is only used as this one native RPC input. It never
      // enters state, a URL, telemetry, storage, an event or a retry.
      const work = callActive(attempt, 'lan_connect', { pairingCode:action.code, deviceName:'MONOLINK' }).then(raw => {
        const reply = record(raw);
        if (!reply || !opaque(reply.runId)) throw new Error('Invalid native run');
        attempt.runId = reply.runId;
        if (!current(attempt) || Object.keys(reply).length !== 1) stopNative(attempt);
        if (Object.keys(reply).length !== 1) throw new Error('Invalid native run');
      });
      try {
        await bounded(work, rpcMs);
        if (!current(attempt)) return 'failed';
        void poll(attempt);
        return 'ok';
      } catch {
        if (current(attempt)) end(attempt, 'failed');
        return 'failed';
      }
    },
    submit(request) { return active?.link.submit(request) ?? Promise.resolve('rejected'); },
    suspend() { if (active) end(active); },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (active) end(active);
      listeners.clear();
    },
  };
  return adapter;
}
