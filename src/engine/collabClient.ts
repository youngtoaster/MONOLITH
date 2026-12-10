import { MULTIPLAYER_ENABLED } from '../utils/features';
import type { DawHistorySnapshot } from '../utils/commandHistory';
import {
  computeSnapshotDelta,
  extractRoomCode,
  sanitizeDisplayName,
  type ClientToServerMessage,
  type CollabCursorPayload,
  type CollabPeer,
  type CollabSnapshotDelta,
  type ServerToClientMessage,
} from '../utils/collabProtocol';

export type CollabConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface CollabActivityEvent {
  senderName: string;
  label: string;
  at: number;
}

export interface CollabClientCallbacks {
  getLocalSnapshot: () => DawHistorySnapshot;
  onStatusChange: (status: CollabConnectionStatus, error?: string | null) => void;
  onRoomInit: (payload: {
    roomCode: string;
    peerId: string;
    version: number;
    peers: CollabPeer[];
    snapshot: DawHistorySnapshot | null;
  }) => void;
  onPeersChange: (peers: CollabPeer[]) => void;
  onPeerUpdated?: (peer: CollabPeer) => void;
  onCursorMoved: (payload: {
    peerId: string;
    name: string;
    color: string;
    cursor: CollabCursorPayload;
    selectedTrackId?: string | null;
  }) => void;
  onRemoteStateUpdated: (payload: {
    version: number;
    senderId: string;
    senderName: string;
    label: string;
    delta: CollabSnapshotDelta;
  }) => void;
}

function resolveWsUrl(roomCode: string, displayName: string, create: boolean): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const host = window.location.host;
  const params = new URLSearchParams({
    room: roomCode,
    name: sanitizeDisplayName(displayName, 'Producer'),
  });
  if (create) params.set('create', '1');
  return `${protocol}//${host}/ws/collab?${params.toString()}`;
}

export class RealtimeCollabClient {
  private ws: WebSocket | null = null;
  private callbacks: CollabClientCallbacks | null = null;
  private roomCode: string | null = null;
  private displayName = 'Producer';
  private serverVersion = 0;
  private lastSyncedSnapshot: DawHistorySnapshot | null = null;
  private isApplyingRemote = false;
  private manualDisconnect = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private pendingPatches: Array<{ label: string; delta: CollabSnapshotDelta }> = [];
  private lastCursorSentAt = 0;
  private queuedCursor: { cursor: CollabCursorPayload; selectedTrackId?: string | null } | null = null;
  private cursorFlushTimer: ReturnType<typeof setTimeout> | null = null;

  public bind(callbacks: CollabClientCallbacks): void {
    this.callbacks = callbacks;
  }

  public isRemoteApplying(): boolean {
    return this.isApplyingRemote;
  }

  public isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  public getRoomCode(): string | null {
    return this.roomCode;
  }

