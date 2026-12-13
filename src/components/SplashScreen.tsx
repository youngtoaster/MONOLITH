import { useEffect, useRef, useState } from 'react';
import cleanDesk from '../assets/brand/studio-desk.webp';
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
  const clean = useRef<SVGImageElement>(null);
  const [cleanLoaded, setCleanLoaded] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [loaded, setLoaded] = useState(false);
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  useEffect(() => {
    if (hidden || reduced || !loaded || !cleanLoaded || !clean.current || !image.current || !canvas.current) return;
    const stop = animateDisc(image.current, canvas.current, clean.current);
    const timer = window.setTimeout(() => setEntered(true), 2750);
    return () => {
      stop?.();
      window.clearTimeout(timer);
    };
  }, [hidden, loaded, reduced, cleanLoaded]);

  useEffect(() => {
    if (loaded && cleanLoaded && !reduced) return;
    const fallback = window.setTimeout(() => setEntered(true), reduced ? 0 : 3000);
    return () => window.clearTimeout(fallback);
  }, [loaded, cleanLoaded, reduced]);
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
      <svg className="launch-clean-disc" viewBox="0 0 2048 877" aria-hidden="true">
        <defs>
          <radialGradient id="launch-desk-blend">
            <stop offset="88%" stopColor="white" /><stop offset="100%" stopColor="white" stopOpacity="0" />
          </radialGradient>
          <mask id="launch-clean-mask">
            <ellipse cx="1236" cy="512" rx="304" ry="298" fill="url(#launch-desk-blend)" />
          </mask>
        </defs>
        <image ref={clean} href={cleanDesk} x="349" y="68" width="1440" height="810"
          mask="url(#launch-clean-mask)" onLoad={()=>setCleanLoaded(true)} />
      </svg>
      {!reduced && <canvas aria-hidden="true" ref={canvas} width={640} height={864} />}
      <div className="launch-progress">
        <span role="status">{stage}</span>
        <progress aria-label="Starting studio" value={percent} max={100} />
      </div>
    </div>
  </div>;
}
