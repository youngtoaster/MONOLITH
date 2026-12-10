import { MULTIPLAYER_ENABLED } from './src/utils/features.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import type { DawHistorySnapshot } from './src/utils/commandHistory.ts';
import {
  PEER_COLOR_PALETTE,
  applySnapshotDelta,
  isValidRoomCode,
  sanitizeCursorPayload,
  sanitizeDisplayName,
  validateSnapshotDelta,
  type ClientToServerMessage,
  type CollabPeer,
  type ServerToClientMessage,
} from './src/utils/collabProtocol.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_ROOMS = 200;
const MAX_PEERS_PER_ROOM = 16;
const ROOM_IDLE_TTL_MS = 30 * 60 * 1000;
const MAX_WS_PAYLOAD_BYTES = 2 * 1024 * 1024;

interface ConnectedPeer {
  info: CollabPeer;
  ws: WebSocket;
}

interface CollabRoom {
  code: string;
  createdAt: number;
  lastActivityAt: number;
  version: number;
  snapshot: DawHistorySnapshot | null;
  peers: Map<string, ConnectedPeer>;
}

const rooms = new Map<string, CollabRoom>();

function generateRoomCode(): string {
  const token = crypto.randomBytes(4).toString('hex').toUpperCase();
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

function sendJson(ws: WebSocket, msg: ServerToClientMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function broadcast(room: CollabRoom, msg: ServerToClientMessage, excludePeerId?: string): void {
  const encoded = JSON.stringify(msg);
  for (const [pid, peer] of room.peers.entries()) {
    if (excludePeerId && pid === excludePeerId) continue;
    if (peer.ws.readyState === WebSocket.OPEN) {
      peer.ws.send(encoded);
    }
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
  app.use(express.json({ limit: '2mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, rooms: rooms.size });
  });

  // Create a new server-authoritative multiplayer studio session room
  if (!MULTIPLAYER_ENABLED) app.use('/api/collab', (_req,res)=>{ res.sendStatus(404); });
  app.post('/api/collab/sessions', (req, res) => {
    if (!ensureRoomCapacity()) {
      res.status(503).json({ error: 'Maximum concurrent multiplayer rooms reached.' });
      return;
    }

    let code = generateRoomCode();
    while (rooms.has(code)) {
      code = generateRoomCode();
    }

    const rawSnapshot = req.body?.snapshot;
    const validated = validateSnapshotDelta(rawSnapshot);
    const hasFullSnapshot =
      validated &&
      typeof validated.projectTitle === 'string' &&
      typeof validated.bpm === 'number' &&
      Array.isArray(validated.tracks) &&
      Array.isArray(validated.regions);

    const now = Date.now();
    const room: CollabRoom = {
      code,
      createdAt: now,
      lastActivityAt: now,
      version: hasFullSnapshot ? 1 : 0,
      snapshot: hasFullSnapshot ? (validated as DawHistorySnapshot) : null,
      peers: new Map(),
    };
    rooms.set(code, room);

    res.status(201).json({
      roomCode: code,
      createdAt: now,
      peerCount: 0,
      version: room.version,
    });
  });

  // Inspect whether an invite code refers to an active room
  app.get('/api/collab/sessions/:code', (req, res) => {
    const code = String(req.params.code || '').trim();
    if (!isValidRoomCode(code)) {
      res.status(400).json({ error: 'Invalid session code format.' });
      return;
    }
    const room = rooms.get(code);
    if (!room) {
      res.status(404).json({ exists: false, error: 'Session room not found.' });
      return;
    }
    res.json({
      exists: true,
      roomCode: room.code,
      peerCount: room.peers.size,
      projectTitle: room.snapshot?.projectTitle ?? 'Monolith Studio Session',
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

    if (!MULTIPLAYER_ENABLED) { socket.destroy(); return; }
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  });

  wss.on('connection', (ws, request) => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(request.url || '/ws/collab', 'http://localhost');
    } catch {
      ws.close(1008, 'Malformed request URL');
      return;
    }

    const roomCode = (parsedUrl.searchParams.get('room') || '').trim();
    const displayName = sanitizeDisplayName(parsedUrl.searchParams.get('name'), 'Studio Guest');
    const createFlag = parsedUrl.searchParams.get('create') === '1';

    if (!isValidRoomCode(roomCode)) {
      sendJson(ws, { type: 'error', message: 'Invalid session code.' });
      ws.close(1008, 'Invalid session code');
      return;
    }

    let room = rooms.get(roomCode);
    if (!room) {
      if (!createFlag) {
        sendJson(ws, {
          type: 'error',
          message: `Session "${roomCode}" was not found or has expired.`,
        });
        ws.close(1008, 'Room not found');
        return;
      }
      if (!ensureRoomCapacity()) {
        sendJson(ws, { type: 'error', message: 'Server room capacity reached.' });
        ws.close(1013, 'Capacity reached');
        return;
      }
      const now = Date.now();
      room = {
        code: roomCode,
        createdAt: now,
        lastActivityAt: now,
        version: 0,
        snapshot: null,
        peers: new Map(),
      };
      rooms.set(roomCode, room);
    }

    if (room.peers.size >= MAX_PEERS_PER_ROOM) {
      sendJson(ws, { type: 'error', message: 'Session is full (16 collaborators max).' });
      ws.close(1013, 'Room full');
      return;
    }

    const peerId = `peer_${crypto.randomBytes(6).toString('hex')}`;
    const now = Date.now();
    const peerInfo: CollabPeer = {
      id: peerId,
      name: displayName,
      color: pickPeerColor(room),
      isHost: room.peers.size === 0,
      joinedAt: now,
      cursor: null,
      selectedTrackId: null,
      lastActiveAt: now,
    };

    room.peers.set(peerId, { info: peerInfo, ws });
    room.lastActivityAt = now;

    // 1) Initial authoritative room sync to the joining client
    sendJson(ws, {
      type: 'room:init',
      roomCode: room.code,
      peerId,
      version: room.version,
      peers: getRoomPeerList(room),
      snapshot: room.snapshot,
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

    ws.on('message', (rawData) => {
      const currentRoom = rooms.get(roomCode);
      const self = currentRoom?.peers.get(peerId);
      if (!currentRoom || !self) return;

      let msg: ClientToServerMessage;
      try {
        const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8');
        msg = JSON.parse(text) as ClientToServerMessage;
      } catch {
        return;
      }

      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
      currentRoom.lastActivityAt = Date.now();
      self.info.lastActiveAt = currentRoom.lastActivityAt;

      switch (msg.type) {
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
          const safeCursor = sanitizeCursorPayload(msg.cursor);
          if (!safeCursor) return;
          self.info.cursor = safeCursor;
          if (typeof msg.selectedTrackId === 'string' && msg.selectedTrackId.length <= 64) {
            self.info.selectedTrackId = msg.selectedTrackId;
          } else if (msg.selectedTrackId === null) {
            self.info.selectedTrackId = null;
          }
          broadcast(
            currentRoom,
            {
              type: 'cursor:moved',
              peerId,
              name: self.info.name,
              color: self.info.color,
              cursor: safeCursor,
              selectedTrackId: self.info.selectedTrackId,
            },
            peerId,
          );
          break;
        }
        case 'state:patch': {
          const safeDelta = validateSnapshotDelta(msg.delta);
          if (!safeDelta) return;

          if (!currentRoom.snapshot) {
            // Initialize room snapshot if host sends full initial state
            if (
              typeof safeDelta.projectTitle === 'string' &&
              typeof safeDelta.bpm === 'number' &&
              Array.isArray(safeDelta.tracks) &&
              Array.isArray(safeDelta.regions)
            ) {
              currentRoom.snapshot = safeDelta as DawHistorySnapshot;
            } else {
              return;
            }
          } else {
            currentRoom.snapshot = applySnapshotDelta(currentRoom.snapshot, safeDelta);
          }

          currentRoom.version += 1;
          const safeLabel = sanitizeDisplayName(msg.label, 'Project Edit');

          sendJson(ws, { type: 'state:ack', version: currentRoom.version });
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
      if (!currentRoom) return;
      currentRoom.peers.delete(peerId);
      currentRoom.lastActivityAt = Date.now();
      broadcast(currentRoom, {
        type: 'peer:left',
        peerId,
        peers: getRoomPeerList(currentRoom),
      });
    });

    ws.on('error', () => {
      // Handled by close event
    });
  });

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

  httpServer.listen(PORT, HOST, () => {
    console.log(`MONOLITH DAW server + realtime collab WS running on http://${HOST}:${PORT}`);
  });
}

void startServer();
