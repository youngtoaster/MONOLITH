import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import express, { type ErrorRequestHandler } from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { StudioDiscordTickets } from './src/utils/studioDiscordTickets.ts';
import type { DawHistorySnapshot } from './src/utils/commandHistory.ts';
import { inspectPortableStudioDraft } from './src/utils/studioSessionDraft.ts';
import { inspectSharedWavDraft, type SharedWavDraft } from './src/utils/studioSharedWav.ts';
import type { StudioWavOfferRef } from './src/utils/studioSharedWavOffer.ts';
import {
  PEER_COLOR_PALETTE,
  applySnapshotDelta,
  sanitizeCursorPayload,
  sanitizeDisplayName,
  validateSnapshotDelta,
  type ClientToServerMessage,
  type CollabCursorPayload,
  type CollabPeer,
  type ServerToClientMessage,
} from './src/utils/collabProtocol.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const STUDIO_ENABLED = process.env.MONOLITH_STUDIO_ENABLED === '1';
const SELF_HOST_CREATE_ERROR = 'A valid host key is required.';
const SELF_HOST_CREATE_ROUTE = /^\/api\/collab\/sessions\/?$/i;
function isHostCreateKey(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 32 && value.length <= 128 && !/[^A-Za-z0-9_-]/.test(value);
}
function readHostCreateDigest(): Buffer | null {
  const key = process.env.MONOLITH_SELF_HOST_CREATE_KEY;
  if (key === undefined) return null;
  // Keep the digest only and avoid inheriting the configured credential in subprocesses.
  delete process.env.MONOLITH_SELF_HOST_CREATE_KEY;
  if (!isHostCreateKey(key)) {
    throw new Error('MONOLITH_SELF_HOST_CREATE_KEY must contain 32–128 base64url characters.');
  }
  return crypto.createHash('sha256').update(key).digest();
}
const hostCreateDigest = readHostCreateDigest();
function authorizeHostCreate(body: unknown): boolean {
  if (!hostCreateDigest) return true;
  const data = objectValue(body);
  if (!data || !Object.hasOwn(data, 'hostKey')) return false;
  const key = data.hostKey;
  delete data.hostKey;
  if (!isHostCreateKey(key)) return false;
  return crypto.timingSafeEqual(hostCreateDigest, crypto.createHash('sha256').update(key).digest());
}
const DISCORD_INVITES_ENABLED = STUDIO_ENABLED && process.env.MONOLITH_STUDIO_DISCORD_INVITES === '1';
const PENDING_JOIN_LIMIT = 120;
const RESUME_TTL_MS = 120_000;
const MAX_RESUMABLE_PEERS = 48;
const RESUME_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32}$/;
const MAX_ROOMS = 200;
const MAX_PEERS_PER_ROOM = 6;
const ASSET_PROTOCOL_VERSION = 2 as const;
const ASSET_OFFER_TTL_MS = 120_000;
const MAX_ASSET_OFFERS_PER_ROOM = 256;
const isAssetOfferId = (x: unknown): x is string => typeof x === 'string' && x.length === 32 && !/[^0-9a-f]/.test(x);
const ROOM_IDLE_TTL_MS = 30 * 60 * 1000;
const MAX_WS_PAYLOAD_BYTES = 2 * 1024 * 1024;
const ROOM_CODE_PATTERN = /^MONO-[A-F0-9]{24}$/;
const MAX_SOCKET_BACKLOG_BYTES = 4 * MAX_WS_PAYLOAD_BYTES;
const RATE_WINDOW_MS = 60_000;
const createBudgets = new Map<string, { at: number; count: number }>();
const defaultOrigins = ['http://tauri.localhost', 'https://tauri.localhost', 'tauri://localhost'];
const extraOrigins = (process.env.MONOLITH_COLLAB_ORIGINS ?? '').split(',').map(x => x.trim()).filter(Boolean);
const allowedOrigins = new Set([...defaultOrigins, ...extraOrigins]);
const iceUrls = (value: string | undefined, pattern: RegExp): string[] =>
  (value ?? '').split(',').map(x => x.trim()).filter(x => pattern.test(x)).slice(0, 8);
