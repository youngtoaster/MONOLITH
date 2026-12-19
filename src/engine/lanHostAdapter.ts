import type { LanHostAdapter, LanHostPairingAction, LanHostPairingState } from '../components/useLanHostEntry';
import type { LanPairingInterface, LanPairingIssue, LanPairingResult } from '../components/LanPairingDialog';
import { looksLikeLanPairingCode } from '../utils/lanPairingCode';
import {
  LAN_EDIT_KINDS, readLanHostMessage, readLanSessionCommand, type LanCommandKind,
  type LanCommandMessage, type LanHostMessage, type LanSessionAuthority,
} from '../utils/lanSessionProtocol';

const PREFIX = 'plugin:studio-link|';
const MAX_MESSAGE_BYTES = 60 * 1024;
const LOOP_MS = 160;
const WIRE_KINDS: ReadonlySet<LanCommandKind> = new Set(LAN_EDIT_KINDS);
const key = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const obj = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const label = (value: unknown, max: number): value is string => typeof value === 'string' &&
  value.length > 0 && value.length <= max && value.trim() === value && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2060-\u206f]/u.test(value);
const privateIpv4 = (value: unknown): value is string => {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/.test(value)) return false;
  const [a,b,c,d] = value.split('.').map(Number);
  return [a,b,c,d].every(x => x <= 255) && (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
};

function matchesSelectedInterface(code: string, address: string): boolean {
  if (!looksLikeLanPairingCode(code)) return false;
  const [ip, rawPort] = code.split('|')[1].split(':');
  const port = Number(rawPort);
  return ip === address && Number.isInteger(port) && port > 0 && port <= 65535;
}

interface NativeRun {
  runId: string | null;
  generation: number;
  afterSeq: number;
  expiresAt: number;
  approvalSent: boolean;
  requestId: string | null;
  leaseId: string | null;
  authority: Pick<LanSessionAuthority, 'snapshot' | 'execute' | 'stop'> | null;
  publishedRevision: number;
  seenCommands: Set<string>;
  cancelTick: (() => void) | null;
  stopWatching: (() => void) | null;
}
interface HostDependencies {
  invoke(command: string, args?: Record<string, unknown>): Promise<unknown>;
  generation(): number;
  watchGeneration?(callback: () => void): () => void;
  createAuthority(kinds: ReadonlySet<LanCommandKind>): NonNullable<NativeRun['authority']>;
  now?(): number;
  schedule?(callback: () => void, delay: number): () => void;
}
const setup = (interfaces: readonly LanPairingInterface[] = []): LanHostPairingState => ({
  role: 'host', phase: 'setup', interfaces,
});

function interfaces(raw: unknown): LanPairingInterface[] | null {
  if (!Array.isArray(raw) || raw.length > 32) return null;
  const output: LanPairingInterface[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!obj(item) || !key(item.selectionId) || !label(item.label, 128) || !privateIpv4(item.address) ||
        !integer(item.prefix) || item.prefix < 16 || item.prefix > 30 || seen.has(item.selectionId)) return null;
    seen.add(item.selectionId);
    output.push({ id: item.selectionId, label: item.label, address: item.address });
  }
  return output;
}

type Phase = 'starting' | 'waiting-for-guest' | 'awaiting-approval' | 'paired' | 'stopped';
type NativeEvent =
  | { type: 'host-ready' | 'paired'; seq: number }
  | { type: 'pair-request'; seq: number; peerId: string; deviceName: string }
  | { type: 'payload'; seq: number; payload: unknown };
