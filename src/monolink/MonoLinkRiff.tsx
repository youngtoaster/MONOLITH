import { useCallback, useEffect, useRef, useState } from 'react';
import { RiffAvatar } from '../components/RiffAvatar';

const preferenceKey = 'monolink.riff-visible';
const reducedMotion = '(prefers-reduced-motion: reduce)';
const replies = [
  'Let’s make some noise!',
  'Safely back in the booth.',
  'RIFF took the scenic route.',
  'One more lap? Said every producer, ever.',
] as const;

const loadPreference = () => {
  try { return localStorage.getItem(preferenceKey) !== 'false'; }
  catch { return true; }
};

export function MonoLinkRiff() {
  const [shown, setShown] = useState(loadPreference);
  function toggle() {
    const next = !shown;
    setShown(next);
    try { localStorage.setItem(preferenceKey, String(next)); }
    catch { /* the current view can still change without storage permission */ }
  }
  return <aside className="monolink-riff" aria-label="RIFF studio companion">
    {shown && <RiffLap />}
    <button type="button" className="monolink-riff-toggle" onClick={toggle}>
      {shown ? 'Hide RIFF' : 'Show RIFF'}
    </button>
  </aside>;
}

type Point = [x: number, y: number, turn: number, opacity: number, at: number];

function lapFrames(layer: Element, flyer: Element, dock: Element): Keyframe[] {
  const bounds = layer.getBoundingClientRect();
  const visible = window.visualViewport;
  const actor = flyer.getBoundingClientRect();
  const home = dock.getBoundingClientRect();
  // The extra margin keeps the rotated sprite clear of the safe-area mask.
  const edge = 6;
  const left = Math.max(bounds.left, visible?.offsetLeft ?? 0) + edge;
  const top = Math.max(bounds.top, visible?.offsetTop ?? 0) + edge;
  const right = Math.min(bounds.right, visible ? visible.offsetLeft + visible.width : window.innerWidth) - actor.width - edge;
  const bottom = Math.min(bounds.bottom, visible ? visible.offsetTop + visible.height : window.innerHeight) - actor.height - edge;
  if (actor.width <= 0 || actor.height <= 0 || right - left < 76 || bottom - top < 76) return [];
  const x = Math.min(right, Math.max(left, home.left + (home.width - actor.width) / 2));
  const y = Math.min(bottom, Math.max(top, home.top + (home.height - actor.height) / 2));
  const points: Point[] = [
    [x, y, 0, 0, 0],
    [x, y, 7, 1, .045],
    [left, y, -15, .9, .16],
    [left, top, -9, .9, .32],
    [right, top, 12, .9, .50],
    [right, bottom, 16, .9, .68],
    [left, bottom, -12, .9, .84],
    [x, y, 0, 0, 1],
  ];
  return points.map(([px, py, turn, opacity, offset]) => ({
    transform: `translate(${px - bounds.left}px, ${py - bounds.top}px) rotate(${turn}deg)`,
    opacity, offset,
  }));
}

function RiffLap() {
  const [turn, setTurn] = useState(0);
  const panel = useRef<HTMLDivElement>(null);
  const dock = useRef<HTMLDivElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const flyer = useRef<HTMLDivElement>(null);
  const active = useRef<Animation | null>(null);

  const cancel = useCallback(() => {
    const motion = active.current;
    active.current = null;
    motion?.cancel();
    if (panel.current) panel.current.dataset.lapRunning = 'false';
  }, []);

  useEffect(() => {
    const preference = window.matchMedia(reducedMotion);
    const viewport = window.visualViewport;
    const onVisibility = () => { if (document.visibilityState === 'hidden') cancel(); };
    preference.addEventListener('change', cancel);
    window.addEventListener('resize', cancel);
    window.addEventListener('scroll', cancel, { passive: true });
    window.addEventListener('pagehide', cancel);
    document.addEventListener('visibilitychange', onVisibility);
    viewport?.addEventListener('resize', cancel);
    viewport?.addEventListener('scroll', cancel);
    return () => {
      cancel();
      preference.removeEventListener('change', cancel);
      window.removeEventListener('resize', cancel);
      window.removeEventListener('scroll', cancel);
      window.removeEventListener('pagehide', cancel);
      document.removeEventListener('visibilitychange', onVisibility);
      viewport?.removeEventListener('resize', cancel);
      viewport?.removeEventListener('scroll', cancel);
    };
  }, [cancel]);

  function greet() {
    setTurn(previous => (previous % replies.length) + 1);
    cancel();
    if (window.matchMedia(reducedMotion).matches || document.visibilityState === 'hidden') return;
    const bounds = layer.current;
    const actor = flyer.current;
    const home = dock.current;
    if (!bounds || !actor || !home || !panel.current || typeof actor.animate !== 'function') return;
    const frames = lapFrames(bounds, actor, home);
    if (!frames.length) return;
    const motion = actor.animate(frames, { duration: 3_000, iterations: 1, easing: 'linear' });
    active.current = motion;
    panel.current.dataset.lapRunning = 'true';
    const finish = () => { if (active.current === motion) cancel(); };
    void motion.finished.then(finish, finish);
  }

  return <div ref={panel} className="monolink-riff-content" data-lap-running="false">
    <div ref={dock} className="monolink-riff-dock">
      {/* The shared art is decorative here. The separate dock button is
          the only focusable mascot control, including during the lap. */}
      <div className="monolink-riff-dock-art" inert aria-hidden="true"><RiffAvatar preview /></div>
      <button type="button" className="monolink-riff-greet" aria-label="Say hi to RIFF" onClick={greet} />
    </div>
    <div className="monolink-riff-copy">
      <strong>RIFF</strong>
      <small>Your offline studio buddy.</small>
      <span className="monolink-riff-reply" role="status">{turn ? replies[turn - 1] : ''}</span>
    </div>
    <div ref={layer} className="monolink-riff-lap-layer" aria-hidden="true" inert>
      <div ref={flyer} className="monolink-riff-lap-actor"><RiffAvatar preview /></div>
    </div>
  </div>;
}
