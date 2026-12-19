import { CollabPeerMesh } from '../utils/collabPeerMesh';
import { STUDIO_BROWSER_HOST_ENABLED, STUDIO_SESSION_ORIGIN, STUDIO_WAV_ENABLED } from '../utils/features';
import { isTauri } from '@tauri-apps/api/core';
import { StudioAudioExchange, type StudioAudioProgress } from './studioAudioExchange';
import type { LocalStudioWavDraft } from './studioWavBridge';
import type { StudioWavOfferRef, StudioWavOfferView, StudioWavStageGrant } from '../utils/studioSharedWavOffer';
import type { TimelineRegion } from '../types/daw';
import { isDiscordStudioTicket, type DiscordJoinRequest } from '../utils/studioDiscordJoin';
import { matchesStudioShareOrigin } from '../utils/studioInviteLaunch';
import { studioInvitationUrl, studioSocketUrl } from '../utils/studioSessionOrigin';
import { inspectPortableStudioDraft, makePortableStudioDraft } from '../utils/studioSessionDraft';
import { rebaseConcurrentSnapshot } from '../utils/collabReplica';
import type { DawHistorySnapshot } from '../utils/commandHistory';
import {
  applySnapshotDelta, computeSnapshotDelta, extractRoomCode, isValidRoomCode, sanitizeDisplayName, sanitizeCursorPayload,
  type ClientToServerMessage, type CollabCursorPayload, type CollabPeer, type ServerToClientMessage,
} from '../utils/collabProtocol';

export type CollabConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';
export interface CollabActivityEvent { senderName: string; label: string; at: number }
type Init = Extract<ServerToClientMessage, { type: 'room:init' }>;
type Cursor = Extract<ServerToClientMessage, { type: 'cursor:moved' }>;
interface ClientCallbacks {
  getLocalSnapshot: () => DawHistorySnapshot;
  onStatusChange: (status: CollabConnectionStatus, error?: string | null) => void;
  onRoomInit: (payload: Pick<Init, 'peerId' | 'peers' | 'snapshot'> & { roomCode: string | null; inviteUrl: string | null }, first: boolean) => void;
  onPeersChange: (peers: CollabPeer[]) => void;
  onPeerUpdated?: (peer: CollabPeer) => void;
  onCursorMoved: (payload: Cursor) => void;
  openLocalWavDraft?: (grant: StudioWavStageGrant) => Promise<LocalStudioWavDraft>;
  onPlayableWav?: (region: TimelineRegion, ref: StudioWavOfferRef, local: LocalStudioWavDraft) => boolean;
  onStudioAudioPeers?: (ids: string[]) => void;
  onStudioAudio?: (incoming: StudioWavOfferView | null, progress?: StudioAudioProgress) => void;
  onRemoteStateUpdated: (payload: { senderName: string; label: string; snapshot: DawHistorySnapshot }) => void;
}

type Pending = Extract<ClientToServerMessage, { type: 'state:patch' }>;
export type DiscordGuestGrant = Pick<Extract<ServerToClientMessage, { type: 'room:discord-ticket' }>,
  'ticket' | 'issuedAt' | 'expiresAt'>;
const MAX_FRAME = 1024 * 1024;
const MAX_RETRIES = 6;
const CONFLICT = 'Two edits changed the same part of the session. Your version stayed open. Save a copy before rejoining.';
const UNSUPPORTED = 'This draft includes local audio, plug-ins, or other unsupported data. Your project stayed open.';