const stunUrls = iceUrls(process.env.MONOLITH_STUN_URLS, /^stuns?:[^\s/@#]+$/i);
const turnUrls = iceUrls(process.env.MONOLITH_TURN_URLS, /^turns?:[^\s/@#]+$/i);
const turnSecret = process.env.MONOLITH_TURN_SECRET;
if ((turnUrls.length > 0 || turnSecret) && (!turnUrls.length || !turnSecret || turnSecret.length < 32)) {
  throw new Error('Configure MONOLITH_TURN_URLS and a secure MONOLITH_TURN_SECRET together.');
}
function roomIceServers(peerId: string, now: number): RTCIceServer[] {
  const servers: RTCIceServer[] = stunUrls.length ? [{ urls: stunUrls }] : [];
  if (turnSecret && turnUrls.length) {
    const username = String(Math.floor(now / 1000) + 86_400) + ':' + peerId;
    const credential = crypto.createHmac('sha1', turnSecret).update(username).digest('base64');
    servers.push({ urls: turnUrls, username, credential });
  }
  return servers;
}
function allowCreate(ip: string, now: number): boolean {
  for (const [key, value] of createBudgets) {
    if (now - value.at >= RATE_WINDOW_MS) createBudgets.delete(key);
  }
  const budget = createBudgets.get(ip);
  if (budget) return ++budget.count <= 12;
  if (createBudgets.size >= 4096) return false;
  createBudgets.set(ip, { at: now, count: 1 });
  return true;
}
function canUseOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (origin === undefined) return true; // CLI/non-browser clients still need the room bearer.
  if (allowedOrigins.has(origin)) return true;
  if (!host) return false;
  try {
    const url = new URL(origin);
    if (url.origin !== origin || url.host !== host) return false;
    return url.protocol === 'https:' || (url.protocol === 'http:' &&
      (process.env.NODE_ENV !== 'production' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
  } catch {
    return false;
  }
}
function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
type RelaySignal = { description: RTCSessionDescriptionInit } | { candidate: RTCIceCandidateInit | null };
function sanitizeRelaySignal(value: unknown): RelaySignal | null {
  const signal = objectValue(value);
  if (!signal) return null;
  const hasDescription = Object.hasOwn(signal, 'description');
  const hasCandidate = Object.hasOwn(signal, 'candidate');
  if (hasDescription === hasCandidate) return null;
  if (hasDescription) {
    const d = objectValue(signal.description);
    if (!d || (d.type !== 'offer' && d.type !== 'answer') || typeof d.sdp !== 'string' ||
        !d.sdp.startsWith('v=0') || d.sdp.length > 32_768) return null;
    return { description: { type: d.type, sdp: d.sdp } };
  }
  if (signal.candidate === null) return { candidate: null };
  const c = objectValue(signal.candidate);
  if (!c || typeof c.candidate !== 'string' || c.candidate.length > 2_048 ||
      (c.candidate !== '' && !c.candidate.startsWith('candidate:'))) return null;
  if (c.sdpMid != null && (typeof c.sdpMid !== 'string' || c.sdpMid.length > 64)) return null;
  if (c.sdpMLineIndex != null && (typeof c.sdpMLineIndex !== 'number' || !Number.isInteger(c.sdpMLineIndex) ||
      c.sdpMLineIndex < 0 || c.sdpMLineIndex > 128)) return null;
  if (c.usernameFragment != null && (typeof c.usernameFragment !== 'string' || c.usernameFragment.length > 256)) return null;
  return { candidate: {
    candidate: c.candidate,
    sdpMid: c.sdpMid as string | null | undefined,
    sdpMLineIndex: c.sdpMLineIndex as number | null | undefined,
    usernameFragment: c.usernameFragment as string | null | undefined,
  } };
}


type StudioPeer = CollabPeer & { assetProtocol?: typeof ASSET_PROTOCOL_VERSION };
type AssetAnswer = 'accept' | 'decline';
interface OutstandingAssetOffer {
  ref: StudioWavOfferRef;
  expiresAt: number;
  hostSocket: WebSocket;
  guestSocket: WebSocket;
  guestId: string;
}

interface ConnectedPeer {
  info: StudioPeer;
  ws: WebSocket;
  relayWindow: number;
  relayCount: number;
  cursorSequence: number;
  alive: boolean;
  resumeToken: string | null;
  discordGuest: boolean;
}

interface CollabRoom {
  code: string;
  discordRoomId: string;
  epoch: string;
  createdAt: number;
  lastActivityAt: number;
  version: number;
  snapshot: DawHistorySnapshot | null;
  peers: Map<string, ConnectedPeer>;
  acceptedOperations: Map<string, { version: number; hash: string }>;
  assetOffers: Map<string, OutstandingAssetOffer>;
  spentAssetOfferIds: Set<string>;
  resumed: Map<string, { info: CollabPeer; expiresAt: number }>;
}

const rooms = new Map<string, CollabRoom>();
// The internal key never leaves the server. The opaque public room ID is separate.
const discordTickets = new StudioDiscordTickets<WebSocket>();

function pruneAssetOffers(room: CollabRoom, now: number, closing?: WebSocket): void {
  for (const [id, offer] of room.assetOffers) {
    const host = room.peers.get(offer.ref.peerId);
    const guest = room.peers.get(offer.guestId);
    if (offer.expiresAt <= now || offer.ref.roomCode !== room.code || offer.ref.roomEpoch !== room.epoch ||
        offer.ref.revision !== room.version || offer.hostSocket === closing || offer.guestSocket === closing ||
        host?.ws !== offer.hostSocket || guest?.ws !== offer.guestSocket || !host.info.isHost ||
        host.info.assetProtocol !== ASSET_PROTOCOL_VERSION || guest.info.assetProtocol !== ASSET_PROTOCOL_VERSION) {
      room.assetOffers.delete(id);
    }
  }
}
function exactAssetRef(value: unknown, ref: StudioWavOfferRef): boolean {
  const input = objectValue(value);
  return !!input && Object.keys(input).length === 5 && input.roomCode === ref.roomCode &&
    input.roomEpoch === ref.roomEpoch && input.revision === ref.revision && input.peerId === ref.peerId &&
    input.offerId === ref.offerId;
}

function generateRoomCode(): string {
  const token = crypto.randomBytes(12).toString('hex').toUpperCase();
  return `MONO-${token}`;
}

function getRoomPeerList(room: CollabRoom): CollabPeer[] {
  return Array.from(room.peers.values()).map((p) => p.info);
}

function pickPeerColor(room: CollabRoom): string {
  const used = new Set(Array.from(room.peers.values()).map((p) => p.info.color));
  for (const c of PEER_COLOR_PALETTE) {
    if (!used.has(c)) return c;
  }
  return PEER_COLOR_PALETTE[room.peers.size % PEER_COLOR_PALETTE.length];
}

type ServerExtension =
  | { type: 'room:init-discord'; roomId: string; peerId: string; version: number; peers: CollabPeer[]; snapshot: DawHistorySnapshot | null }
  | { type: 'room:discord-ticket'; requestId: string; ticket: string; issuedAt: number; expiresAt: number }
  | { type: 'room:discord-ticket-denied'; requestId: string; message: string }
  | { type: 'room:discord-ticket-revoked' }
  | (Extract<ServerToClientMessage, { type: 'room:init' }> & { iceServers: RTCIceServer[]; resumeToken: string; roomEpoch: string })
  | { type: 'asset:offer'; fromPeerId: string; grant: { ref: StudioWavOfferRef; expiresAt: number; draft: SharedWavDraft } }
  | { type: 'asset:answer'; fromPeerId: string; ref: StudioWavOfferRef; decision: AssetAnswer }
  | { type: 'state:ack'; version: number; operationId?: string }
  | { type: 'cursor:moved'; peerId: string; name: string; color: string; cursor: CollabCursorPayload | null; selectedTrackId?: string | null; sequence: number }
  | { type: 'rtc:signal'; fromPeerId: string; signal: RelaySignal }
  | { type: 'state:resync'; version: number; snapshot: DawHistorySnapshot | null; operationId?: string; reason: 'version-conflict' | 'requested' };
function sendEncoded(ws: WebSocket, encoded: string): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > MAX_SOCKET_BACKLOG_BYTES) { ws.terminate(); return; }
  ws.send(encoded);
}
function sendJson(ws: WebSocket, msg: ServerToClientMessage | ServerExtension): void {
  sendEncoded(ws, JSON.stringify(msg));
}

function broadcast(room: CollabRoom, msg: ServerToClientMessage | ServerExtension, excludePeerId?: string, skip?: ReadonlySet<string>): void {
  const encoded = JSON.stringify(msg);
  for (const [pid, peer] of room.peers.entries()) {
    if (pid === excludePeerId || skip?.has(pid)) continue;
    sendEncoded(peer.ws, encoded);
  }
}

function pruneIdleRooms(): void {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    if (room.peers.size === 0 && now - room.lastActivityAt > ROOM_IDLE_TTL_MS) {
      rooms.delete(code);
    }
  }
}

function ensureRoomCapacity(): boolean {
  if (rooms.size < MAX_ROOMS) return true;
  pruneIdleRooms();
  if (rooms.size < MAX_ROOMS) return true;
  // Evict oldest empty room if still full
  let oldestEmpty: string | null = null;
  let oldestTime = Infinity;
  for (const [code, room] of rooms.entries()) {
    if (room.peers.size === 0 && room.lastActivityAt < oldestTime) {
      oldestTime = room.lastActivityAt;
      oldestEmpty = code;
    }
  }
  if (oldestEmpty) {
    rooms.delete(oldestEmpty);
    return true;
  }
  return false;
}

const cleanupTimer = setInterval(pruneIdleRooms, 5 * 60 * 1000);
cleanupTimer.unref?.();

async function startServer(): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  const proxyHops = Number(process.env.MONOLITH_TRUST_PROXY_HOPS ?? 0);
  if (Number.isInteger(proxyHops) && proxyHops > 0 && proxyHops <= 5) app.set('trust proxy', proxyHops);
  app.use('/api/collab', (req, res, next) => {
    const origin = req.get('Origin');
    res.set('Cache-Control', 'no-store');
    if (!canUseOrigin(origin, req.get('Host'))) { res.sendStatus(403); return; }
    if (origin) {
      res.vary('Origin');
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.set('Access-Control-Allow-Headers', 'Content-Type');
    }
    if (req.method === 'OPTIONS') { res.sendStatus(204); return; }
    next();
  });
  app.use(express.json({ limit: '2mb' }));
  // The standard parser error handler may print a fragment of malformed JSON.
  // Respond generically instead for the gated endpoint without logging the body.
  const selfHostCreateParserError: ErrorRequestHandler = (error, req, res, next) => {
    if (STUDIO_ENABLED && hostCreateDigest && req.method === 'POST' && SELF_HOST_CREATE_ROUTE.test(req.path)) {
      res.status(403).json({ error: SELF_HOST_CREATE_ERROR });
      return;
    }
    next(error);
  };
  app.use(selfHostCreateParserError);

  app.get('/api/health', (_req, res) => {
    if (hostCreateDigest) res.set('Cache-Control', 'no-store');
    res.json({ ok: true, rooms: rooms.size, ...(STUDIO_ENABLED && hostCreateDigest ? { hostCreateKeyRequired: true } : {}) });
  });

  // Create a new server-authoritative multiplayer studio session room
  if (!STUDIO_ENABLED) app.use('/api/collab', (_req,res)=>{ res.sendStatus(404); });
  app.post('/api/collab/sessions', (req, res) => {
    if (!authorizeHostCreate(req.body)) {
      res.status(403).json({ error: SELF_HOST_CREATE_ERROR });
      return;
    }
    if (!allowCreate(req.ip ?? req.socket.remoteAddress ?? 'unknown', Date.now())) {
      res.set('Retry-After', '60').status(429).json({ error: 'Too many new rooms. Try again in a minute.' });
      return;
    }
    if (!ensureRoomCapacity()) {
      res.status(503).json({ error: 'Maximum concurrent multiplayer rooms reached.' });
      return;
    }

    let code = generateRoomCode();
    while (rooms.has(code)) {
      code = generateRoomCode();
    }

    const snapshot = inspectPortableStudioDraft(req.body?.snapshot);
    if (!snapshot || Buffer.byteLength(JSON.stringify(snapshot)) > MAX_WS_PAYLOAD_BYTES - 8192) {
      res.status(400).json({ error: 'The shared project is invalid or exceeds the live session size limit.' });
      return;
    }
    const now = Date.now();
    const room: CollabRoom = {
      code,
      discordRoomId: 'studio_' + crypto.randomBytes(12).toString('hex'),
      epoch: crypto.randomBytes(16).toString('hex'),
      createdAt: now,
      lastActivityAt: now,
      version: 1,
      snapshot,
      peers: new Map(),
      acceptedOperations: new Map(),
      assetOffers: new Map(),
      spentAssetOfferIds: new Set(),
      resumed: new Map(),
    };
    rooms.set(code, room);

    res.status(201).json({
      roomCode: code,
      createdAt: now,
      peerCount: 0,
      version: room.version,
    });
  });

  const httpServer = http.createServer(app);

  // Mount WebSocket multiplayer engine on /ws/collab on the same HTTP server (port 3000)
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
  });

  httpServer.on('upgrade', (request, socket, head) => {
    const reqUrl = request.url || '/';
    let pathname = '/';
    try {
      pathname = new URL(reqUrl, 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }

    if (pathname !== '/ws/collab') {
      return;
    }

    if (!STUDIO_ENABLED || !canUseOrigin(request.headers.origin, request.headers.host)) { socket.destroy(); return; }
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  });

  let pendingJoins = 0;
  wss.on('connection', (ws) => {
    ws.on('error', () => { /* close handles room cleanup */ });
    if (pendingJoins >= PENDING_JOIN_LIMIT) { ws.close(1013, 'Too many pending joins'); return; }
    pendingJoins += 1;
    let pending = true;
    const deadline = setTimeout(() => { ws.terminate(); }, 8_000);
    const completeJoin = () => {
      if (!pending) return;
      pending = false;
      pendingJoins -= 1;
      clearTimeout(deadline);
    };
    ws.once('close', completeJoin);
    ws.once('message', (raw, isBinary) => {
      completeJoin();
      if (isBinary || raw.toString().length > 512) { ws.close(1008, 'Invalid join'); return; }
      let hello: Record<string, unknown> | null = null;
      try { hello = objectValue(JSON.parse(raw.toString())); } catch { /* reject below */ }
      if (hello?.type === 'room:join-discord') {
        if (!DISCORD_INVITES_ENABLED || Object.keys(hello).length !== 3 ||
            typeof hello.displayName !== 'string' || !Object.hasOwn(hello, 'ticket')) {
          ws.close(1008, 'Invalid join'); return;
        }
        const grant = discordTickets.take(hello.ticket, Date.now());
        const room = grant && rooms.get(grant.roomId);
        const liveHost = room && [...room.peers.values()].find(peer => peer.info.isHost && !peer.discordGuest);
        if (!grant || !room || !liveHost || liveHost.ws !== grant.owner || liveHost.ws.readyState !== WebSocket.OPEN) {
          sendJson(ws, { type: 'error', message: 'The Discord invitation has expired or was already used.' });
          ws.close(1008, 'Discord invitation unavailable'); return;
        }
        joinRoom(ws, room.code, sanitizeDisplayName(hello.displayName, 'Studio Guest'), undefined, undefined, true);
        return;
      }
      if (hello?.type !== 'room:join' || typeof hello.roomCode !== 'string') {
        ws.close(1008, 'Invalid join'); return;
      }
      const resume = hello.resumeToken;
      if (resume !== undefined && (typeof resume !== 'string' || !RESUME_TOKEN_PATTERN.test(resume))) {
        ws.close(1008, 'Invalid resume token'); return;
      }
      const assetProtocol = hello.assetProtocol === ASSET_PROTOCOL_VERSION ? ASSET_PROTOCOL_VERSION : undefined;
      joinRoom(ws, hello.roomCode.trim(), sanitizeDisplayName(hello.displayName, 'Studio Guest'), resume, assetProtocol);
    });
  });

  function joinRoom(ws: WebSocket, roomCode: string, displayName: string, resume?: string,
    assetProtocol?: typeof ASSET_PROTOCOL_VERSION, discordGuest = false): void {
    if (!ROOM_CODE_PATTERN.test(roomCode)) {
      sendJson(ws, { type: 'error', message: 'Invalid session code.' });
      ws.close(1008, 'Invalid session code');
      return;
    }
    const room = rooms.get(roomCode);
    if (!room || (room.peers.size === 0 && Date.now() - room.lastActivityAt > ROOM_IDLE_TTL_MS)) {
      if (room) rooms.delete(roomCode);
      sendJson(ws, { type: 'error', message: 'The studio session was not found or has expired.' });
      ws.close(1008, 'Room not found');
      return;
    }

    const now = Date.now();
    let activeResume: ConnectedPeer | undefined;
    let offlineResume: { info: CollabPeer; expiresAt: number } | undefined;
    if (resume) {
      activeResume = [...room.peers.values()].find(peer => peer.resumeToken === resume);
      offlineResume = room.resumed.get(resume);
      if (!activeResume && (!offlineResume || offlineResume.expiresAt <= now)) {
        if (offlineResume) room.resumed.delete(resume);
        sendJson(ws, { type: 'error', message: 'Your connection expired. Rejoin with the studio invite.' });
        ws.close(4001, 'Resume expired');
        return;
      }
    }
    if (!activeResume && room.peers.size >= MAX_PEERS_PER_ROOM) {
      sendJson(ws, { type: 'error', message: 'This studio is full (six people total).' });
      ws.close(1013, 'Room full');
      return;
    }
    const resumedInfo = activeResume?.info ?? offlineResume?.info;
    const peerId = resumedInfo?.id ?? ('peer_' + crypto.randomBytes(6).toString('hex'));
    const resumeToken = discordGuest ? null : (resume ?? crypto.randomBytes(24).toString('base64url'));
    if (activeResume) {
      pruneAssetOffers(room, now, activeResume.ws);
      room.peers.delete(peerId);
      if (activeResume.info.isHost) revokeDiscordHost(room, activeResume.ws);
      broadcast(room, { type: 'peer:left', peerId, peers: getRoomPeerList(room) });
      activeResume.ws.close(4000, 'Connection replaced');
    }
    if (offlineResume && resume) room.resumed.delete(resume);
    const colorOccupied = [...room.peers.values()].some(peer => peer.info.color === resumedInfo?.color);
    const peerInfo: StudioPeer = {
      id: peerId,
      name: displayName,
      color: resumedInfo && !colorOccupied ? resumedInfo.color : pickPeerColor(room),
      isHost: !discordGuest && (activeResume?.info.isHost || room.peers.size === 0),
      joinedAt: resumedInfo?.joinedAt ?? now,
      ...(!discordGuest && assetProtocol === ASSET_PROTOCOL_VERSION ? { assetProtocol } : {}),
      cursor: null,
      selectedTrackId: null,
      lastActiveAt: now,
    };

    room.peers.set(peerId, {
      info: peerInfo, ws, relayWindow: now, relayCount: 0, cursorSequence: 0, alive: true, resumeToken, discordGuest,
    });
    ws.on('pong', () => {
      const peer = room.peers.get(peerId);
      if (peer?.ws === ws) peer.alive = true;
    });
    room.lastActivityAt = now;

    // 1) Initial authoritative room sync to the joining client
    if (discordGuest) {
      sendJson(ws, {
        type: 'room:init-discord', roomId: room.discordRoomId, peerId, version: room.version,
        peers: getRoomPeerList(room), snapshot: room.snapshot,
      });
    } else if (resumeToken) sendJson(ws, {
      type: 'room:init',
      roomCode: room.code,
      roomEpoch: room.epoch,
      peerId,
      version: room.version,
      peers: getRoomPeerList(room),
      snapshot: room.snapshot,
      iceServers: roomIceServers(peerId, now),
      resumeToken,
    });

    // 2) Presence broadcast to all existing peers in the room
    broadcast(
      room,
      {
        type: 'peer:joined',
        peer: peerInfo,
        peers: getRoomPeerList(room),
      },
      peerId,
    );

    ws.on('message', (rawData, isBinary) => {
      if (isBinary) return; // Audio bytes never traverse signaling.
      const currentRoom = rooms.get(roomCode);
      const self = currentRoom?.peers.get(peerId);
      if (!currentRoom || self?.ws !== ws) return;

      let msg: Exclude<ClientToServerMessage, {type: 'cursor:move'}> |
        { type: 'rtc:signal'; targetPeerId?: unknown; signal?: unknown } |
        { type: 'state:sync-request' } |
        { type: 'room:discord-ticket'; requestId?: unknown } |
        { type: 'room:discord-ticket-revoke' } |
        { type: 'asset:offer'; targetPeerId?: unknown; offerId?: unknown; draft?: unknown } |
        { type: 'asset:answer'; ref?: unknown; decision?: unknown } |
        { type: 'cursor:move'; cursor?: unknown; selectedTrackId?: unknown; sequence?: unknown; excludePeerIds?: unknown };
      try {
        const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8');
        msg = JSON.parse(text) as typeof msg;
      } catch {
        return;
      }

      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
      currentRoom.lastActivityAt = Date.now();
      self.info.lastActiveAt = currentRoom.lastActivityAt;

      switch (msg.type) {
        case 'room:discord-ticket': {
          if (typeof msg.requestId !== 'string' || !msg.requestId.length || msg.requestId.length > 48 ||
              /[^a-zA-Z0-9_-]/.test(msg.requestId) || Object.keys(msg).length !== 2) return;
          const grant = DISCORD_INVITES_ENABLED && self.info.isHost && !self.discordGuest &&
            currentRoom.peers.size < MAX_PEERS_PER_ROOM
            ? discordTickets.issue(currentRoom.code, ws, Date.now()) : null;
          if (grant) sendJson(ws, { type: 'room:discord-ticket', requestId: msg.requestId, ...grant });
          else sendJson(ws, { type: 'room:discord-ticket-denied', requestId: msg.requestId,
            message: 'A Discord invitation cannot be created right now.' });
          break;
        }
        case 'room:discord-ticket-revoke': {
          if (!DISCORD_INVITES_ENABLED || !self.info.isHost || self.discordGuest ||
              Object.keys(msg).length !== 1) return;
          discordTickets.revoke(ws);
          sendJson(ws, { type: 'room:discord-ticket-revoked' });
          break;
        }
        case 'asset:offer': {
          if (!self.info.isHost || self.info.assetProtocol !== ASSET_PROTOCOL_VERSION ||
              typeof msg.targetPeerId !== 'string' || msg.targetPeerId === peerId ||
              !isAssetOfferId(msg.offerId) ||
              Object.keys(msg).length !== 4) return;
          const target = currentRoom.peers.get(msg.targetPeerId);
          if (!target || target.info.assetProtocol !== ASSET_PROTOCOL_VERSION ||
              target.ws.readyState !== WebSocket.OPEN || target.ws.bufferedAmount > MAX_SOCKET_BACKLOG_BYTES) return;
          const now = Date.now();
          pruneAssetOffers(currentRoom, now);
          if (currentRoom.spentAssetOfferIds.has(msg.offerId) ||
              currentRoom.spentAssetOfferIds.size >= MAX_ASSET_OFFERS_PER_ROOM ||
              [...currentRoom.assetOffers.values()].some(offer => offer.guestId === msg.targetPeerId)) return;
          const draft = inspectSharedWavDraft(msg.draft);
          if (!draft || !isDeepStrictEqual(draft.snapshot, currentRoom.snapshot)) return;
          const ref: StudioWavOfferRef = {
            roomCode: currentRoom.code, roomEpoch: currentRoom.epoch, revision: currentRoom.version,
            peerId, offerId: msg.offerId,
          };
          const expiresAt = now + ASSET_OFFER_TTL_MS;
          currentRoom.spentAssetOfferIds.add(ref.offerId);
          // Retain metadata-only authorization, not the draft, paths or audio.
          currentRoom.assetOffers.set(ref.offerId, {
            ref, expiresAt, hostSocket: ws, guestSocket: target.ws, guestId: target.info.id,
          });
          sendJson(target.ws, { type: 'asset:offer', fromPeerId: peerId, grant: { ref, expiresAt, draft } });
          break;
        }
        case 'asset:answer': {
          if (self.info.assetProtocol !== ASSET_PROTOCOL_VERSION ||
              (msg.decision !== 'accept' && msg.decision !== 'decline') || Object.keys(msg).length !== 3) return;
          const given = objectValue(msg.ref);
          if (!given || !isAssetOfferId(given.offerId)) return;
          pruneAssetOffers(currentRoom, Date.now());
          const offer = currentRoom.assetOffers.get(given.offerId);
          if (!offer || offer.guestId !== peerId || offer.guestSocket !== ws ||
              !exactAssetRef(msg.ref, offer.ref)) return;
          currentRoom.assetOffers.delete(offer.ref.offerId);
          sendJson(offer.hostSocket, { type: 'asset:answer', fromPeerId: peerId, ref: offer.ref, decision: msg.decision });
          break;
        }
        case 'rtc:signal': {
          const now = Date.now();
          if (now - self.relayWindow >= 10_000) { self.relayWindow = now; self.relayCount = 0; }
          if (++self.relayCount > 128) return;
          if (self.discordGuest || typeof msg.targetPeerId !== 'string' || msg.targetPeerId === peerId) return;
          const target = currentRoom.peers.get(msg.targetPeerId);
          const signal = target && !target.discordGuest && sanitizeRelaySignal(msg.signal);
          if (target && signal) sendJson(target.ws, { type: 'rtc:signal', fromPeerId: peerId, signal });
          break;
        }
        case 'state:sync-request': {
          sendJson(ws, { type: 'state:resync', version: currentRoom.version, snapshot: currentRoom.snapshot, reason: 'requested' });
          break;
        }
        case 'ping': {
          sendJson(ws, { type: 'pong', ts: Number(msg.ts) || Date.now() });
          break;
        }
        case 'peer:rename': {
          self.info.name = sanitizeDisplayName(msg.name, self.info.name);
          broadcast(currentRoom, {
            type: 'peer:updated',
            peer: self.info,
          });
          break;
        }
        case 'cursor:move': {
          const sequence = msg.sequence;
          if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence <= self.cursorSequence) return;
          const safeCursor = msg.cursor === null ? null : sanitizeCursorPayload(msg.cursor);
          if (msg.cursor !== null && !safeCursor) return;
          self.cursorSequence = sequence;
          self.info.cursor = safeCursor;
          if (safeCursor === null || msg.selectedTrackId === null) self.info.selectedTrackId = null;
          else if (typeof msg.selectedTrackId === 'string' && msg.selectedTrackId.length <= 64) {
            self.info.selectedTrackId = msg.selectedTrackId;
          }
          const skip = new Set<string>();
          if (!self.discordGuest && Array.isArray(msg.excludePeerIds) && msg.excludePeerIds.length <= MAX_PEERS_PER_ROOM - 1) {
            for (const id of msg.excludePeerIds) {
              const target = typeof id === 'string' ? currentRoom.peers.get(id) : undefined;
              if (target && !target.discordGuest) skip.add(target.info.id);
            }
          }
          broadcast(currentRoom, {
            type: 'cursor:moved',
            peerId,
            name: self.info.name,
            color: self.info.color,
            cursor: safeCursor,
            sequence,
            selectedTrackId: self.info.selectedTrackId,
          }, peerId, skip);
          break;
        }
        case 'state:patch': {
          const wireOperationId = (msg as { operationId?: unknown }).operationId;
          const operationId = typeof wireOperationId === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(wireOperationId)
            ? wireOperationId : undefined;
          if (wireOperationId !== undefined && !operationId) return;
          const safeDelta = validateSnapshotDelta(msg.delta);
          if (!safeDelta) return;
          const safeLabel = sanitizeDisplayName(msg.label, 'Project Edit');
          const hash = operationId ? crypto.createHash('sha256').update(
            JSON.stringify([msg.baseVersion, safeLabel, safeDelta]),
          ).digest('hex') : '';
          const existing = operationId && currentRoom.acceptedOperations.get(operationId);
          if (existing && existing.hash === hash) {
            sendJson(ws, { type: 'state:ack', version: existing.version, operationId });
            return;
          }
          if (existing || !Number.isSafeInteger(msg.baseVersion) || msg.baseVersion !== currentRoom.version) {
            sendJson(ws, {
              type: 'state:resync', version: currentRoom.version, snapshot: currentRoom.snapshot,
              operationId, reason: 'version-conflict',
            });
            return;
          }

          let nextSnapshot: DawHistorySnapshot;
          if (!currentRoom.snapshot) {
            // Initialize room snapshot if host sends full initial state
            if (
              typeof safeDelta.projectTitle === 'string' &&
              typeof safeDelta.bpm === 'number' &&
              Array.isArray(safeDelta.tracks) &&
              Array.isArray(safeDelta.regions)
            ) {
              nextSnapshot = safeDelta as DawHistorySnapshot;
            } else {
              return;
            }
          } else {
            nextSnapshot = applySnapshotDelta(currentRoom.snapshot, safeDelta);
          }

          const portable = inspectPortableStudioDraft(nextSnapshot);
          if (!portable || Buffer.byteLength(JSON.stringify(portable)) > MAX_WS_PAYLOAD_BYTES - 8192) {
            sendJson(ws, { type: 'error', message: 'That edit cannot be shared with the studio.' });
            return;
          }
          currentRoom.snapshot = portable;
          currentRoom.version += 1;
          currentRoom.assetOffers.clear();
          if (operationId) {
            currentRoom.acceptedOperations.set(operationId, { version: currentRoom.version, hash });
            if (currentRoom.acceptedOperations.size > 512) {
              const oldest = currentRoom.acceptedOperations.keys().next().value;
              if (oldest) currentRoom.acceptedOperations.delete(oldest);
            }
          }

          sendJson(ws, { type: 'state:ack', version: currentRoom.version, operationId });
          broadcast(
            currentRoom,
            {
              type: 'state:updated',
              version: currentRoom.version,
              senderId: peerId,
              senderName: self.info.name,
              label: safeLabel,
              delta: safeDelta,
            },
            peerId,
          );
          break;
        }
      }
    });

    ws.on('close', () => {
      const currentRoom = rooms.get(roomCode);
      const self = currentRoom?.peers.get(peerId);
      if (!currentRoom || self?.ws !== ws) return;
      if (self.resumeToken && self.ws.readyState === WebSocket.CLOSED) {
        const resumeNow = Date.now();
        for (const [token, item] of currentRoom.resumed) {
          if (resumeNow >= item.expiresAt) currentRoom.resumed.delete(token);
        }
        if (currentRoom.resumed.size >= MAX_RESUMABLE_PEERS) {
          const oldest = currentRoom.resumed.keys().next().value;
          if (oldest) currentRoom.resumed.delete(oldest);
        }
        currentRoom.resumed.set(self.resumeToken, { info: self.info, expiresAt: resumeNow + RESUME_TTL_MS });
      }
      const wasHost = self.info.isHost;
      pruneAssetOffers(currentRoom, Date.now(), ws);
      currentRoom.peers.delete(peerId);
      if (wasHost) revokeDiscordHost(currentRoom, ws);
      const nextHost = [...currentRoom.peers.values()].find(peer => !peer.discordGuest);
      if (wasHost && nextHost) nextHost.info.isHost = true;
      currentRoom.lastActivityAt = Date.now();
      broadcast(currentRoom, {
        type: 'peer:left',
        peerId,
        peers: getRoomPeerList(currentRoom),
      });
    });

  }

  function revokeDiscordHost(room: CollabRoom, hostSocket: WebSocket): void {
    discordTickets.revoke(hostSocket);
    for (const [id, peer] of room.peers) {
      if (!peer.discordGuest) continue;
      room.peers.delete(id);
      peer.ws.close(4003, 'Discord invitation host left');
      broadcast(room, { type: 'peer:left', peerId: id, peers: getRoomPeerList(room) });
    }
  }

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('/{*splat}', (_req, res) => {
      const indexHtml = path.join(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(404).send('Build output not found. Run npm run build first.');
      }
    });
  }

  const heartbeat = setInterval(() => {
    for (const room of rooms.values()) {
      pruneAssetOffers(room, Date.now());
      for (const peer of room.peers.values()) {
        if (!peer.alive) { peer.ws.terminate(); continue; }
        if (peer.ws.readyState !== WebSocket.OPEN) continue;
        peer.alive = false;
        peer.ws.ping();
      }
    }
  }, 25_000);
  heartbeat.unref();
  httpServer.once('close', () => clearInterval(heartbeat));
  httpServer.listen(PORT, HOST, () => {
    const address = httpServer.address();
    const port = typeof address === 'object' && address ? address.port : PORT;
    console.log(`MONOLITH DAW server + realtime collab WS running on http://${HOST}:${port}`);
  });
}

void startServer();
