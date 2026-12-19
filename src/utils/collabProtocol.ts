import type { SharedWavDraft } from './studioSharedWav';
import type { StudioWavOfferRef } from './studioSharedWavOffer';
import type { CollabRtcSignal } from './collabPeerMesh';
import { isSessionNotebook } from './sessionNotebook';
import type { DawHistorySnapshot } from './commandHistory';

export const PEER_COLOR_PALETTE = [
  '#38B2C4', // Studio Cyan
  '#E59A3C', // Warm Amber
  '#45C486', // Emerald
  '#F472B6', // Rose
  '#A78BFA', // Violet
  '#60A5FA', // Cobalt
  '#FACC15', // Gold
  '#FB7185', // Coral
] as const;

export type CollabViewArea = 'timeline' | 'inspector' | 'mixer' | 'topbar' | 'workspace';

export interface CollabCursorPayload {
  /** Normalized horizontal viewport position [0..1] */
  viewportX: number;
  /** Normalized vertical viewport position [0..1] */
  viewportY: number;
  viewArea: CollabViewArea;
  /** Beat coordinate when hovering inside ArrangeTimeline lanes */
  timelineBeat?: number | null;
  /** Track ID hovered inside ArrangeTimeline lanes */
  trackId?: string | null;
  /** Normalized vertical offset [0..1] within the hovered track lane */
  trackRelY?: number | null;
}

export interface CollabPeer {
  id: string;
  name: string;
  color: string;
  isHost: boolean;
  joinedAt: number;
  assetProtocol?: 2;
  cursor: CollabCursorPayload | null;
  selectedTrackId?: string | null;
  lastActiveAt: number;
}

export type CollabSnapshotDelta = Partial<DawHistorySnapshot>;

export type ClientToServerMessage =
  | { type: 'asset:offer'; targetPeerId: string; offerId: string; draft: SharedWavDraft }
  | { type: 'asset:answer'; ref: StudioWavOfferRef; decision: 'accept' | 'decline' }
  | { type: 'room:join-discord'; ticket: string; displayName: string }
  | { type: 'room:discord-ticket'; requestId: string }
  | { type: 'room:discord-ticket-revoke' }
  | { type: 'room:join'; roomCode: string; displayName: string; resumeToken?: string; assetProtocol?: 2 }
  | { type: 'state:sync-request' }
  | { type: 'rtc:signal'; targetPeerId: string; signal: CollabRtcSignal }
  | {
      type: 'cursor:move';
      cursor: CollabCursorPayload | null;
      sequence?: number;
      excludePeerIds?: string[];
      selectedTrackId?: string | null;
    }
  | {
      type: 'state:patch';
      baseVersion: number;
      operationId?: string;
      label: string;
      delta: CollabSnapshotDelta;
    }
  | {
      type: 'peer:rename';
      name: string;
    }
  | {
      type: 'ping';
      ts: number;
    };

export type ServerToClientMessage =
  | { type: 'room:discord-ticket'; requestId: string; ticket: string; issuedAt: number; expiresAt: number }
  | { type: 'room:discord-ticket-denied'; requestId: string }
  | { type: 'room:discord-ticket-revoked' }
  | { type: 'asset:offer'; fromPeerId: string; grant: { ref: StudioWavOfferRef; expiresAt: number; draft: SharedWavDraft } }
  | { type: 'asset:answer'; fromPeerId: string; ref: StudioWavOfferRef; decision: 'accept' | 'decline' }
  | { type: 'state:resync'; version: number; snapshot: DawHistorySnapshot | null; operationId?: string; reason: 'version-conflict' | 'requested' }
  | { type: 'rtc:signal'; fromPeerId: string; signal: CollabRtcSignal }
  | {
      type: 'room:init-discord';
      roomId: string;
      peerId: string;
      version: number;
      peers: CollabPeer[];
      snapshot: DawHistorySnapshot | null;
    }
  | {
      type: 'room:init';
      roomEpoch?: string;
      iceServers?: RTCIceServer[];
      resumeToken?: string;
      roomCode: string;
      peerId: string;
      version: number;
      peers: CollabPeer[];
      snapshot: DawHistorySnapshot | null;
    }
  | {
      type: 'peer:joined';
      peer: CollabPeer;
      peers: CollabPeer[];
    }
  | {
      type: 'peer:left';
      peerId: string;
      peers: CollabPeer[];
    }
  | {
      type: 'peer:updated';
      peer: CollabPeer;
    }
  | {
      type: 'cursor:moved';
      peerId: string;
      name: string;
      color: string;
      cursor: CollabCursorPayload | null;
      sequence?: number;
      selectedTrackId?: string | null;
    }
  | {
      type: 'state:updated';
      version: number;
      senderId: string;
      senderName: string;
      label: string;
      delta: CollabSnapshotDelta;
    }
  | {
      type: 'state:ack';
      version: number;
      operationId?: string;
    }
  | {
      type: 'error';
      message: string;
    }
  | {
      type: 'pong';
      ts: number;
    };

