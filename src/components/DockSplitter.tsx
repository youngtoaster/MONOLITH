import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

const MIN_DRAWER = 144;
const MIN_MAIN = 116;
const bound = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

export function useDockHeight(ref: RefObject<HTMLElement | null>, requested: number, docked = true) {
  const [available, setAvailable] = useState(() => window.innerHeight);
  useLayoutEffect(() => {
    if (!docked) return;
    let observer: ResizeObserver | undefined;
    const connect = () => {
      const dock = ref.current;
      const main = dock?.closest('.studio-console')?.querySelector('.studio-workspace');
      if (!dock || !main) return;
      const measure = () => {
        const sum = dock.getBoundingClientRect().height + main.getBoundingClientRect().height;
        if (sum > 0) setAvailable(Math.floor(sum));
      };
      observer = new ResizeObserver(measure);
      observer.observe(main);
      observer.observe(dock);
      measure();
    };
    connect();
    // The persistent editor portal is attached by the parent layout effect.
    const frame = observer ? 0 : requestAnimationFrame(connect);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [ref, docked]);

  const max = Math.max(45, available - Math.min(MIN_MAIN, Math.floor(available / 2)));
  const min = Math.min(MIN_DRAWER, max);
  return { height: bound(requested, min, max), min, max };
}

export function DockSplitter({ height, min, max, setHeight }: {
  height: number; min: number; max: number; setHeight: (height: number) => void;
}) {
  const drag = useRef<{ id: number; y: number; height: number } | null>(null);
  const resize = (n: number) => setHeight(bound(n, min, max));
  return (
    <div role="separator" tabIndex={0} aria-orientation="horizontal"
      aria-label="Resize bottom editor drawer" aria-valuemin={min} aria-valuemax={max} aria-valuenow={height}
      aria-valuetext={`${height} pixels`}
      title="Drag up or down to resize. Use Up/Down arrows when focused."
      onPointerDown={event => {
        if (event.button !== 0 || drag.current) return;
        event.preventDefault();
        event.currentTarget.focus({ preventScroll: true });
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, y: event.clientY, height };
      }}
      onPointerMove={event => {
        const start = drag.current;
        if (start && event.pointerId === start.id) resize(start.height + start.y - event.clientY);
      }}
      onLostPointerCapture={event => {
        if (drag.current?.id === event.pointerId) drag.current = null;
      }}
      onKeyDown={event => {
        if (event.ctrlKey || event.metaKey || event.altKey || event.key === 'Tab' || event.key === 'Escape') return;
        event.stopPropagation();
        const step = event.shiftKey ? 64 : 16;
        const next = { ArrowUp: height + step, ArrowDown: height - step, Home: min, End: max }[event.key];
        if (next === undefined) {
          if (event.key === " " || event.key === "Enter") event.preventDefault();
          return;
        }
        event.preventDefault();
        resize(next);
      }}
      className="group touch-none h-[22px] w-full flex items-center justify-center gap-2 bg-[#1B2028] hover:bg-[#E59A3C]/15 focus-visible:bg-[#E59A3C]/20 focus-visible:outline-none cursor-ns-resize transition-colors shrink-0"
    >
      <span aria-hidden="true" className="w-7 h-[2px] rounded-full bg-[#E59A3C]/65" />
      <span aria-hidden="true" className="text-[10px] font-semibold text-[#D9E2EB]">Drag to resize editors</span>
      <span aria-hidden="true" className="w-7 h-[2px] rounded-full bg-[#E59A3C]/65" />
    </div>
  );
}
