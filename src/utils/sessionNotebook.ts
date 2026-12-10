import type { SessionNotebook } from '../types/daw';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
function named(value: unknown): value is Record<string, unknown> {
  return record(value) && typeof value.id === 'string' && typeof value.name === 'string';
}
function inRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}
export function isSessionNotebook(value: unknown): value is SessionNotebook {
  return record(value) && (value.lyrics === undefined || typeof value.lyrics === 'string') && Array.isArray(value.sections) && Array.isArray(value.mixes)
    && value.sections.every(s => named(s) && inRange(s.start, 0, Number.MAX_SAFE_INTEGER)
      && inRange(s.end, s.start, Number.MAX_SAFE_INTEGER) && s.end > s.start)
    && value.mixes.every(m => named(m) && Array.isArray(m.channels) && m.channels.every((ch: unknown) =>
      record(ch) && typeof ch.id === 'string' && inRange(ch.faderDb, -144, 24) && inRange(ch.pan, -1, 1)
        && typeof ch.mute === 'boolean' && typeof ch.solo === 'boolean'));
}