interface Batch {
  phase: Phase;
  events: NativeEvent[];
  nextSeq: number;
  terminal: unknown;
  mustReset: boolean;
  leaseId: string | null;
}
function batch(raw: unknown, run: NativeRun): Batch | null {
  if (!obj(raw) || raw.runId !== run.runId ||
      (raw.phase !== 'starting' && raw.phase !== 'waiting-for-guest' &&
       raw.phase !== 'awaiting-approval' && raw.phase !== 'paired' && raw.phase !== 'stopped') ||
      !Array.isArray(raw.events) || raw.events.length > 12 || !integer(raw.nextSeq) || raw.nextSeq < run.afterSeq ||
      typeof raw.mustReset !== 'boolean' || (raw.terminal !== null && typeof raw.terminal !== 'string') ||
      (raw.leaseId !== null && !key(raw.leaseId))) return null;
  // Native may omit already-consumed approval events, but sequence gaps must
  // stay forward, within this returned cursor, and bounded by its run journal.
  if (raw.nextSeq - run.afterSeq > 64 && !raw.mustReset) return null;
  let seq = run.afterSeq;
  const events: NativeEvent[] = [];
  for (const event of raw.events) {
    if (!obj(event) || !integer(event.seq) || event.seq <= seq || event.seq > raw.nextSeq) return null;
    seq = event.seq;
    if (event.type === 'host-ready' || event.type === 'paired') events.push({ type: event.type, seq });
    else if (event.type === 'pair-request' && key(event.peerId) && label(event.deviceName, 64) &&
      new TextEncoder().encode(event.deviceName).length <= 64) {
      events.push({ type: event.type, seq, peerId: event.peerId, deviceName: event.deviceName });
    } else if (event.type === 'payload') events.push({ type: event.type, seq, payload: event.payload });
    else return null;
  }
  return { phase: raw.phase, events, nextSeq: raw.nextSeq, terminal: raw.terminal,
    mustReset: raw.mustReset, leaseId: raw.leaseId };
}