export class RealtimeCollabClient {
  private ws: WebSocket | null = null;
  private callbacks: ClientCallbacks | null = null;
  private code: string | null = null;
  private scopedDiscordGuest = false;
  private name = 'Producer';
  private confirmed: DawHistorySnapshot | null = null;
  private revision = 0;
  private inFlight: Pending | null = null;
  private label = 'Edit studio session';
  private resumeToken: string | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private joinTimeout: ReturnType<typeof setTimeout> | null = null;
  private cursorTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingCursor: { cursor: CollabCursorPayload | null; selectedTrackId?: string | null } | null = null;
  private lastCursorAt = 0;
  private cursorSequence = 0;
  private readonly seenCursor = new Map<string, number>();
  private readonly members = new Map<string, CollabPeer>();
  private mesh: CollabPeerMesh | null = null;
  private exchange: StudioAudioExchange | null = null;
  private roomEpoch: string | null = null;
  private selfPeerId: string | null = null;
  private starting = false;
  private connected = false;
  private applying = false;
  private attempts = 0;
  private generation = 0;
  private resyncing = false;
  private rejectJoin: ((error: Error) => void) | null = null;
  private firstGuard: (() => boolean) | null = null;
  private pendingDiscordGrant: {
    id: string;
    timer: ReturnType<typeof setTimeout>;
    resolve: (grant: DiscordGuestGrant | null) => void;
  } | null = null;

  constructor(private readonly origin: URL | null = STUDIO_SESSION_ORIGIN) {}

  bind(callbacks: ClientCallbacks): void {
    this.callbacks = callbacks;
    if (STUDIO_WAV_ENABLED && isTauri() && callbacks.openLocalWavDraft && callbacks.onPlayableWav) {
      this.exchange = new StudioAudioExchange({
        openReceivingDraft: callbacks.openLocalWavDraft,
        onPlayableRegion: callbacks.onPlayableWav,
        onReadyPeers: ids => callbacks.onStudioAudioPeers?.(ids),
        onState: (incoming, progress) => callbacks.onStudioAudio?.(incoming, progress),
        sendOffer: (targetPeerId, offerId, draft) => this.send({type:'asset:offer',targetPeerId,offerId,draft}),
        sendAnswer: (ref, decision) => this.send({type:'asset:answer',ref,decision}),
      });
    }
  }
  studioOfferAudio(target: string, draft: LocalStudioWavDraft, snapshot: DawHistorySnapshot, regionId: string) {
    return this.exchange?.offer(target, draft, snapshot, regionId) ?? Promise.resolve(false);
  }
  studioAnswerAudio(ref: StudioWavOfferRef, decision: 'accept' | 'decline') {
    return this.exchange?.decide(ref, decision) ?? false;
  }
  studioCancelAudio() { this.exchange?.cancel(); }
  isRemoteApplying(): boolean { return this.applying; }
  isConnected(): boolean { return this.connected; }
  getRoomCode(): string | null { return this.code; }

  private requireOrigin(): URL {
    if (!this.origin) throw new Error('Studio Sessions are not available in this build.');
    if (this.starting || this.code || this.scopedDiscordGuest) throw new Error('Leave the current Studio Session before opening another.');
    return this.origin;
  }

  async createSession(name: string, input: DawHistorySnapshot, guard: () => boolean = () => true, hostKey?: string) {
    const origin = this.requireOrigin();
    const snapshot = makePortableStudioDraft(input);
    if (!snapshot) throw new Error(UNSUPPORTED);
    const generation = ++this.generation;
    this.starting = true;
    try {
      const browserHostKey = STUDIO_BROWSER_HOST_ENABLED && typeof window !== 'undefined' &&
        origin.origin === window.location.origin && typeof hostKey === 'string' && hostKey.length <= 256
        ? hostKey : '';
      const reply = await fetch(new URL('/api/collab/sessions', origin), {
        method: 'POST', cache: 'no-store', redirect: 'error', credentials: 'omit',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(browserHostKey ? { snapshot, hostKey: browserHostKey } : { snapshot }),
        signal: AbortSignal.timeout(12000),
      });
      const body = await reply.json().catch(() => null);
      if (!reply.ok || !isValidRoomCode(body?.roomCode)) {
        throw new Error(reply.status === 429 ? 'Too many new rooms. Try again in a minute.' :
          STUDIO_BROWSER_HOST_ENABLED && (reply.status === 401 || reply.status === 403)
            ? 'Enter the correct Studio host key to start a session.' : 'Could not create a Studio Session.');
      }
      if (this.generation !== generation || !guard()) throw new Error('The project changed. Your edits stayed open.');
      return await this.enter(body.roomCode, name, guard);
    } finally { if (this.generation === generation) this.starting = false; }
  }