const ROOM_CODE_REGEX = /^[A-Za-z0-9_-]{6,32}$/;

const VALID_VIEW_AREAS: ReadonlySet<string> = new Set<CollabViewArea>([
  'timeline',
  'inspector',
  'mixer',
  'topbar',
  'workspace',
]);

const SNAPSHOT_ALLOWED_KEYS: ReadonlyArray<keyof DawHistorySnapshot> = [
  'projectTitle',
  'bpm',
  'timeSigNum',
  'timeSigDen',
  'keyRoot',
  'keyScale',
  'totalBars',
  'loopEnabled',
  'loopStartBeat',
  'loopEndBeat',
  'notebook',
  'tracks',
  'regions',
  'sourceBeats',
  'referenceTrack',
];

export function isValidRoomCode(raw: string): boolean {
  return typeof raw === 'string' && ROOM_CODE_REGEX.test(raw.trim());
}

/**
 * Extracts a validated session code from either a raw code ("MONO-AB12CD")
 * or a full invite URL ("https://.../ ?session=MONO-AB12CD").
 */
export function extractRoomCode(input: string): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (isValidRoomCode(trimmed)) {
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    const fragment = new URLSearchParams(parsed.hash.slice(1));
    const param = fragment.get('session') ?? parsed.searchParams.get('session') ?? parsed.searchParams.get('room');
    if (param && isValidRoomCode(param)) {
      return param.trim();
    }
  } catch {
    // Also support query-only strings like "?session=MONO-1234"
    const match = trimmed.match(/[?&](?:session|room)=([A-Za-z0-9_-]{6,32})/);
    if (match && isValidRoomCode(match[1])) {
      return match[1];
    }
  }
  return null;
}

export function sanitizeDisplayName(raw: unknown, fallback = 'Collaborator'): string {
  if (typeof raw !== 'string') return fallback;
  // Strip ASCII control characters and collapse whitespace
  const cleaned = raw
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 28);
  return cleaned || fallback;
}

export function sanitizeCursorPayload(raw: unknown): CollabCursorPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const vx = Number(obj.viewportX);
  const vy = Number(obj.viewportY);
  if (!Number.isFinite(vx) || !Number.isFinite(vy)) return null;

  const viewArea: CollabViewArea =
    typeof obj.viewArea === 'string' && VALID_VIEW_AREAS.has(obj.viewArea)
      ? (obj.viewArea as CollabViewArea)
      : 'workspace';

  let timelineBeat: number | null = null;
  if (obj.timelineBeat !== undefined && obj.timelineBeat !== null) {
    const b = Number(obj.timelineBeat);
    if (Number.isFinite(b)) {
      timelineBeat = Math.max(0, Math.min(4096, Math.round(b * 1000) / 1000));
    }
  }

  let trackId: string | null = null;
  if (typeof obj.trackId === 'string' && obj.trackId.length > 0 && obj.trackId.length <= 64) {
    trackId = obj.trackId;
  }

  let trackRelY: number | null = null;
  if (obj.trackRelY !== undefined && obj.trackRelY !== null) {
    const ry = Number(obj.trackRelY);
    if (Number.isFinite(ry)) {
      trackRelY = Math.max(0, Math.min(1, Math.round(ry * 1000) / 1000));
    }
  }

  return {
    viewportX: Math.max(0, Math.min(1, Math.round(vx * 10000) / 10000)),
    viewportY: Math.max(0, Math.min(1, Math.round(vy * 10000) / 10000)),
    viewArea,
    timelineBeat,
    trackId,
    trackRelY,
  };
}

