/** A LAN companion grants only these five explicit, absolute operations. */
export const LAN_EDIT_KINDS = ['select-track', 'set-tempo', 'set-track-mute', 'set-track-solo', 'set-track-volume'] as const;
export const LAN_COMMAND_KINDS = [...LAN_EDIT_KINDS, 'play', 'pause', 'stop', 'seek'] as const;
export const LAN_MAX_SEEK_BEAT = 1_000_000;
export type LanCommandKind = typeof LAN_COMMAND_KINDS[number];
export type LanCommand =
  | { kind: 'select-track'; trackId: string }
  | { kind: 'set-tempo'; bpm: number }
  | { kind: 'set-track-mute' | 'set-track-solo'; trackId: string; value: boolean }
  | { kind: 'set-track-volume'; trackId: string; db: number }
  | { kind: 'play' | 'pause' | 'stop' }
  | { kind: 'seek'; beat: number };
type TrackKind = 'audio' | 'midi' | 'aux' | 'vca' | 'master';
type RegionKind = 'audio' | 'midi';
export interface LanTrack {
  id: string; name: string; kind: TrackKind; color: string; mute: boolean; solo: boolean; faderDb: number;
}
export interface LanRegion {
  id: string; trackId: string; name: string; kind: RegionKind; color: string; startBeat: number; durationBeats: number;
}
export interface LanSessionProjection {
  title: string; bpm: number; timeSigNum: number; timeSigDen: number; totalBars: number; playing: boolean;
  selectedTrackId: string | null; tracks: LanTrack[]; regions: LanRegion[]; writable: boolean; truncated: boolean; capabilities: LanCommandKind[];
}
export interface LanSessionMessage { version: 1; type: 'session'; sessionId: string; revision: number; session: LanSessionProjection; }
export interface LanCommandMessage { version: 1; type: 'command'; sessionId: string; revision: number; commandId: string; command: LanCommand; }
export interface LanResultMessage { version: 1; type: 'result'; sessionId: string; revision: number; commandId: string; status: 'applied' | 'stale' | 'rejected'; }
export type LanHostMessage = LanSessionMessage | LanResultMessage;
const MAX_TRACKS = 64;
const MAX_REGIONS = 128;
const MAX_ALIASES = 4096;
const MAX_COMMANDS = 4096;
const MAX_BEAT = LAN_MAX_SEEK_BEAT;
const label = (v: unknown, fallback: string) =>
  typeof v !== 'string' || /[\\/:\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f]/u.test(v)
    ? fallback : v.trim().slice(0, 48) || fallback;
const color = (v: unknown) => typeof v === 'string' && v.length === 7 && /^#[0-9a-f]{6}$/i.test(v) ? v : '#697588';
const trackKind = (v: unknown): v is TrackKind => ['audio', 'midi', 'aux', 'vca', 'master'].some(kind => kind === v);
const regionKind = (v: unknown): v is RegionKind => v === 'audio' || v === 'midi';
const within = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
const integer = (v: unknown, lo: number, hi: number): v is number =>
  within(v, lo, hi) && Number.isSafeInteger(v);
const normalized = (v: unknown, lo: number, hi: number, fallback: number) =>
  within(v, lo, hi) ? v : fallback;
function object(v: unknown): Record<string, unknown> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null ? v as Record<string, unknown> : null;
}
function keys(v: Record<string, unknown>, names: string[]): boolean {
  return Object.keys(v).length === names.length && names.every(k => Object.prototype.hasOwnProperty.call(v, k));
}
const id = (v: unknown): v is string =>
  typeof v === 'string' && v.length >= 1 && v.length <= 64 && !/[^A-Za-z0-9_-]/.test(v);
const trackId = (v: unknown): v is string => id(v) && /^t[1-9][0-9]{0,3}$/.test(v);
const regionId = (v: unknown): v is string => id(v) && /^r[1-9][0-9]{0,3}$/.test(v);

