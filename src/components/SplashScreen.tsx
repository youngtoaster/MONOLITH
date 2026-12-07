import React, { useEffect, useRef, useState } from 'react';
import brandEmblem from '../assets/brand/monolith-emblem.png';
import brandWordmark from '../assets/brand/monolith-wordmark.png';
import pkg from '../../package.json';
import { useDawStore } from '../store/useDawStore';

const LED_SEGMENTS = 24;

export const SplashScreen: React.FC = () => {
  const bootReady = useDawStore((s) => s.bootReady);
  const bootStageLabel = useDawStore((s) => s.bootStageLabel);
  const bootProgressPct = useDawStore((s) => s.bootProgressPct);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const targetPctRef = useRef(bootProgressPct);
  const readyRef = useRef(bootReady);

  const [displayPct, setDisplayPct] = useState(8);
  const [minDelayDone, setMinDelayDone] = useState(false);
  const [exiting, setExiting] = useState(false);
  const [unmounted, setUnmounted] = useState(false);

  targetPctRef.current = bootProgressPct;
  readyRef.current = bootReady;

  // Showcase timer + guaranteed max safety failsafe (never hangs past 7s even in anomalies)
  useEffect(() => {
    const minTimer = setTimeout(() => setMinDelayDone(true), 2100);
    const maxFailsafe = setTimeout(() => {
      useDawStore.setState({ bootReady: true, bootProgressPct: 100, bootStageLabel: 'Studio Ready' });
      setMinDelayDone(true);
    }, 7500);
    return () => {
      clearTimeout(minTimer);
      clearTimeout(maxFailsafe);
    };
  }, []);

  // Fluid interpolated percentage readout
  useEffect(() => {
    let raf = 0;
    const step = () => {
      setDisplayPct((prev) => {
        const goal = readyRef.current ? 100 : Math.max(prev, targetPctRef.current);
        if (Math.abs(goal - prev) < 0.35) return goal;
        return prev + (goal - prev) * 0.14;
      });
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, []);

  // Live 60fps fluid analog wave ribbons + reactive studio harmonic field
  useEffect(() => {
    if (unmounted) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    let raf = 0;
    let t = 0;

    const render = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = window.innerWidth;
      const h = window.innerHeight;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      // Subtle architectural center aura
      const gradBg = ctx.createRadialGradient(w * 0.5, h * 0.45, 24, w * 0.5, h * 0.45, Math.max(w, h) * 0.65);
      gradBg.addColorStop(0, 'rgba(56, 178, 196, 0.14)');
      gradBg.addColorStop(0.32, 'rgba(229, 154, 60, 0.06)');
      gradBg.addColorStop(0.72, 'rgba(7, 8, 11, 0.94)');
      gradBg.addColorStop(1, 'rgba(5, 6, 8, 1)');
      ctx.fillStyle = gradBg;
      ctx.fillRect(0, 0, w, h);

      const energy = readyRef.current ? 0.55 : 0.85 + Math.sin(t * 1.4) * 0.18;
      const centerY = h * 0.5;

      // Fluid harmonic wave ribbons
      const waves = [
        { freq: 0.0046, speed: 1.35, amp: 54 * energy, phase: 0.0, color: 'rgba(56, 178, 196, 0.24)', width: 2.0 },
        { freq: 0.0068, speed: -1.05, amp: 38 * energy, phase: 1.8, color: 'rgba(229, 154, 60, 0.19)', width: 1.6 },
        { freq: 0.0031, speed: 0.72, amp: 70 * energy, phase: 3.1, color: 'rgba(106, 210, 225, 0.12)', width: 2.6 },
      ];

      for (const wave of waves) {
        ctx.beginPath();
        for (let x = 0; x <= w; x += 6) {
          const env = Math.sin((x / w) * Math.PI);
          const y =
            centerY +
            Math.sin(x * wave.freq + t * wave.speed + wave.phase) * wave.amp * env +
            Math.cos(x * wave.freq * 1.9 - t * wave.speed * 0.6) * (wave.amp * 0.34) * env;
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = wave.color;
        ctx.lineWidth = wave.width;
        ctx.stroke();
      }

      // Soft lower stereo frequency horizon bars
      const barCount = 56;
      const spacing = w / barCount;
      for (let i = 0; i < barCount; i++) {
        const normX = i / (barCount - 1);
        const bell = Math.exp(-Math.pow((normX - 0.5) * 2.4, 2));
        const val =
          (0.35 + 0.65 * Math.abs(Math.sin(t * 2.1 + i * 0.38) * Math.cos(t * 0.9 - i * 0.19))) *
          bell *
          energy;
        const barH = 4 + val * 44;
        const isPeakZone = Math.abs(normX - 0.5) < 0.16;
        ctx.fillStyle = isPeakZone ? 'rgba(229, 154, 60, 0.18)' : 'rgba(56, 178, 196, 0.16)';
        ctx.fillRect(i * spacing + spacing * 0.25, h - barH - 18, Math.max(2, spacing * 0.5), barH);
      }

      if (!prefersReduced) {
        t += 0.022;
        raf = requestAnimationFrame(render);
      }
    };

    render();
    return () => cancelAnimationFrame(raf);
  }, [unmounted]);

  // Trigger clean fluid scale-out once init completes & intro finishes
  useEffect(() => {
    if (!bootReady || !minDelayDone || exiting) return;
    setExiting(true);
    const t = setTimeout(() => setUnmounted(true), 420);
    return () => clearTimeout(t);
  }, [bootReady, minDelayDone, exiting]);

  if (unmounted) return null;

  const roundedPct = Math.min(100, Math.max(0, Math.round(displayPct)));
  const activeSegments = Math.max(1, Math.round((displayPct / 100) * LED_SEGMENTS));

  const handleDismissClick = () => {
    if (!bootReady || exiting) return;
    setExiting(true);
    setTimeout(() => setUnmounted(true), 320);
  };

  return (
    <div
      data-keep-dark="true"
      role="status"
      aria-label="Starting MONOLITH DAW"
      onClick={handleDismissClick}
      className={`fixed inset-0 z-[100] bg-[#050608] flex items-center justify-center p-6 overflow-hidden transition-all duration-400 ease-out ${
        exiting ? 'opacity-0 scale-[1.03] blur-[3px] pointer-events-none' : 'opacity-100 scale-100'
      }`}
    >
      {/* Fluid Real-Time Acoustic Backdrop Canvas */}
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        className="absolute inset-0 w-full h-full pointer-events-none"
      />

      {/* Precision Anodized Hardware Splash Chassis */}
      <div
        style={{ animation: 'monolith-chassis-enter 680ms cubic-bezier(0.16, 1, 0.3, 1) both' }}
        className="relative w-full max-w-[530px] bg-[#0C0D11]/92 backdrop-blur-xl border border-white/[0.12] rounded-[14px] px-9 py-8 shadow-[0_36px_110px_rgba(0,0,0,0.95),inset_0_1px_0_rgba(255,255,255,0.09)] overflow-hidden"
      >
        {/* Specular Diagonal Prism Sweep */}
        <div
          aria-hidden="true"
          style={{ animation: 'monolith-light-sweep 2.1s cubic-bezier(0.22, 1, 0.36, 1) 0.35s both' }}
          className="pointer-events-none absolute inset-y-0 left-0 w-32 bg-gradient-to-r from-transparent via-white/[0.08] to-transparent"
        />

        {/* Top Instrument Bezel Header */}
        <div className="flex items-center justify-between mb-6 text-[9.5px] font-mono tracking-[0.16em] uppercase text-[#828897]">
          <div className="flex items-center gap-2">
            <span
              className={`w-2 h-2 rounded-full transition-colors duration-300 ${
                bootReady
                  ? 'bg-[#45C486] shadow-[0_0_10px_rgba(69,196,134,0.85)]'
                  : 'bg-[#38B2C4] shadow-[0_0_10px_rgba(56,178,196,0.8)]'
              }`}
            />
            <span>MONOLITH AUDIO WORKSTATION</span>
          </div>
          <span className="px-2 py-0.5 rounded bg-white/[0.04] border border-white/[0.07] text-[#E59A3C]">
            v{pkg.version}
          </span>
        </div>

        {/* Centerpiece: Dual Kinetic Rotary Encoders + Emblem + Wordmark Wipe */}
        <div className="flex flex-col items-center text-center py-2">
          <div className="relative w-40 h-40 flex items-center justify-center">
            {/* Ambient Cyan / Amber Backlight */}
            <div
              aria-hidden="true"
              className="absolute w-36 h-36 rounded-full blur-2xl opacity-55"
              style={{
                background:
                  'conic-gradient(from 40deg, rgba(56,178,196,0.55), rgba(229,154,60,0.38), rgba(56,178,196,0.55))',
              }}
            />

            {/* Outer Counter-Rotating Precision Dial Ring */}
            <svg
              aria-hidden="true"
              viewBox="0 0 160 160"
              style={{ animation: 'monolith-spin-cw 16s linear infinite' }}
              className="absolute inset-0 w-full h-full pointer-events-none"
            >
              <circle
                cx="80"
                cy="80"
                r="74"
                fill="none"
                stroke="rgba(255,255,255,0.08)"
                strokeWidth="1"
                strokeDasharray="2 7"
              />
              <path
                d="M 80 6 A 74 74 0 0 1 146 46"
                fill="none"
                stroke="#38B2C4"
                strokeWidth="2"
                strokeLinecap="round"
                opacity="0.75"
              />
              <path
                d="M 80 154 A 74 74 0 0 1 14 114"
                fill="none"
                stroke="#E59A3C"
                strokeWidth="2"
                strokeLinecap="round"
                opacity="0.75"
              />
            </svg>

            {/* Inner Fast-Spinning Signal Arc */}
            <svg
              aria-hidden="true"
              viewBox="0 0 132 132"
              style={{ animation: 'monolith-spin-ccw 9s linear infinite' }}
              className="absolute w-[132px] h-[132px] pointer-events-none"
            >
              <circle
                cx="66"
                cy="66"
                r="58"
                fill="none"
                stroke="rgba(56,178,196,0.16)"
                strokeWidth="1"
              />
              <path
                d="M 22 28 A 58 58 0 0 1 92 14"
                fill="none"
                stroke="#6AD2E1"
                strokeWidth="1.6"
                strokeLinecap="round"
                opacity="0.85"
              />
            </svg>

            {/* Emblem with Fluid Pop + Gentle Levitation */}
            <div
              style={{
                animation:
                  'monolith-emblem-pop 760ms cubic-bezier(0.16, 1, 0.3, 1) 120ms both, monolith-emblem-hover 4.4s ease-in-out 900ms infinite',
              }}
              className="relative z-10 flex items-center justify-center"
            >
              <img
                src={brandEmblem}
                alt="MONOLITH Emblem"
                className="w-28 h-28 object-contain select-none drop-shadow-[0_14px_30px_rgba(0,0,0,0.88)]"
              />
            </div>
          </div>

          {/* Official MONOLITH Wordmark Text Reveal */}
          <div
            style={{
              animation: 'monolith-wordmark-wipe 780ms cubic-bezier(0.16, 1, 0.3, 1) 320ms both',
            }}
            className="mt-4 overflow-hidden"
          >
            <img
              src={brandWordmark}
              alt="MONOLITH"
              className="h-10 w-auto max-w-[300px] object-contain select-none drop-shadow-[0_8px_20px_rgba(0,0,0,0.9)]"
            />
          </div>

          <p className="mt-3 text-[10px] font-mono tracking-[0.2em] uppercase text-[#949AA8]">
            64-Bit Float WASAPI · Offline Native DSP Studio
          </p>
        </div>

        {/* Fluid Meter Bar + Animated Progress Rail */}
        <div className="mt-7 pt-5 border-t border-white/[0.08] space-y-3">
          {/* Continuous Fluid Energy Rail */}
          <div className="relative w-full h-1.5 rounded-full bg-[#15171D] overflow-hidden border border-white/[0.06]">
            <div
              className="h-full rounded-full bg-gradient-to-r from-[#38B2C4] via-[#6AD2E1] to-[#E59A3C] transition-[width] duration-200 ease-out relative"
              style={{ width: `${Math.max(4, displayPct)}%` }}
            >
              <span
                aria-hidden="true"
                className="absolute right-0 top-1/2 -translate-y-1/2 w-3 h-3 rounded-full bg-white/80 blur-[3px]"
              />
            </div>
          </div>

          {/* 24-Segment Precision LED Meter */}
          <div
            className="hw-well p-1.5 rounded-[5px] border border-white/[0.05] grid gap-1"
            style={{ gridTemplateColumns: `repeat(${LED_SEGMENTS}, minmax(0, 1fr))` }}
          >
            {Array.from({ length: LED_SEGMENTS }, (_, idx) => {
              const lit = idx < activeSegments;
              const isWarmPeak = idx >= LED_SEGMENTS - 4;
              const colorClass = isWarmPeak
                ? 'bg-[#E59A3C] shadow-[0_0_8px_rgba(229,154,60,0.65)]'
                : 'bg-[#38B2C4] shadow-[0_0_8px_rgba(56,178,196,0.5)]';
              return (
                <div
                  key={idx}
                  className={`h-[5px] rounded-[1.5px] transition-all duration-150 ${
                    lit ? colorClass : 'bg-white/[0.05]'
                  }`}
                />
              );
            })}
          </div>

          <div className="flex items-center justify-between text-[10.5px] font-mono">
            <span className="text-[#D4D9E2] truncate pr-2">{bootStageLabel}</span>
            <div className="flex items-center gap-2.5 shrink-0">
              {bootReady && (
                <span className="text-[9.5px] text-[#7D8392]">Click to enter</span>
              )}
              <span className="text-[#6AD2E1] tabular-nums font-semibold">{roundedPct}%</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
