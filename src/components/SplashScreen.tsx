import { useEffect, useRef, useState } from 'react';
import desk from '../assets/brand/studio-desk-wide.webp';
import { useDawStore } from '../store/useDawStore';
import { animateDisc } from './DiscReveal';

export function SplashScreen() {
  const ready = useDawStore(s => s.bootReady);
  const stage = useDawStore(s => s.bootStageLabel);
  const percent = useDawStore(s => s.bootProgressPct);
  const [entered, setEntered] = useState(false);
  const [hidden, setHidden] = useState(false);
  const image = useRef<HTMLImageElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [loaded, setLoaded] = useState(false);
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  useEffect(() => {
    if (hidden || reduced || !loaded || !image.current || !canvas.current) return;
    const stop = animateDisc(image.current, canvas.current);
    const timer = window.setTimeout(() => setEntered(true), 2750);
    return () => {
      stop?.();
      window.clearTimeout(timer);
    };
  }, [hidden, loaded, reduced]);

  useEffect(() => {
    if (loaded && !reduced) return;
    const fallback = window.setTimeout(() => setEntered(true), reduced ? 0 : 3000);
    return () => window.clearTimeout(fallback);
  }, [loaded, reduced]);
  const leaving = ready && entered;
  useEffect(() => {
    if (!leaving) return;
    const timer = window.setTimeout(() => setHidden(true), reduced ? 0 : 320);
    return () => window.clearTimeout(timer);
  }, [leaving, reduced]);
  if (hidden) return null;
  return <div className="launch-stage" data-leaving={leaving}>
    <div className="launch-desk">
      <img ref={image} src={desk} alt="MONOLITH made by the Fatgoats" onLoad={() => setLoaded(true)} onError={() => setEntered(true)} />
      {!reduced && <canvas aria-hidden="true" ref={canvas} width={640} height={864} />}
      <div className="launch-progress">
        <span role="status">{stage}</span>
        <progress aria-label="Starting studio" value={percent} max={100} />
      </div>
    </div>
  </div>;
}
