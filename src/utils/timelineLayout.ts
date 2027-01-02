import type { TimelineRegion, Track } from '../types/daw';

export interface BeatSpan {
  id: string;
  startBeat: number;
  durationBeats: number;
}

const EPS = 1e-4;

/**
 * Returns true if any two spans on the same track strictly overlap in time.
 */
export function hasSpanOverlap(spans: BeatSpan[]): boolean {
  const sorted = [...spans].sort((a, b) => a.startBeat - b.startBeat);
  for (let i = 0; i < sorted.length - 1; i++) {
    const endA = sorted[i].startBeat + sorted[i].durationBeats;
    if (endA > sorted[i + 1].startBeat + EPS) {
      return true;
    }
  }
  return false;
}

/**
 * Finds the earliest non-overlapping startBeat >= preferredStart where a region
 * of `durationBeats` fits without colliding with any span in `others`.
 */
export function findNonOverlappingStartBeat(
  others: BeatSpan[],
  durationBeats: number,
  preferredStart: number,
): number {
  const dur = Math.max(0.25, durationBeats);
  let candidate = Math.max(0, Math.round(preferredStart * 100) / 100);
  const sorted = [...others].sort((a, b) => a.startBeat - b.startBeat);

  for (const span of sorted) {
    const spanEnd = span.startBeat + span.durationBeats;
    if (spanEnd <= candidate + EPS) {
      continue;
    }
    if (candidate + dur <= span.startBeat + EPS) {
      // Fits cleanly before this span
      return candidate;
    }
    // A WAV can end between grid divisions. Rounding it down overlaps the next take.
    candidate = spanEnd;
  }

  return candidate;
}

/**
 * Resolves a drag-move for `moving` toward `desiredStart` so it never overlaps
 * sibling regions on the same track. If `desiredStart` would collide with a
 * sibling, clamps cleanly against the nearest free edge (left or right).
 */
export function resolveNonOverlappingMove(
  moving: BeatSpan,
  desiredStart: number,
  siblings: BeatSpan[],
): number {
  const dur = Math.max(0.25, moving.durationBeats);
  const clampedDesired = Math.max(0, Math.round(desiredStart * 100) / 100);
  const others = siblings
    .filter((s) => s.id !== moving.id)
    .sort((a, b) => a.startBeat - b.startBeat);

  const overlapsAny = (start: number): boolean =>
    others.some(
      (o) => start < o.startBeat + o.durationBeats - EPS && start + dur > o.startBeat + EPS,
    );

  if (!overlapsAny(clampedDesired)) {
    return clampedDesired;
  }

  // Build candidate valid placements adjacent to each obstacle and pick closest to desiredStart
  const candidates: number[] = [0];
  for (const o of others) {
    const before = Math.max(0, Math.round((o.startBeat - dur) * 100) / 100);
    const after = Math.round((o.startBeat + o.durationBeats) * 100) / 100;
    candidates.push(before, after);
  }
  candidates.push(moving.startBeat);

  let best = moving.startBeat;
  let bestDist = Infinity;
  for (const c of candidates) {
    if (!overlapsAny(c)) {
      const dist = Math.abs(c - clampedDesired);
      if (dist < bestDist) {
        bestDist = dist;
        best = c;
      }
    }
  }
  return best;
}

export interface RegionMove {
  regionId: string;
  startBeat: number;
  trackId?: string;
}

/** Preview and commit must agree, even when another clip occupies the drop point. */
export function resolveRegionMoves(
  regions: TimelineRegion[],
  tracks: Track[],
  moves: RegionMove[],
) {
  const moving = new Set(moves.map(m => m.regionId));
  const byId = new Map(regions.map(r => [r.id, r]));
  const resolved: { region: TimelineRegion; trackId: string; startBeat: number }[] = [];
  for (const move of moves) {
    const region = byId.get(move.regionId);
    if (!region || !Number.isFinite(move.startBeat)) return [];
    const trackId = move.trackId ?? region.trackId;
    // Reject the whole group if even one destination is missing or incompatible.
    if (!tracks.some(t => t.id === trackId && t.kind === region.kind)) return [];
    // The audio engine mixes overlapping takes. Only MIDI uses free slots.
    const startBeat = region.kind === 'audio'
      ? Math.max(0, move.startBeat)
      : resolveNonOverlappingMove(region, move.startBeat,
          regions.filter(r => r.trackId === trackId && !moving.has(r.id)));
    resolved.push({ region, trackId, startBeat });
  }
  return resolved;
}

/**
 * Resolves a non-destructive left or right edge trim without crossing into
 * adjacent sibling regions on the same track.
 */
export function resolveNonOverlappingTrim(
  target: BeatSpan,
  edge: 'left' | 'right',
  desiredBeat: number,
  siblings: BeatSpan[],
  minDuration = 0.5,
): { startBeat: number; durationBeats: number } {
  const others = siblings
    .filter((s) => s.id !== target.id)
    .sort((a, b) => a.startBeat - b.startBeat);
  const origEnd = target.startBeat + target.durationBeats;

  if (edge === 'right') {
    const nextNeighbor = others.find((o) => o.startBeat >= target.startBeat + target.durationBeats - EPS);
    const maxEnd = nextNeighbor ? nextNeighbor.startBeat : Infinity;
    const clampedEnd = Math.min(maxEnd, Math.max(target.startBeat + minDuration, desiredBeat));
    return {
      startBeat: target.startBeat,
      durationBeats: Math.max(minDuration, Math.round((clampedEnd - target.startBeat) * 100) / 100),
    };
  }

  // edge === 'left'
  const prevNeighbors = others.filter((o) => o.startBeat + o.durationBeats <= target.startBeat + EPS);
  const prevNeighbor = prevNeighbors.length > 0 ? prevNeighbors[prevNeighbors.length - 1] : null;
  const minStart = prevNeighbor ? prevNeighbor.startBeat + prevNeighbor.durationBeats : 0;
  const maxStart = origEnd - minDuration;
  const clampedStart = Math.max(minStart, Math.min(maxStart, desiredBeat));
  const cleanStart = Math.round(clampedStart * 100) / 100;
  return {
    startBeat: cleanStart,
    durationBeats: Math.max(minDuration, Math.round((origEnd - cleanStart) * 100) / 100),
  };
}

/**
 * Computes a guaranteed valid split beat inside `region`: uses `playheadBeat`
 * when strictly inside the region with at least `minPiece` margin on both sides,
 * otherwise splits cleanly at the region's midpoint.
 */
export function resolveSmartSplitBeat(
  region: Pick<TimelineRegion, 'startBeat' | 'durationBeats'>,
  playheadBeat: number,
  minPiece = 0.25,
): number | null {
  if (region.durationBeats < minPiece * 2) return null;
  const end = region.startBeat + region.durationBeats;
  if (playheadBeat > region.startBeat + minPiece && playheadBeat < end - minPiece) {
    return Math.round(playheadBeat * 100) / 100;
  }
  return Math.round((region.startBeat + region.durationBeats / 2) * 100) / 100;
}
