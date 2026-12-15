import { useEffect, useState } from 'react';
import desk from '../assets/brand/studio-desk-wide.webp';
import sleeve from '../assets/brand/launch-sleeve.webp';
import print from '../assets/brand/launch-print.webp';
import foil from '../assets/brand/launch-foil.webp';
import { useDawStore } from '../store/useDawStore';

export function SplashScreen() {
  const ready = useDawStore(s => s.bootReady);
  const stage = useDawStore(s => s.bootStageLabel);
  const percent = useDawStore(s => s.bootProgressPct);
  const [entered, setEntered] = useState(false);
  const [hidden, setHidden] = useState(false);
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  useEffect(() => {
    // Never hold up boot on an image decode or animation event.
    const timer = window.setTimeout(() => setEntered(true), reduced ? 0 : 2750);
    return () => window.clearTimeout(timer);
  }, [reduced]);

  const leaving = ready && entered;
  useEffect(() => {
    if (!leaving) return;
    const timer = window.setTimeout(() => setHidden(true), reduced ? 0 : 320);
    return () => window.clearTimeout(timer);
  }, [leaving, reduced]);

  if (hidden) return null;
  return <div className="launch-stage" data-leaving={leaving}>
    <div className="launch-desk">
      <img className="launch-backdrop" src={desk} alt="" />
      <div className="launch-disc" aria-hidden="true">
        <img className="launch-foil" src={foil} alt="" />
        <img className="launch-print" src={print} alt="" />
      </div>
      <img className="launch-sleeve" src={sleeve} alt="MONOLITH made by the Fatgoats" />
      <div className="launch-progress">
        <span role="status">{stage}</span>
        <progress aria-label="Starting studio" value={percent} max={100} />
      </div>
    </div>
  </div>;
}