export function readLanSessionCommand(raw: unknown): LanCommandMessage | null {
  const m = object(raw);
  if (!m || !keys(m, ['version', 'type', 'sessionId', 'revision', 'commandId', 'command']) ||
      m.version !== 1 || m.type !== 'command' || !id(m.sessionId) || !id(m.commandId) ||
      !integer(m.revision, 1, Number.MAX_SAFE_INTEGER)) return null;
  const c = object(m.command);
  if (!c) return null;
  let command: LanCommand | null = null;
  if (c.kind === 'select-track' && keys(c, ['kind', 'trackId']) && trackId(c.trackId)) {
    command = { kind: c.kind, trackId: c.trackId };
  } else if (c.kind === 'set-tempo' && keys(c, ['kind', 'bpm']) && within(c.bpm, 40, 260)) {
    command = { kind: c.kind, bpm: Math.round(c.bpm * 10) / 10 };
  } else if ((c.kind === 'set-track-mute' || c.kind === 'set-track-solo') && keys(c, ['kind', 'trackId', 'value']) &&
      trackId(c.trackId) && typeof c.value === 'boolean') {
    command = { kind: c.kind, trackId: c.trackId, value: c.value };
  } else if (c.kind === 'set-track-volume' && keys(c, ['kind', 'trackId', 'db']) && trackId(c.trackId) && within(c.db, -72, 6)) {
    command = { kind: c.kind, trackId: c.trackId, db: Math.round(c.db * 10) / 10 };
  }
  if ((c.kind === 'play' || c.kind === 'pause' || c.kind === 'stop') && keys(c, ['kind'])) {
    command = { kind: c.kind };
  } else if (c.kind === 'seek' && keys(c, ['kind', 'beat']) && within(c.beat, 0, LAN_MAX_SEEK_BEAT)) {
    command = { kind: c.kind, beat: c.beat };
  }
  return command ? { version: 1, type: 'command', sessionId: m.sessionId, revision: m.revision, commandId: m.commandId, command } : null;
}

interface TrackSource extends Omit<LanTrack, 'id'> { id: string; }
interface RegionSource extends Omit<LanRegion, 'id'> { id: string; }
export interface LanSessionSource {
  /** Host-only identity: pinned for the full pairing and never serialized. */
  generation: number;
  title: string; bpm: number; timeSigNum: number; timeSigDen: number; totalBars: number; playing: boolean;
  selectedTrackId: string | null;
  tracks: readonly TrackSource[]; regions: readonly RegionSource[]; writable: boolean;
  capabilities?: readonly LanCommandKind[];
}
export interface LanSessionAdapter {
  read(): LanSessionSource;
  /** Command's trackId is resolved to the host's private ID, not the alias. */
  apply(generation: number, command: LanCommand): boolean | Promise<boolean>;
}

/** Create only after explicit host approval; reconnect creates a new authority/session ID. */
export class LanSessionAuthority {
  private readonly generation: number;
  private revision = 0;
  private digest = '';
  private stopped = false;
  private trackAliases = new Map<string, string>();
  private regionAliases = new Map<string, string>();
  private visibleTrackIds = new Map<string, string>();
  private commands = new Set<string>();
  private inFlight = false;

  constructor(private readonly adapter: LanSessionAdapter, readonly sessionId: string) {
    if (!id(sessionId)) throw new TypeError('Invalid LAN session ID.');
    this.generation = adapter.read().generation;
  }

  stop() {
    this.stopped = true;
    this.trackAliases.clear();
    this.regionAliases.clear();
    this.visibleTrackIds.clear();
    this.commands.clear();
    this.digest = '';
  }

