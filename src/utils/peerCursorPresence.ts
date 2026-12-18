import type { CollabCursorPayload, CollabPeer } from './collabProtocol';

export const REMOTE_CURSOR_TTL_MS = 6000;
export const REMOTE_CURSOR_CLOCK_MS = 400;
export const REMOTE_CURSOR_HEARTBEAT_MS = 2000;

const timelinePointerEvents = new WeakMap<Event, CollabCursorPayload>();

// React's delegated listener on the studio root runs before window's bubble
// listener. Keep the semantic timeline packet instead of sending a second,
// less accurate viewport packet for the very same event.
export function markSemanticTimelinePointer(event: Event, payload: CollabCursorPayload): void {
  timelinePointerEvents.set(event, payload);
}

export function semanticTimelinePointer(event: Event): CollabCursorPayload | undefined {
  return timelinePointerEvents.get(event);
}

export function cursorIsFresh(peer: CollabPeer, selfId: string | null, now: number): boolean {
  const cursor = peer.cursor;
  const age = now - peer.lastActiveAt;
  return peer.id !== selfId && !!cursor &&
    Number.isFinite(age) && age >= -REMOTE_CURSOR_CLOCK_MS && age < REMOTE_CURSOR_TTL_MS &&
    Number.isFinite(cursor.viewportX) && Number.isFinite(cursor.viewportY);
}

export function isSemanticTimelineCursor(cursor: CollabCursorPayload): boolean {
  return cursor.viewArea === 'timeline' &&
    typeof cursor.timelineBeat === 'number' && Number.isFinite(cursor.timelineBeat);
}

export function normalizedCursorPosition(value: number, extent: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(extent) || extent <= 0) return 0;
  return Math.max(0, Math.min(1, value / extent));
}

export function cursorPixelPosition(ratio: number, extent: number): number {
  if (!Number.isFinite(ratio) || !Number.isFinite(extent) || extent <= 0) return 0;
  const inset = Math.min(3, extent / 2);
  return Math.max(inset, Math.min(extent - inset, ratio * extent));
}

export function cursorSafeName(value: string): string {
  if (typeof value !== 'string') return 'Collaborator';
  return value.replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/gu, '').trim().slice(0, 28) || 'Collaborator';
}

export function cursorSafeColor(value: string): string {
  return /^#[0-9a-f]{6}$/i.test(value) ? value : '#69CDDC';
}