  async joinSession(input: string, name: string, guard: () => boolean = () => true) {
    const origin = this.requireOrigin();
    if (!matchesStudioShareOrigin(input, origin)) {
      throw new Error('This invite does not match the configured Studio server.');
    }
    const code = extractRoomCode(input);
    if (!code) throw new Error('Enter a valid session code or invite link.');
    return this.enter(code, name, guard);
  }

  private canIssueDiscordGuestTicket(): boolean {
    return this.connected && !this.scopedDiscordGuest && this.origin?.protocol === 'https:' &&
      !!this.selfPeerId && this.members.get(this.selfPeerId)?.isHost === true;
  }

  /** Call only when an opted-in host explicitly requests a native invite. */
  async requestDiscordGuestTicket(): Promise<DiscordGuestGrant | null> {
    if (!this.canIssueDiscordGuestTicket() || this.pendingDiscordGrant) return null;
    const id = crypto.randomUUID();
    return new Promise(resolve => {
      this.pendingDiscordGrant = { id, resolve, timer: setTimeout(() => this.settleDiscordGrant(null), 4000) };
      if (!this.send({ type: 'room:discord-ticket', requestId: id })) this.settleDiscordGrant(null);
    });
  }

  revokeDiscordGuestTickets(): void {
    this.settleDiscordGrant(null);
    if (this.canIssueDiscordGuestTicket()) this.send({ type: 'room:discord-ticket-revoke' });
  }

  private settleDiscordGrant(grant: DiscordGuestGrant | null): void {
    const pending = this.pendingDiscordGrant;
    if (!pending) return;
    this.pendingDiscordGrant = null;
    clearTimeout(pending.timer);
    pending.resolve(grant);
  }

  async joinDiscordSession(request: DiscordJoinRequest, name: string): Promise<void> {
    const origin = this.requireOrigin();
    if (origin.protocol !== 'https:' || studioSocketUrl(origin).href !== request.socketUrl ||
        !isDiscordStudioTicket(request.ticket) || !request.canAdopt()) {
      throw new Error('This Discord invite is unavailable for the configured Studio server.');
    }
    this.scopedDiscordGuest = true;
    this.name = sanitizeDisplayName(name, 'Guest');
    this.firstGuard = request.canAdopt;
    try {
      await this.connect(request.ticket);
    } catch (error) {
      if (this.scopedDiscordGuest) this.finish('Could not join this Discord Studio invite.');
      throw error;
    }
  }

  private async enter(code: string, name: string, guard: () => boolean) {
    this.code = code;
    this.name = sanitizeDisplayName(name, 'Producer');
    this.firstGuard = guard;
    await this.connect();
    return { roomCode: code, inviteUrl: studioInvitationUrl(this.origin!, code) };
  }