  snapshot(): LanSessionMessage | null {
    if (this.stopped) return null;
    const src = this.adapter.read();
    if (src.generation !== this.generation) { this.stop(); return null; }
    const tracks: LanTrack[] = [];
    const regions: LanRegion[] = [];
    this.visibleTrackIds.clear();
    const alias = (map: Map<string, string>, prefix: string, privateId: unknown) => {
      if (typeof privateId !== 'string' || !privateId || privateId.length > 256) return null;
      const existing = map.get(privateId);
      if (existing) return existing;
      if (map.size >= MAX_ALIASES) return null;
      const next = prefix + (map.size + 1);
      map.set(privateId, next);
      return next;
    };
    for (const t of src.tracks.slice(0, MAX_TRACKS)) {
      if (!trackKind(t.kind)) continue;
      const publicId = alias(this.trackAliases, 't', t.id);
      if (!publicId || this.visibleTrackIds.has(publicId)) continue;
      this.visibleTrackIds.set(publicId, t.id);
      tracks.push({ id: publicId, name: label(t.name, 'Track'), kind: t.kind, color: color(t.color),
        mute: t.mute === true, solo: t.solo === true, faderDb: normalized(t.faderDb, -72, 6, 0) });
    }
    const regionIds = new Set<string>();
    for (const r of src.regions.slice(0, MAX_REGIONS)) {
      const target = this.trackAliases.get(r.trackId);
      if (!target || !this.visibleTrackIds.has(target) || !regionKind(r.kind) ||
          !within(r.startBeat, 0, MAX_BEAT) || !within(r.durationBeats, 0, MAX_BEAT - r.startBeat)) continue;
      const publicId = alias(this.regionAliases, 'r', r.id);
      if (!publicId || regionIds.has(publicId)) continue;
      regionIds.add(publicId);
      regions.push({ id: publicId, trackId: target, name: label(r.name, 'Clip'), kind: r.kind, color: color(r.color),
        startBeat: r.startBeat, durationBeats: r.durationBeats });
    }
    const selected = src.selectedTrackId && this.trackAliases.get(src.selectedTrackId);
    const writable = src.writable === true && this.commands.size < MAX_COMMANDS;
    const session: LanSessionProjection = { title: label(src.title, 'Studio Session'), bpm: normalized(src.bpm, 40, 260, 120),
      timeSigNum: integer(src.timeSigNum, 1, 64) ? src.timeSigNum : 4, timeSigDen: integer(src.timeSigDen, 1, 64) ? src.timeSigDen : 4,
      totalBars: integer(src.totalBars, 1, MAX_BEAT) ? src.totalBars : 1, playing: src.playing === true,
      selectedTrackId: selected && this.visibleTrackIds.has(selected) ? selected : null, tracks, regions,
      writable, truncated: src.tracks.length > MAX_TRACKS || src.regions.length > MAX_REGIONS, capabilities: [...(src.capabilities ?? LAN_EDIT_KINDS)] };
    const digest = JSON.stringify(session);
    if (digest !== this.digest) { this.digest = digest; this.revision += 1; }
    return { version: 1, type: 'session', sessionId: this.sessionId, revision: this.revision, session };
  }

  async execute(raw: unknown): Promise<{ result: LanResultMessage; snapshot: LanSessionMessage } | null> {
    const msg = readLanSessionCommand(raw);
    if (!msg || this.stopped || msg.sessionId !== this.sessionId) return null;
    const before = this.snapshot();
    if (!before) return null;
    const make = (status: LanResultMessage['status'], snapshot = before) => ({
      result: { version: 1 as const, type: 'result' as const, sessionId: this.sessionId, revision: snapshot.revision,
        commandId: msg.commandId, status }, snapshot,
    });
    if (this.commands.has(msg.commandId)) return make('rejected');
    if (msg.revision !== before.revision) return make('stale');
    if (this.inFlight || !before.session.writable || !before.session.capabilities.includes(msg.command.kind)) return make('rejected');
    let command = msg.command;
    if ('trackId' in command) {
      const localId = this.visibleTrackIds.get(command.trackId);
      if (!localId) return make('rejected');
      command = { ...command, trackId: localId };
    }
    // Record the request before running it; exceptions cannot cause double-apply.
    this.commands.add(msg.commandId);
    this.inFlight = true;
    let applied = false;
    try { applied = await this.adapter.apply(this.generation, command); } catch { /* no private exceptions cross the link */ }
    finally { this.inFlight = false; }
    const after = this.snapshot();
    if (!after) return null;
    // Advance even for transport receipts that do not affect the projection
    // (e.g. seek while stopped). Other events from the old revision are stale.
    if (applied && after.revision === before.revision) after.revision = ++this.revision;
    return make(applied ? 'applied' : 'rejected', after);
  }
}

