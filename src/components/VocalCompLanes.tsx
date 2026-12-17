import React, { memo, useRef, useState } from 'react';
import { Layers } from 'lucide-react';
import { engineBridge } from '../engine/tauriBridge';
import { compGestureRange } from '../engine/vocalComp';
import { useDawStore } from '../store/useDawStore';
import type { TimelineRegion, VocalTake } from '../types/daw';
import { buildWaveformSvgPath } from '../utils/waveformRenderer';

type Range = ReturnType<typeof compGestureRange>;
interface Drag { id: number; startX: number; fine: boolean }

function position(beat: number, bar: number) {
  return `${Math.floor(beat / bar) + 1}:${+(beat % bar + 1).toFixed(2)}`;
}

function laneStyle([start, end]: Range, duration: number) {
  return { left: `${100 * start / duration}%`, width: `${100 * (end - start) / duration}%` };
}

function TakeLane({ region, take, bar }: { region: TimelineRegion; take: VocalTake; bar: number }) {
  const assign = useDawStore(s => s.swipeCompRange);
  const gesture = useRef<Drag | null>(null);
  const [preview, setPreview] = useState<Range | null>(null);
  const duration = region.durationBeats;
  const rangeAt = (e: React.PointerEvent<HTMLButtonElement>, drag: Drag) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const beat = (x: number) => (x - rect.left) * duration / Math.max(1, rect.width);
    const mode = Math.abs(e.clientX - drag.startX) < 4 ? 'bar' : drag.fine ? 'fine' : 'beat';
    return compGestureRange(beat(drag.startX), beat(e.clientX), duration, bar, mode);
  };
  const clear = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (gesture.current?.id !== e.pointerId) return;
    gesture.current = null;
    setPreview(null);
  };
  return (
    <div className="flex h-8 items-stretch">
      <div className="w-[112px] sm:w-[164px] shrink-0 px-2.5 border-r border-white/[0.06] flex items-center justify-between gap-1">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="w-1.5 h-3.5 rounded-full shrink-0" style={{ backgroundColor: take.color }} />
          <span className="text-[10px] text-studio-ink truncate">{take.name}</span>
        </div>
        <span className="hidden sm:block font-mono text-[9px] text-studio-muted">{take.recordedAt}</span>
      </div>
      <button
        type="button"
        aria-label={`Swipe comp on ${take.name}`}
        title="Click a bar, drag by beat or Shift-drag by sixteenth. Enter selects the bar at the playhead."
        className="flex-1 relative bg-studio-base touch-none select-none overflow-hidden focus-visible:outline-offset-[-2px]"
        style={{ cursor: 'crosshair' }}
        onPointerDown={e => {
          if (!e.isPrimary || e.button !== 0) return;
          const drag = { id: e.pointerId, startX: e.clientX, fine: e.shiftKey };
          gesture.current = drag;
          e.currentTarget.setPointerCapture(e.pointerId);
          setPreview(rangeAt(e, drag));
        }}
        onPointerMove={e => {
          const drag = gesture.current;
          if (!drag || drag.id !== e.pointerId) return;
          const next = rangeAt(e, drag);
          setPreview(last => last?.[0] === next[0] && last[1] === next[1] ? last : next);
        }}
        onPointerUp={e => {
          const drag = gesture.current;
          if (!drag || drag.id !== e.pointerId) return;
          clear(e);
          assign(region.id, take.id, ...rangeAt(e, drag));
        }}
        onPointerCancel={clear}
        onLostPointerCapture={clear}
        onClick={e => {
          // PointerUp owns the gesture. The browser's subsequent click must
          // not overwrite a phrase at the release position or add a second undo.
          if (e.detail !== 0) return;
          const beat = engineBridge.getLatestFrame().playheadBeats - region.startBeat;
          assign(region.id, take.id, ...compGestureRange(beat, beat, duration, bar, 'bar'));
        }}
      >
        <svg viewBox="0 0 220 32" preserveAspectRatio="none" className="w-full h-full opacity-70">
          <path d={buildWaveformSvgPath(take.peaks, 220, 32)} fill={take.color}
            fillOpacity={0.38} stroke={take.color} strokeWidth={0.65} />
        </svg>
        {region.takeFolder!.segments.filter(s => s.takeId === take.id).map(s =>
          <span key={s.id} aria-hidden="true" className="absolute inset-y-0 border pointer-events-none"
            style={{ ...laneStyle([s.startBeat, s.endBeat], duration), backgroundColor: take.color + '32', borderColor: take.color }} />)}
        {preview && <>
          <span aria-hidden="true" className="absolute inset-y-0 bg-white/20 border border-white pointer-events-none"
            style={laneStyle(preview, duration)} />
          <span className="absolute right-1 top-1 bg-black/80 text-white px-2 py-1 font-mono text-[10px] rounded">
            {position(preview[0], bar)} → {position(preview[1], bar)}
          </span>
        </>}
      </button>
    </div>
  );
}

// Keep live playhead updates in the parent canvas from redrawing every lane.
export const VocalCompLanes = memo(function VocalCompLanes({ region }: { region: TimelineRegion }) {
  const cycle = useDawStore(s => s.setCompSegmentTake);
  const bar = useDawStore(s => s.timeSigNum);
  const folder = region.takeFolder;
  if (!folder?.takes.length) return null;
  const { takes, segments } = folder;
  return (
    <section className="border border-white/[0.07] rounded-[6px] overflow-hidden bg-studio-surface shrink-0"
      data-testid="take-folder-comp" aria-label="Vocal comp">
      <header className="flex flex-wrap items-center justify-between gap-1 px-3 py-1.5 text-[10.5px]">
        <span className="flex items-center gap-1.5 text-[#F2B15B] font-medium">
          <Layers size={13} /> Take Folder · {takes.length} {takes.length === 1 ? 'take' : 'takes'}
        </span>
        <span className="text-studio-muted">Click a bar · Drag by beat · Shift-drag for 1/16</span>
      </header>
      <div role="group" className="flex overflow-x-auto gap-1 p-1 border-y border-white/[0.06] bg-studio-base" aria-label="Comp phrases">
        {segments.map((seg, i) => {
          const current = takes.findIndex(t => t.id === seg.takeId);
          const take = takes[current];
          return (
            <button key={seg.id} type="button" disabled={takes.length < 2}
              aria-label={`Cycle take for phrase ${i + 1}`}
              title={`Phrase ${i + 1}: ${take?.name ?? 'Unknown take'}`}
              onClick={() => cycle(region.id, seg.id, takes[(current + 1) % takes.length].id)}
              className="flex items-center gap-2 rounded shrink-0 px-2 py-1 text-[10px] bg-studio-surface hover:bg-white/10">
              <span className="font-mono text-studio-muted">
                {position(seg.startBeat, bar)} → {position(seg.endBeat, bar)}
              </span>
              <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: take?.color }} />
              <span className="text-studio-ink">{take?.name.split('—')[0].trim()}</span>
            </button>
          );
        })}
      </div>
      <div className="divide-y divide-white/[0.05]">
        {takes.map(take => <TakeLane key={take.id} region={region} take={take} bar={bar} />)}
      </div>
    </section>
  );
});
