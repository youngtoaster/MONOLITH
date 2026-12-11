import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import emblem from '../assets/brand/monolith-emblem.png';
import wordmark from '../assets/brand/monolith-wordmark.png';
import pkg from '../../package.json';
import { useDawStore } from '../store/useDawStore';

// Paint once per surface. Only the finished layers move during startup.
function AlbumArt({ panorama = false }: { panorama?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const width = panorama ? 1600 : 800;
  useLayoutEffect(() => {
    const ctx = canvas.current?.getContext('2d');
    if (!ctx) return;
    const sky = ctx.createLinearGradient(0, 0, 0, 800);
    sky.addColorStop(0, '#100f26');
    sky.addColorStop(.22, '#553058');
    sky.addColorStop(.43, '#ed6c76');
    sky.addColorStop(.57, '#ffc374');
    sky.addColorStop(1, '#19152e');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, width, 800);
    for (let star = 1; star <= width / 3; star++) {
      const x = (star * 613) % width;
      const y = (star * star * 13.73) % 365;
      ctx.fillStyle = star % 7 ? '#fff6e688' : '#fff6e6';
      ctx.fillRect(x, y, 1 + star % 3, 1 + star % 3);
    }

    const sun = ctx.createLinearGradient(0, 60, 0, 500);
    sun.addColorStop(0, '#fff4bc');
    sun.addColorStop(1, '#fc8965');
    ctx.fillStyle = sun;
    ctx.beginPath();
    ctx.arc(width / 2, 286, 216, 0, Math.PI * 2);
    ctx.fill();

    // Each contour follows the same waveform, receding towards the horizon.
    const colors = ['#a44463', '#74305b', '#42254d', '#231c3a', '#101424'];
    colors.forEach((color, layer) => {
      const ridge = new Path2D();
      for (let x = 0; x <= width; x += 2) {
        const phase = x / 95 + layer * 2.3;
        const height = 55 * Math.sin(phase) + 24 * Math.cos(phase * 2.7)
          + 9 * Math.sin(phase * 6.3) + 3 * Math.cos(phase * 13);
        ridge.lineTo(x, 365 + layer * 55 + height);
      }
      ridge.lineTo(width, 800);
      ridge.lineTo(0, 800);
      ctx.fillStyle = color;
      ctx.fill(ridge);
      ctx.strokeStyle = layer < 3 ? '#ffbc8980' : '#72e6ed88';
      ctx.stroke(ridge);
      ctx.save();
      ctx.strokeStyle = layer < 3 ? '#ffbc8933' : '#72e6ed33';
      for (let line = 1; line <= 8; line++) {
        ctx.translate(0, 4 + line);
        ctx.stroke(ridge);
      }
      ctx.restore();
    });
  }, [width]);
  return <canvas aria-hidden="true" ref={canvas} width={width} height={800} />;
}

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
    <div className="press-horizon" aria-hidden="true"><AlbumArt panorama /></div>
    <div className="press-art">
      <div className="press-record" aria-hidden="true"><i><AlbumArt /></i></div>
      <div className="press-sleeve">
        <img className="press-emblem" src={emblem} alt="" />
      </div>
      <div className="press-info">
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