/** Android accepts only the same bounded display projection, never a raw DAW document. */
export function readLanHostMessage(raw: unknown): LanHostMessage | null {
  const m = object(raw);
  if (!m || m.version !== 1 || !id(m.sessionId) || !integer(m.revision, 1, Number.MAX_SAFE_INTEGER)) return null;
  const header = { version: 1 as const, sessionId: m.sessionId, revision: m.revision };
  if (m.type === 'result' && keys(m, ['version', 'type', 'sessionId', 'revision', 'commandId', 'status']) &&
      id(m.commandId) && (m.status === 'applied' || m.status === 'stale' || m.status === 'rejected')) {
    return { ...header, type: 'result', commandId: m.commandId, status: m.status };
  }
  if (m.type !== 'session' || !keys(m, ['version', 'type', 'sessionId', 'revision', 'session'])) return null;
  const s = object(m.session);
  if (!s || !keys(s, ['title','bpm','timeSigNum','timeSigDen','totalBars','playing','selectedTrackId','tracks','regions','writable','truncated','capabilities']) ||
      typeof s.title !== 'string' || s.title !== label(s.title, 'Studio Session') || !within(s.bpm, 40, 260) ||
      !integer(s.timeSigNum, 1, 64) || !integer(s.timeSigDen, 1, 64) || !integer(s.totalBars, 1, MAX_BEAT) ||
      typeof s.playing !== 'boolean' || typeof s.writable !== 'boolean' || typeof s.truncated !== 'boolean' || !(s.selectedTrackId === null || trackId(s.selectedTrackId)) ||
      !Array.isArray(s.tracks) || s.tracks.length > MAX_TRACKS || !Array.isArray(s.regions) || s.regions.length > MAX_REGIONS ||
      !Array.isArray(s.capabilities) || s.capabilities.length > LAN_COMMAND_KINDS.length ||
      !s.capabilities.every(k => LAN_COMMAND_KINDS.some(available => k === available)) ||
      new Set(s.capabilities).size !== s.capabilities.length) return null;
  const tracks: LanTrack[] = [], regions: LanRegion[] = [];
  const knownTracks = new Set<string>(), knownRegions = new Set<string>();
  for (const value of s.tracks) {
    const t = object(value);
    if (!t || !keys(t, ['id','name','kind','color','mute','solo','faderDb']) || !trackId(t.id) || knownTracks.has(t.id) ||
        typeof t.name !== 'string' || t.name !== label(t.name, 'Track') || !trackKind(t.kind) || t.color !== color(t.color) ||
        typeof t.mute !== 'boolean' || typeof t.solo !== 'boolean' || !within(t.faderDb, -72, 6)) return null;
    knownTracks.add(t.id);
    tracks.push({ id: t.id, name: t.name, kind: t.kind, color: t.color as string, mute: t.mute, solo: t.solo, faderDb: t.faderDb });
  }
  if (s.selectedTrackId !== null && !knownTracks.has(s.selectedTrackId)) return null;
  for (const value of s.regions) {
    const r = object(value);
    if (!r || !keys(r, ['id','trackId','name','kind','color','startBeat','durationBeats']) || !regionId(r.id) ||
        knownRegions.has(r.id) || !trackId(r.trackId) || !knownTracks.has(r.trackId) || !regionKind(r.kind) ||
        typeof r.name !== 'string' || r.name !== label(r.name, 'Clip') || r.color !== color(r.color) ||
        !within(r.startBeat, 0, MAX_BEAT) || !within(r.durationBeats, 0, MAX_BEAT - r.startBeat)) return null;
    knownRegions.add(r.id);
    regions.push({ id: r.id, trackId: r.trackId, name: r.name, kind: r.kind, color: r.color as string,
      startBeat: r.startBeat, durationBeats: r.durationBeats });
  }
  return { ...header, type: 'session', session: { title: s.title, bpm: s.bpm, timeSigNum: s.timeSigNum,
    timeSigDen: s.timeSigDen, totalBars: s.totalBars, playing: s.playing,
    selectedTrackId: s.selectedTrackId, tracks, regions, writable: s.writable, truncated: s.truncated, capabilities: [...s.capabilities] } };
}
