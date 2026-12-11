import { useEffect, useState } from 'react';
import emblem from '../assets/brand/monolith-emblem.png';
import wordmark from '../assets/brand/monolith-wordmark.png';
import pkg from '../../package.json';
import { useDawStore } from '../store/useDawStore';

export function SplashScreen() {
  const ready = useDawStore(s => s.bootReady);
  const stage = useDawStore(s => s.bootStageLabel);
  const percent = useDawStore(s => s.bootProgressPct);
  const [entered, setEntered] = useState(false);
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setEntered(true), window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 1900);
    return () => window.clearTimeout(timer);
  }, []);
  const leaving = ready && entered;
  useEffect(() => {
    if (!leaving) return;
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const timer = window.setTimeout(() => setHidden(true), reducedMotion ? 0 : 320);
    return () => window.clearTimeout(timer);
  }, [leaving]);
  if (hidden) return null;
  return <div className="launch-stage" data-leaving={leaving}>
    <div className="press-art">
      <div className="press-record" aria-hidden="true"><i><img src={emblem} alt="" /></i></div>
      <div className="press-sleeve">
        <div className="press-print" aria-hidden="true" />
        <img className="press-title" src={wordmark} alt="MONOLITH" />
        <div className="press-footer">
          <div className="press-caption"><span role="status">{stage}</span><span>v{pkg.version}</span></div>
          <div className="press-meter" role="progressbar" aria-label="Starting studio" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
            <i style={{ transform: `scaleX(${percent / 100})` }} />
          </div>
        </div>
      </div>
    </div>
  </div>;
}