export function createLanHostAdapter(dep: HostDependencies): LanHostAdapter & { shutdown(): void } {
  let state = setup();
  let active: NativeRun | null = null;
  let visible = false;
  let disposed = false;
  let version = 0;
  let refresh = false;
  let startPending = false;
  let stopping = false;
  const watchers = new Set<() => void>();
  const now = dep.now ?? Date.now;
  const schedule = dep.schedule ?? ((callback, delay) => {
    const timer = setTimeout(callback, delay);
    return () => clearTimeout(timer);
  });
  const set = (next: LanHostPairingState) => {
    state = next;
    for (const watcher of watchers) watcher();
  };
  const invoke = (name: string, args?: Record<string, unknown>) => dep.invoke(PREFIX + name, args);
  const current = (run: NativeRun) => !disposed && active === run && dep.generation() === run.generation;
  const safeStop = async (runId: string) => {
    // Rust also revokes the lease independently on transport/app/owner failure.
    // Never retry an ambiguous Windows stop by sending another command.
    try { await invoke('lan_stop', { runId }); } catch { /* no raw native errors displayed */ }
  };
  const end = async (issue?: LanPairingIssue) => {
    const run = active;
    active = null;
    version += 1;
    if (run) {
      run.cancelTick?.();
      run.stopWatching?.();
      run.authority?.stop();
      run.authority = null;
      run.leaseId = null;
    }
    const awaitingNative = !!run?.runId;
    if (awaitingNative) stopping = true;
    set(issue ? { role: 'host', phase: 'error', issue } : setup());
    if (run?.runId) {
      try { await safeStop(run.runId); } finally { stopping = false; }
    }
    if (!issue && visible) void load();
  };
  async function load() {
    if (disposed || !visible || active || refresh || stopping || startPending) return;
    refresh = true;
    const own = ++version;
    try {
      // Absolutely no plugin command before the separate app-level release
      // capability grants one explicit local panel opening.
      const allowed = await dep.invoke('get_lan_native_capability');
      if (disposed || !visible || own !== version || active) return;
      if (allowed !== true) { set({ role: 'host', phase: 'unavailable' }); return; }
      const result = interfaces(await invoke('lan_list_private_interfaces'));
      if (disposed || !visible || own !== version || active) return;
      set(result ? setup(result) : { role: 'host', phase: 'error', issue: 'failed' });
    } catch {
      if (!disposed && visible && own === version && !active) set({ role: 'host', phase: 'error', issue: 'failed' });
    } finally {
      refresh = false;
      if (!disposed && visible && own !== version && !active && state.phase === 'setup' &&
          state.interfaces.length === 0) void load();
    }
  }
  function next(run: NativeRun) {
    if (active === run) run.cancelTick = schedule(() => {
      run.cancelTick = null;
      void poll(run);
    }, LOOP_MS);
  }
  async function send(run: NativeRun, payload: LanHostMessage): Promise<boolean> {
    if (!current(run) || !run.runId || !run.leaseId || !run.authority) return false;
    const verified = readLanHostMessage(payload);
    if (!verified || (verified.type === 'session' && verified.session.capabilities.some(k => !WIRE_KINDS.has(k))) ||
        new TextEncoder().encode(JSON.stringify(verified)).length > MAX_MESSAGE_BYTES) {
      throw new Error('Unsupported Studio Link projection.');
    }
    await invoke('lan_send', { runId: run.runId, leaseId: run.leaseId, payload: verified });
    return current(run);
  }
  async function poll(run: NativeRun) {
    if (active !== run || !run.runId) return;
    const replaced = () => !current(run);
    try {
      if (replaced()) { await end('failed'); return; }
      if (!run.leaseId && now() >= run.expiresAt) { await end('expired'); return; }
      const data = await invoke('lan_poll', { runId: run.runId, afterSeq: run.afterSeq });
      if (active !== run) return;
      if (replaced()) { await end('failed'); return; }
      const response = batch(data, run);
      if (!response) { await end('failed'); return; }
      if (response.mustReset || response.terminal !== null || response.phase === 'stopped') {
        await end(response.terminal === 'timed-out' ? 'expired' :
          response.terminal === 'link-closed' ? 'network-loss' : 'failed');
        return;
      }
      run.afterSeq = response.nextSeq;
      const paired = response.phase === 'paired';
      const signals = response.events.filter(event => event.type === 'paired');
      if (paired && (!run.approvalSent || !response.leaseId ||
          (run.leaseId ? run.leaseId !== response.leaseId || signals.length > 0 : signals.length !== 1))) {
        await end('failed'); return;
      }
      if (!paired && (response.leaseId || run.leaseId || signals.length > 0)) { await end('failed'); return; }
      // Validate phase-sensitive events before applying any command in this
      // batch; no command from a malformed or pending batch can mutate state.
      let sawPair = !!run.leaseId;
      let requests = 0;
      const actions: LanCommandMessage[] = [];
      for (const event of response.events) {
        if (event.type === 'paired') sawPair = true;
        if (event.type === 'pair-request') {
          if (paired || response.phase !== 'awaiting-approval' || ++requests !== 1 || run.approvalSent ||
              (run.requestId && run.requestId !== event.peerId)) throw new Error('Unexpected Studio Link approval.');
        }
        if (event.type === 'payload') {
          const command = paired && sawPair && readLanSessionCommand(event.payload);
          if (!command || !WIRE_KINDS.has(command.command.kind)) throw new Error('Unsupported Studio Link command.');
          actions.push(command);
        }
      }
      // Only build the authority when the current native run reports the exact
      // approved lease. The earlier UI click alone never grants session data.
      if (paired && !run.leaseId) {
        run.leaseId = response.leaseId;
        run.requestId = null;
        run.authority = dep.createAuthority(WIRE_KINDS);
        set({ role: 'host', phase: 'connected' });
      } else {
        const request = response.events.find(event => event.type === 'pair-request');
        if (request?.type === 'pair-request') {
          run.requestId = request.peerId;
          set({ role: 'host', phase: 'approval', requestId: request.peerId, deviceName: request.deviceName });
        }
      }
      const authority = run.authority;
      if (!authority) return;
      const initial = authority.snapshot();
      if (!initial || actions.some(command => command.sessionId !== initial.sessionId)) { await end('failed'); return; }
      if (run.publishedRevision !== initial.revision) {
        if (!await send(run, initial)) return;
        run.publishedRevision = initial.revision;
      }
      // The guest waits for each authoritative reply. Any additional queued
      // same-page gesture is refused, never applied as a command queue.
      for (const [index, command] of actions.entries()) {
        if (!current(run)) return;
        const fresh = !run.seenCommands.has(command.commandId);
        if (fresh && run.seenCommands.size >= 4096) { await end('failed'); return; }
        run.seenCommands.add(command.commandId);
        const outcome = index === 0 && fresh ? await authority.execute(command) : {
          result: { version: 1 as const, type: 'result' as const, sessionId: initial.sessionId,
            revision: run.publishedRevision, commandId: command.commandId, status: 'rejected' as const },
          snapshot: authority.snapshot(),
        };
        if (!current(run)) return;
        if (!outcome?.snapshot) { await end('failed'); return; }
        // New projection first ensures a result can never point at a future
        // revision the companion has not yet been sent.
        if (run.publishedRevision !== outcome.snapshot.revision) {
          if (!await send(run, outcome.snapshot)) return;
          run.publishedRevision = outcome.snapshot.revision;
        }
        if (!await send(run, outcome.result)) return;
      }
    } catch {
      if (active === run) await end('failed');
    } finally {
      if (active === run && !current(run)) await end('failed');
      else if (active === run) next(run);
    }
  }
  async function pairingAction(action: LanHostPairingAction): Promise<LanPairingResult> {
    if (disposed || !visible) return 'failed';
    if (action.kind === 'stop') {
      if (!active) return 'failed';
      await end();
      return 'ok';
    }
    if (action.kind === 'reset') {
      if (active || state.phase !== 'error' || refresh || startPending || stopping) return 'failed';
      set(setup());
      await load();
      return 'ok';
    }
    if (action.kind === 'start') {
      if (active || startPending || stopping || refresh || state.phase !== 'setup') return 'failed';
      const selected = state.interfaces.find(item => item.id === action.interfaceId);
      if (!selected) return 'failed';
      const run: NativeRun = {
        runId: null, generation: dep.generation(), afterSeq: 0, expiresAt: 0,
        approvalSent: false, requestId: null, leaseId: null, authority: null, publishedRevision: 0,
        seenCommands: new Set(), cancelTick: null, stopWatching: null,
      };
      active = run;
      startPending = true;
      run.stopWatching = dep.watchGeneration?.(() => {
        if (active === run && !current(run)) void end('failed');
      }) ?? null;
      set({ role: 'host', phase: 'connecting' });
      try {
        if (!current(run)) return 'failed';
        const start = await invoke('lan_start_host', { selectionId: action.interfaceId });
        if (obj(start) && key(start.runId)) run.runId = start.runId;
        if (!current(run)) {
          if (active === run) await end('failed');
          else if (run.runId) await safeStop(run.runId);
          return 'failed';
        }
        if (!run.runId || !obj(start) || typeof start.pairingCode !== 'string' || !matchesSelectedInterface(start.pairingCode, selected.address) ||
            !integer(start.expiresInSeconds) || start.expiresInSeconds < 1 || start.expiresInSeconds > 90) {
          await end('failed'); return 'failed';
        }
        run.expiresAt = now() + start.expiresInSeconds * 1000;
        set({ role: 'host', phase: 'offering', code: start.pairingCode, expiresAt: run.expiresAt });
        next(run);
        return 'ok';
      } catch {
        if (active === run) await end('failed');
        return 'failed';
      } finally {
        startPending = false;
        if (visible && !disposed && !active && state.phase === 'setup') void load();
      }
    }
    if (action.kind !== 'decide') return 'failed';
    const run = active;
    if (!run || !current(run) || !run.runId || !run.requestId || run.approvalSent ||
        state.phase !== 'approval' || action.requestId !== run.requestId) return 'failed';
    if (now() >= run.expiresAt) { await end('expired'); return 'expired'; }
    if (!action.approved) { await end('declined'); return 'declined'; }
    run.approvalSent = true;
    const requestId = run.requestId;
    run.requestId = null;
    set({ role: 'host', phase: 'connecting' });
    try {
      await invoke('lan_approve_peer', { runId: run.runId, peerId: requestId });
      return current(run) ? 'ok' : 'failed';
    } catch {
      if (active === run) await end('failed');
      return 'failed';
    }
  }
  return {
    getState: () => state,
    subscribe(listener) { watchers.add(listener); return () => { watchers.delete(listener); }; },
    open() { visible = true; void load(); },
    close() { visible = false; void end(); },
    pairingAction,
    shutdown() {
      if (disposed) return;
      disposed = true;
      visible = false;
      watchers.clear();
      void end();
    },
  };
}