/**
 * Computes a minimal field-level delta between two DAW snapshots so we only transmit
 * properties that actually changed over WebSocket.
 */
export function computeSnapshotDelta(
  prev: DawHistorySnapshot | null,
  next: DawHistorySnapshot,
): CollabSnapshotDelta | null {
  if (!prev) {
    return { ...next };
  }
  const delta: CollabSnapshotDelta = {};
  let changed = false;
  for (const key of SNAPSHOT_ALLOWED_KEYS) {
    if (JSON.stringify(prev[key]) !== JSON.stringify(next[key])) {
      (delta as Record<string, unknown>)[key] = next[key];
      changed = true;
    }
  }
  return changed ? delta : null;
}

/**
 * Validates and allowlists incoming delta fields, blocking unexpected keys or malformed primitives.
 */
export function validateSnapshotDelta(raw: unknown): CollabSnapshotDelta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const input = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  let count = 0;

  for (const key of SNAPSHOT_ALLOWED_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
    const val = input[key];
    switch (key) {
      case 'projectTitle':
        if (typeof val === 'string') {
          out[key] = val.slice(0, 120);
          count++;
        }
        break;
      case 'bpm':
        if (typeof val === 'number' && Number.isFinite(val) && val >= 20 && val <= 400) {
          out[key] = val;
          count++;
        }
        break;
      case 'timeSigNum':
      case 'timeSigDen':
        if (typeof val === 'number' && Number.isInteger(val) && val >= 1 && val <= 32) {
          out[key] = val;
          count++;
        }
        break;
      case 'totalBars':
        if (typeof val === 'number' && Number.isInteger(val) && val >= 1 && val <= 512) {
          out[key] = val;
          count++;
        }
        break;
      case 'keyRoot':
        if (typeof val === 'string' && val.length <= 4) {
          out[key] = val;
          count++;
        }
        break;
      case 'keyScale':
        if (
          val === 'Major' ||
          val === 'Minor' ||
          val === 'Dorian' ||
          val === 'Phrygian' ||
          val === 'Harmonic Minor'
        ) {
          out[key] = val;
          count++;
        }
        break;
      case 'loopEnabled':
        if (typeof val === 'boolean') {
          out[key] = val;
          count++;
        }
        break;
      case 'loopStartBeat':
      case 'loopEndBeat':
        if (typeof val === 'number' && Number.isFinite(val) && val >= 0 && val <= 4096) {
          out[key] = val;
          count++;
        }
        break;
      case 'tracks':
      case 'regions':
      case 'sourceBeats':
        if (Array.isArray(val) && val.length <= 512) {
          out[key] = val;
          count++;
        }
        break;
      case 'notebook':
        if (isSessionNotebook(val)) { out[key] = val; count++; }
        break;
      case 'referenceTrack':
        if (val && typeof val === 'object' && !Array.isArray(val)) {
          out[key] = val;
          count++;
        }
        break;
    }
  }

  return count > 0 ? (out as CollabSnapshotDelta) : null;
}

/**
 * Merges a validated delta onto an existing snapshot immutably and idempotently.
 */
export function applySnapshotDelta(
  base: DawHistorySnapshot,
  delta: CollabSnapshotDelta,
): DawHistorySnapshot {
  const safe = validateSnapshotDelta(delta);
  if (!safe) return base;
  return {
    ...base,
    ...safe,
  };
}