  public async createSession(
    displayName: string,
    initialSnapshot: DawHistorySnapshot,
  ): Promise<{ roomCode: string; inviteUrl: string }> {
    if (!MULTIPLAYER_ENABLED) throw new Error('Multiplayer is disabled.');
    this.displayName = sanitizeDisplayName(displayName, 'Host');
    const resp = await fetch('/api/collab/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshot: initialSnapshot }),
    });
    if (!resp.ok) {
      const errData = (await resp.json().catch(() => null)) as { error?: string } | null;
      throw new Error(errData?.error || 'Failed to create multiplayer session.');
    }
    const data = (await resp.json()) as { roomCode: string };
    this.lastSyncedSnapshot = initialSnapshot;
    await this.connectToRoom(data.roomCode, this.displayName, false);
    const inviteUrl = `${window.location.origin}/?session=${encodeURIComponent(data.roomCode)}`;
    return { roomCode: data.roomCode, inviteUrl };
  }

  public async joinSession(
    roomInput: string,
    displayName: string,
  ): Promise<{ roomCode: string; inviteUrl: string }> {
    if (!MULTIPLAYER_ENABLED) throw new Error('Multiplayer is disabled.');
    const code = extractRoomCode(roomInput);
    if (!code) {
      throw new Error('Enter a valid session code or invite link.');
    }
    this.displayName = sanitizeDisplayName(displayName, 'Guest');
    const check = await fetch(`/api/collab/sessions/${encodeURIComponent(code)}`);
    if (!check.ok) {
      const errData = (await check.json().catch(() => null)) as { error?: string } | null;
      throw new Error(errData?.error || `Session "${code}" was not found.`);
    }
    await this.connectToRoom(code, this.displayName, false);
    const inviteUrl = `${window.location.origin}/?session=${encodeURIComponent(code)}`;
    return { roomCode: code, inviteUrl };
  }

  private connectToRoom(roomCode: string, displayName: string, create: boolean): Promise<void> {
    this.cleanupSocketOnly();
    this.manualDisconnect = false;
    this.roomCode = roomCode;
    this.displayName = sanitizeDisplayName(displayName, 'Producer');
    this.callbacks?.onStatusChange(this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting', null);

    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(resolveWsUrl(roomCode, this.displayName, create));
      this.ws = ws;

      ws.onopen = () => {
        this.reconnectAttempts = 0;
        this.callbacks?.onStatusChange('connected', null);
      };

      ws.onmessage = (event) => {
        let msg: ServerToClientMessage;
        try {
          msg = JSON.parse(String(event.data)) as ServerToClientMessage;
        } catch {
          return;
        }
        if (!msg || typeof msg.type !== 'string') return;

        switch (msg.type) {
          case 'room:init': {
            this.serverVersion = msg.version;
            if (msg.snapshot) {
              this.lastSyncedSnapshot = msg.snapshot;
              this.isApplyingRemote = true;
              try {
                this.callbacks?.onRoomInit(msg);
              } finally {
                this.isApplyingRemote = false;
              }
            } else {
              // Room had no snapshot yet; push host's current state immediately
              const local = this.callbacks?.getLocalSnapshot();
              this.callbacks?.onRoomInit(msg);
              if (local) {
                this.lastSyncedSnapshot = local;
                this.sendRaw({
                  type: 'state:patch',
                  baseVersion: this.serverVersion,
                  label: 'Initialize Session',
                  delta: local,
                });
              }
            }
            this.flushPendingPatches();
            if (!settled) {
              settled = true;
              resolve();
            }
            break;
          }
          case 'peer:joined':
          case 'peer:left': {
            this.callbacks?.onPeersChange(msg.peers);
            break;
          }
          case 'peer:updated': {
            this.callbacks?.onPeerUpdated?.(msg.peer);
            break;
          }
          case 'cursor:moved': {
            this.callbacks?.onCursorMoved(msg);
            break;
          }
          case 'state:ack': {
            this.serverVersion = msg.version;
            break;
          }
          case 'state:updated': {
            this.serverVersion = msg.version;
            this.isApplyingRemote = true;
            try {
              this.callbacks?.onRemoteStateUpdated(msg);
              if (this.callbacks) {
                this.lastSyncedSnapshot = this.callbacks.getLocalSnapshot();
              }
            } finally {
              this.isApplyingRemote = false;
            }
            break;
          }
          case 'error': {
            this.callbacks?.onStatusChange('disconnected', msg.message);
            if (!settled) {
              settled = true;
              reject(new Error(msg.message));
            }
            break;
          }
        }
      };

      ws.onerror = () => {
        if (!settled) {
          settled = true;
          reject(new Error('Could not connect to realtime multiplayer server.'));
        }
      };

      ws.onclose = () => {
        if (this.ws === ws) {
          this.ws = null;
        }
        if (this.manualDisconnect) {
          this.callbacks?.onStatusChange('disconnected', null);
          return;
        }
        this.scheduleReconnect();
      };
    });
  }

  private scheduleReconnect(): void {
    if (this.manualDisconnect || !this.roomCode) return;
    if (this.reconnectTimer) return;
    this.reconnectAttempts += 1;
    const delayMs = Math.min(8000, 600 * Math.pow(1.6, Math.min(this.reconnectAttempts, 6)));
    this.callbacks?.onStatusChange('reconnecting', null);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.manualDisconnect || !this.roomCode) return;
      void this.connectToRoom(this.roomCode, this.displayName, false).catch(() => {
        // onclose will reschedule
      });
    }, delayMs);
  }

  public broadcastLocalState(nextSnapshot: DawHistorySnapshot, label: string): void {
    if (this.isApplyingRemote || !this.roomCode) return;
    const delta = computeSnapshotDelta(this.lastSyncedSnapshot, nextSnapshot);
    if (!delta) return;
    this.lastSyncedSnapshot = nextSnapshot;

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendRaw({
        type: 'state:patch',
        baseVersion: this.serverVersion,
        label,
        delta,
      });
    } else {
      // Buffer while reconnecting so edits aren't dropped
      this.pendingPatches.push({ label, delta });
      if (this.pendingPatches.length > 25) {
        this.pendingPatches.shift();
      }
    }
  }

  public sendCursor(cursor: CollabCursorPayload, selectedTrackId?: string | null): void {
    if (!this.roomCode || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const now = performance.now();
    const minIntervalMs = 28; // ~35Hz smooth cursor telemetry
    if (now - this.lastCursorSentAt >= minIntervalMs) {
      this.lastCursorSentAt = now;
      this.queuedCursor = null;
      this.sendRaw({ type: 'cursor:move', cursor, selectedTrackId });
    } else {
      this.queuedCursor = { cursor, selectedTrackId };
      if (!this.cursorFlushTimer) {
        this.cursorFlushTimer = setTimeout(() => {
          this.cursorFlushTimer = null;
          if (this.queuedCursor && this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.lastCursorSentAt = performance.now();
            this.sendRaw({
              type: 'cursor:move',
              cursor: this.queuedCursor.cursor,
              selectedTrackId: this.queuedCursor.selectedTrackId,
            });
            this.queuedCursor = null;
          }
        }, minIntervalMs);
      }
    }
  }

  public renameSelf(name: string): void {
    const clean = sanitizeDisplayName(name, this.displayName);
    this.displayName = clean;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendRaw({ type: 'peer:rename', name: clean });
    }
  }

  public leaveSession(): void {
    this.manualDisconnect = true;
    this.roomCode = null;
    this.serverVersion = 0;
    this.lastSyncedSnapshot = null;
    this.pendingPatches = [];
    this.cleanupSocketOnly();
    this.callbacks?.onStatusChange('disconnected', null);
  }

  private flushPendingPatches(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    while (this.pendingPatches.length > 0) {
      const next = this.pendingPatches.shift()!;
      this.sendRaw({
        type: 'state:patch',
        baseVersion: this.serverVersion,
        label: next.label,
        delta: next.delta,
      });
    }
  }

  private sendRaw(msg: ClientToServerMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private cleanupSocketOnly(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.cursorFlushTimer) {
      clearTimeout(this.cursorFlushTimer);
      this.cursorFlushTimer = null;
    }
    this.queuedCursor = null;
    if (this.ws) {
      const wsToClose = this.ws;
      this.ws = null;
      try {
        wsToClose.onclose = null;
        wsToClose.onerror = null;
        wsToClose.onmessage = null;
        if (wsToClose.readyState === WebSocket.CONNECTING) {
          wsToClose.onopen = () => {
            try {
              wsToClose.close();
            } catch {
              // ignore close errors
            }
          };
        } else if (wsToClose.readyState === WebSocket.OPEN) {
          wsToClose.onopen = null;
          wsToClose.close();
        }
      } catch {
        // ignore close errors
      }
    }
  }
}

export const collabClient = new RealtimeCollabClient();
