import React, { useEffect, useState } from 'react';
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
    const timer = window.setTimeout(() => setEntered(true), window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 1050);
    return () => window.clearTimeout(timer);
  }, []);
  const leaving = ready && entered;
  useEffect(() => {
    if (!leaving) return;
    const timer = window.setTimeout(() => setHidden(true), 320);
    return () => window.clearTimeout(timer);
  }, [leaving]);
  if (hidden) return null;
  return <div className="launch-stage" data-leaving={leaving}>
    <div className="launch-halo" aria-hidden="true"/>
    <div className="launch-brand">
      <div className="launch-emblem"><img src={emblem} alt="" /></div>
      <div className="launch-type"><img src={wordmark} alt="MONOLITH" /></div>
      <div className="launch-meter" role="progressbar" aria-label="Starting studio" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}><i style={{transform: `scaleX(${percent / 100})`}}/></div>
      <div className="launch-status"><span role="status">{stage}</span><span>v{pkg.version}</span></div>
    </div>
  </div>;
}
