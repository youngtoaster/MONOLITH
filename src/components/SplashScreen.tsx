import { useEffect, useState } from 'react';
import emblem from '../assets/brand/monolith-emblem.png';
import wordmark from '../assets/brand/monolith-wordmark.png';
import pkg from '../../package.json';
import { useDawStore } from '../store/useDawStore';

const SPECTRUM = [16, 28, 44, 23, 52, 71, 45, 83, 58, 100, 68, 86, 44, 64, 43, 52, 32, 24, 12];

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
    <div className="launch-scene" aria-hidden="true">
      <div className="launch-grid" />
      <div className="launch-halo" />
      <div className="launch-orbit launch-orbit-cyan" />
      <div className="launch-orbit launch-orbit-amber" />
    </div>
    <div className="launch-water" aria-hidden="true" />
    <div className="launch-brand">
      <div className="launch-emblem"><img src={emblem} alt="" /></div>
      <div className="launch-type"><img src={wordmark} alt="MONOLITH" /></div>
      <div className="launch-spectrum" aria-hidden="true">
        {SPECTRUM.map((level, index) => (
          <span key={index} style={{ height: level + '%', animationDelay: 80 + index * 29 + 'ms' }} />
        ))}
      </div>
      <div className="launch-meter" role="progressbar" aria-label="Starting studio" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}><i style={{transform: `scaleX(${percent / 100})`}}/></div>
      <div className="launch-status"><span role="status">{stage}</span><span>v{pkg.version}</span></div>
    </div>
  </div>;
}