  private connect(discordTicket?: string): Promise<void> {
    if ((!this.code && !discordTicket) || !this.origin) return Promise.reject(new Error('No Studio Session to connect to.'));
    const code = this.code;
    this.callbacks?.onStatusChange(this.confirmed ? 'reconnecting' : 'connecting', null);
    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(studioSocketUrl(this.origin!));
      this.ws = ws;
      this.rejectJoin = reject;
      this.joinTimeout = setTimeout(() => {
        if (this.ws !== ws || this.connected) return;
        if (this.confirmed) ws.close();
        else this.finish('Connection timed out. Try the invitation again.');
      }, 12000);
      ws.onopen = () => {
        if (discordTicket) {
          if (!this.firstGuard?.()) {
            this.finish('The project changed. Your edits stayed open.');
            return;
          }
          this.send({ type: 'room:join-discord', ticket: discordTicket, displayName: this.name });
          discordTicket = undefined;
        } else if (code) {
          this.send({ type: 'room:join', roomCode: code, displayName: this.name, resumeToken: this.resumeToken,
            assetProtocol: this.exchange ? 2 : undefined });
        }
      };
      ws.onmessage = (event) => {
        if (this.ws !== ws || typeof event.data !== 'string' || event.data.length > MAX_FRAME) return;
        let msg: ServerToClientMessage;
        try { msg = JSON.parse(event.data); } catch { return; }
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'error') {
          this.finish(!this.scopedDiscordGuest && typeof msg.message === 'string' ? msg.message.slice(0, 170) : 'Studio Session disconnected.');
          return;
        }
        if (msg.type === 'room:init' || msg.type === 'room:init-discord') {
          if (this.connected) return;
          const snapshot = inspectPortableStudioDraft(msg.snapshot);
          const version = msg.version;
          const rightRoom = msg.type === 'room:init-discord'
            ? this.scopedDiscordGuest && typeof msg.roomId === 'string' && /^studio_[0-9a-f]{24}$/.test(msg.roomId) &&
              !Object.hasOwn(msg, 'roomCode') && !Object.hasOwn(msg, 'resumeToken') &&
              !Object.hasOwn(msg, 'iceServers') && !Object.hasOwn(msg, 'roomEpoch') &&
              Array.isArray(msg.peers) &&
              msg.peers.filter(peer => peer?.id === msg.peerId).length === 1 &&
              msg.peers.some(peer => peer?.id === msg.peerId && peer.isHost === false && peer.assetProtocol === undefined)
            : !this.scopedDiscordGuest && msg.roomCode === code;
          if (!snapshot || !rightRoom || typeof msg.peerId !== 'string' ||
              !Array.isArray(msg.peers) || msg.peers.length > 6 ||
              !Number.isSafeInteger(version) || version < 1) {
            this.finish('This Studio Session sent an incompatible project. Your project stayed open.');
            return;
          }
          const first = this.confirmed === null;
          if (first && !this.firstGuard?.()) {
            this.finish('The project changed while joining. Your edits stayed open.');
            return;
          }
          this.connected = true;
          this.attempts = 0;
          this.resyncing = false;
          this.inFlight = null;
          this.resumeToken = msg.type === 'room:init' && typeof msg.resumeToken === 'string' ? msg.resumeToken : undefined;
          if (this.joinTimeout) clearTimeout(this.joinTimeout);
          this.joinTimeout = null;
          this.firstGuard = null;
          if (first) {
            this.confirmed = snapshot;
            this.revision = version;
          } else if (!this.acceptRemote(snapshot, version, 'Studio', 'Reconnected')) return;
          this.applying = true;
          try { this.callbacks?.onRoomInit({
            snapshot, peerId: msg.peerId, peers: msg.peers, roomCode: code,
            inviteUrl: code ? studioInvitationUrl(this.origin!, code) : null,
          }, first); }
          finally { this.applying = false; }
          // Browser pilot uses one same-origin WSS connection; no ICE
          // candidate gathering/relay configuration is assumed in this kit.
          if (msg.type === 'room:init' && !STUDIO_BROWSER_HOST_ENABLED) this.openPresenceMesh(msg);
          else {
            this.selfPeerId = msg.peerId;
            this.updatePresenceMembers(msg.peers);
          }
          this.rejectJoin = null;
          resolve();
          this.flush();
          return;
        }
        if (!this.connected) return;
        switch (msg.type) {
          case 'room:discord-ticket':
          case 'room:discord-ticket-denied':
            if (msg.requestId === this.pendingDiscordGrant?.id) {
              const grant = msg.type === 'room:discord-ticket' && this.canIssueDiscordGuestTicket() &&
                isDiscordStudioTicket(msg.ticket) && Number.isSafeInteger(msg.issuedAt) &&
                Number.isSafeInteger(msg.expiresAt) && msg.expiresAt > Date.now() &&
                msg.expiresAt > msg.issuedAt && msg.expiresAt - msg.issuedAt <= 90_000
                ? { ticket: msg.ticket, issuedAt: msg.issuedAt, expiresAt: msg.expiresAt }
                : null;
              this.settleDiscordGrant(grant);
            }
            break;
          case 'peer:joined':
          case 'peer:left':
            if (Array.isArray(msg.peers) && msg.peers.length <= 6) {
              if (msg.type === 'peer:joined') {
                this.mesh?.updatePeers(Array.from(this.members.keys()).filter(id => id !== msg.peer.id),
                  Array.from(this.members.values()).filter(p => p.assetProtocol === 2 && p.id !== msg.peer.id).map(p => p.id));
                this.seenCursor.delete(msg.peer.id);
              }
              this.updatePresenceMembers(msg.peers);
              this.callbacks?.onPeersChange(msg.peers);
            }
            break;
          case 'peer:updated':
            if (this.members.has(msg.peer.id)) {
              this.members.set(msg.peer.id, msg.peer);
              this.callbacks?.onPeerUpdated?.(msg.peer);
            }
            break;
          case 'rtc:signal': this.mesh?.receiveSignal(msg.fromPeerId, msg.signal); break;
          case 'asset:offer': if (!this.scopedDiscordGuest) this.exchange?.receiveOffer(msg.fromPeerId, msg.grant); break;
          case 'asset:answer':
            if (!this.scopedDiscordGuest && msg.ref && (msg.decision === 'accept' || msg.decision === 'decline')) {
              void this.exchange?.receiveAnswer(msg.fromPeerId, msg.ref, msg.decision);
            }
            break;
          case 'cursor:moved': this.acceptCursor(msg.peerId, msg.cursor, msg.selectedTrackId, msg.sequence); break;
          case 'state:ack': {
            if (!this.inFlight || this.inFlight.operationId !== msg.operationId || !this.confirmed ||
                !Number.isSafeInteger(msg.version)) break;
            const pending = this.inFlight;
            this.inFlight = null;
            if (msg.version === this.revision + 1) {
              this.confirmed = applySnapshotDelta(this.confirmed, pending.delta);
              this.revision = msg.version;
              this.updateAudioBinding();
              this.flush();
            } else this.requestSync();
            break;
          }
          case 'state:updated': {
            if (!Number.isSafeInteger(msg.version) || msg.version <= this.revision || !this.confirmed) break;
            if (msg.version !== this.revision + 1) { this.requestSync(); break; }
            const next = inspectPortableStudioDraft(applySnapshotDelta(this.confirmed, msg.delta));
            if (!next) { this.finish(UNSUPPORTED); break; }
            this.acceptRemote(next, msg.version, msg.senderName, msg.label);
            break;
          }
          case 'state:resync': {
            if (!this.confirmed || !Number.isSafeInteger(msg.version) || msg.version < this.revision) break;
            if (msg.reason === 'version-conflict' && this.inFlight?.operationId !== msg.operationId) break;
            const next = inspectPortableStudioDraft(msg.snapshot);
            if (!next) { this.finish(UNSUPPORTED); break; }
            this.resyncing = false;
            this.inFlight = null;
            if (this.acceptRemote(next, msg.version, 'Studio', 'Synced session')) this.flush();
            break;
          }
        }
      };
      ws.onclose = (event) => {
        if (this.ws !== ws) return;
        this.ws = null;
        this.settleDiscordGrant(null);
        this.connected = false;
        this.closePresenceMesh();
        if (event.code === 4000 || event.code === 4001) {
          this.finish('This Studio Session connection was replaced or expired. Your draft stayed open.');
          return;
        }
        if (this.joinTimeout) clearTimeout(this.joinTimeout);
        this.joinTimeout = null;
        const rejectPending = this.rejectJoin;
        this.rejectJoin = null;
        if (!this.scopedDiscordGuest && this.confirmed && this.attempts < MAX_RETRIES) {
          rejectPending?.(new Error('Reconnecting'));
          this.callbacks?.onStatusChange('reconnecting', null);
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            void this.connect().catch(() => { /* onclose or first failure owns retry */ });
          }, Math.min(600 * Math.pow(2, this.attempts++), 5000));
        } else {
          rejectPending?.(new Error('Could not connect to the Studio Session.'));
          this.finish('Studio Session disconnected. Your edits stayed open.');
        }
      };
    });
  }

  private requestSync() {
    if (this.resyncing) return;
    this.resyncing = this.send({ type: 'state:sync-request' });
  }

  private acceptRemote(next: DawHistorySnapshot, version: number, senderName: string, label: string): boolean {
    const previous = this.confirmed;
    const local = this.callbacks && makePortableStudioDraft(this.callbacks.getLocalSnapshot());
    if (!previous || !local || version < this.revision) { this.finish(UNSUPPORTED); return false; }
    const rebase = rebaseConcurrentSnapshot(previous, local, next);
    if (rebase.conflicts.length) { this.finish(CONFLICT); return false; }
    const projected = rebase.safeDelta ? applySnapshotDelta(next, rebase.safeDelta) : next;
    this.confirmed = next;
    this.revision = version;
    this.updateAudioBinding();
    this.applying = true;
    try { this.callbacks?.onRemoteStateUpdated({ snapshot: projected, senderName, label }); }
    finally { this.applying = false; }
    return this.connected;
  }

  broadcastLocalState(_snapshot: DawHistorySnapshot, label: string): void {
    if ((!this.code && !this.scopedDiscordGuest) || this.applying || !this.confirmed) return;
    this.label = label;
    this.flush();
  }

  private flush() {
    if (!this.connected || !this.confirmed || !this.callbacks || this.inFlight || this.resyncing || this.applying) return;
    const next = makePortableStudioDraft(this.callbacks.getLocalSnapshot());
    if (!next) { this.finish(UNSUPPORTED); return; }
    const delta = computeSnapshotDelta(this.confirmed, next);
    if (!delta) return;
    const msg: Pending = { type: 'state:patch', baseVersion: this.revision, operationId: crypto.randomUUID(), label: this.label, delta };
    if (this.send(msg)) this.inFlight = msg;
  }

  sendCursor(cursor: CollabCursorPayload | null, selectedTrackId?: string | null): void {
    if (!this.connected) return;
    const now = performance.now();
    this.pendingCursor = { cursor, selectedTrackId };
    const flush = () => {
      this.cursorTimer = null;
      const next = this.pendingCursor;
      this.pendingCursor = null;
      if (!this.connected || !next) return;
      this.lastCursorAt = performance.now();
      const sequence = ++this.cursorSequence;
      const direct = next.cursor ? this.mesh?.sendCursor(next.cursor, next.selectedTrackId, sequence) : undefined;
      this.send({ type: 'cursor:move', ...next, sequence, excludePeerIds: direct });
    };
    if (now - this.lastCursorAt >= 30 && !this.cursorTimer) flush();
    else if (!this.cursorTimer) this.cursorTimer = setTimeout(flush, Math.max(1, 30 - (now - this.lastCursorAt)));
  }

  private openPresenceMesh(init: Init) {
    this.closePresenceMesh();
    this.selfPeerId = init.peerId;
    this.roomEpoch = typeof init.roomEpoch === 'string' && /^[a-f0-9]{32}$/.test(init.roomEpoch) ? init.roomEpoch : null;
    this.mesh = new CollabPeerMesh({
      peerId: init.peerId,
      iceServers: Array.isArray(init.iceServers) ? init.iceServers.slice(0, 8) : [],
      sendSignal: (targetPeerId, signal) => { this.send({ type: 'rtc:signal', targetPeerId, signal }); },
      onAssetChannel: this.exchange && this.roomEpoch ? link => this.exchange?.attach(link) : undefined,
      onCursor: (peerId, message) => this.acceptCursor(peerId, message.cursor, message.selectedTrackId, message.sequence),
    });
    this.updatePresenceMembers(init.peers);
  }

  private updatePresenceMembers(peers: CollabPeer[]) {
    this.members.clear();
    for (const peer of peers) {
      if (peer && typeof peer.id === 'string') this.members.set(peer.id, peer);
    }
    for (const id of this.seenCursor.keys()) {
      if (!this.members.has(id)) this.seenCursor.delete(id);
    }
    this.updateAudioBinding();
    const audioPeers = this.exchange ? Array.from(this.members.values()).filter(p => p.assetProtocol === 2).map(p => p.id) : [];
    this.mesh?.updatePeers(Array.from(this.members.keys()), audioPeers);
  }

  private updateAudioBinding() {
    const self = this.selfPeerId ? this.members.get(this.selfPeerId) : undefined;
    this.exchange?.update(this.connected && self?.assetProtocol === 2 && this.roomEpoch && this.code && this.selfPeerId
      ? { roomCode: this.code, roomEpoch: this.roomEpoch, revision: this.revision,
        localPeerId: this.selfPeerId, peerIds: Array.from(this.members.keys()) }
      : null);
  }

  private closePresenceMesh() {
    this.exchange?.update(null);
    this.roomEpoch = null;
    this.mesh?.close();
    this.mesh = null;
    this.selfPeerId = null;
    this.members.clear();
    this.seenCursor.clear();
  }

  private acceptCursor(id: string, raw: CollabCursorPayload | null, selectedTrackId: string | null | undefined, sequence: number | undefined) {
    const peer = this.members.get(id);
    if (id === this.selfPeerId || !peer || typeof sequence !== 'number' || !Number.isSafeInteger(sequence) ||
        sequence <= (this.seenCursor.get(id) ?? 0)) return;
    const cursor = raw === null ? null : sanitizeCursorPayload(raw);
    if (raw !== null && !cursor) return;
    this.seenCursor.set(id, sequence);
    this.callbacks?.onCursorMoved({ type: 'cursor:moved', peerId: id, name: peer.name, color: peer.color,
      cursor, selectedTrackId, sequence });
  }

  renameSelf(name: string): void {
    this.name = sanitizeDisplayName(name, this.name);
    if (this.connected) this.send({ type: 'peer:rename', name: this.name });
  }

  leaveSession(): void { this.finish(null); }

  private send(msg: ClientToServerMessage): boolean {
    const ws = this.ws;
    if (ws?.readyState !== WebSocket.OPEN) return false;
    try { ws.send(JSON.stringify(msg)); return true; }
    catch { return false; }
  }

  private finish(error: string | null): void {
    this.settleDiscordGrant(null);
    ++this.generation;
    this.starting = false;
    this.code = null;
    this.scopedDiscordGuest = false;
    this.connected = false;
    this.firstGuard = null;
    this.confirmed = null;
    this.revision = 0;
    this.inFlight = null;
    this.resumeToken = undefined;
    this.resyncing = false;
    this.attempts = 0;
    this.cursorSequence = 0;
    this.pendingCursor = null;
    this.closePresenceMesh();
    for (const timer of [this.reconnectTimer, this.joinTimeout, this.cursorTimer]) {
      if (timer) clearTimeout(timer);
    }
    this.reconnectTimer = this.joinTimeout = this.cursorTimer = null;
    this.rejectJoin?.(new Error(error ?? 'Studio Session cancelled.'));
    this.rejectJoin = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) { ws.onmessage = ws.onopen = ws.onclose = null; ws.close(); }
    this.callbacks?.onStatusChange('disconnected', error);
  }
}

export const collabClient = new RealtimeCollabClient();
