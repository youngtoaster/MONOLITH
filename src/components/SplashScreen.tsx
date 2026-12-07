import React, { useEffect, useState } from 'react';
import brandEmblem from '../assets/brand/monolith-emblem.png';
import brandWordmark from '../assets/brand/monolith-wordmark.png';
import pkg from '../../package.json';
import { useDawStore } from '../store/useDawStore';

const LED_SEGMENTS = 18;

export const SplashScreen: React.FC = () => {
  const bootReady = useDawStore((s) => s.bootReady);
  const bootStageLabel = useDawStore((s) => s.bootStageLabel);
  const bootProgressPct = useDawStore((s) => s.bootProgressPct);

  const [minDelayDone, setMinDelayDone] = useState(false);
  const [fadingOut, setFadingOut] = useState(false);
  const [unmounted, setUnmounted] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => setMinDelayDone(true), 1350);
    return () => clearTimeout(t);
  }, []);

  useEffect(() => {
    if (!bootReady || !minDelayDone || fadingOut) return;
    setFadingOut(true);
    const t = setTimeout(() => setUnmounted(true), 340);
    return () => clearTimeout(t);
  }, [bootReady, minDelayDone, fadingOut]);

  if (unmounted) return null;

  const activeSegments = Math.max(
    1,
    Math.round((Math.min(100, Math.max(0, bootProgressPct)) / 100) * LED_SEGMENTS),
  );

  return (
    <div
      role="status"
      aria-label="Starting MONOLITH DAW"
      onClick={() => {
        if (bootReady) {
          setFadingOut(true);
          setTimeout(() => setUnmounted(true), 220);
        }
      }}
      className={`fixed inset-0 z-[100] bg-[#07080A] flex items-center justify-center p-6 transition-opacity duration-300 ${
        fadingOut ? 'opacity-0 pointer-events-none' : 'opacity-100'
      }`}
    >
      {/* Subtle Radial Architectural Backlight (Non-looping studio glow) */}
      <div
        aria-hidden="true"
        className="absolute inset-0 pointer-events-none"
        style={{
          background:
            'radial-gradient(circle at 50% 44%, rgba(56,178,196,0.12) 0%, rgba(229,154,60,0.05) 26%, rgba(7,8,10,0.98) 64%)',
        }}
      />

      {/* Precision Anodized Studio Hardware Splash Frame */}
      <div className="relative w-full max-w-[490px] bg-[#0D0E12] border border-white/[0.11] rounded-[12px] px-8 py-8 shadow-[0_32px_96px_rgba(0,0,0,0.92),inset_0_1px_0_rgba(255,255,255,0.07)] overflow-hidden">
        {/* Top Aluminum Rail + Hardware Rivets */}
        <div className="flex items-center justify-between mb-6 text-[9.5px] font-mono tracking-[0.14em] uppercase text-[#7B808E]">
          <div className="flex items-center gap-2">
            <span className="w-1.5 h-1.5 rounded-full bg-[#38B2C4]" />
            <span>MONOLITH STUDIO ENGINE</span>
          </div>
          <span className="text-[#E59A3C]">v{pkg.version}</span>
        </div>

        {/* Centerpiece: Official Emblem + Custom Cut Wordmark */}
        <div className="flex flex-col items-center text-center py-2">
          <div className="relative flex items-center justify-center">
            <div
              aria-hidden="true"
              className="absolute w-32 h-32 rounded-full blur-2xl opacity-35"
              style={{
                background:
                  'radial-gradient(circle, rgba(56,178,196,0.65) 0%, rgba(229,154,60,0.28) 60%, transparent 100%)',
              }}
            />
            <img
              src={brandEmblem}
              alt="MONOLITH Emblem"
              className="relative w-28 h-28 object-contain select-none drop-shadow-[0_12px_26px_rgba(0,0,0,0.85)]"
            />
          </div>

          <img
            src={brandWordmark}
            alt="MONOLITH"
            className="h-9 w-auto max-w-[270px] object-contain mt-4 select-none drop-shadow-[0_6px_18px_rgba(0,0,0,0.85)]"
          />

          <p className="mt-3 text-[10px] font-mono tracking-[0.18em] uppercase text-[#8A909E]">
            Standalone Windows DAW · 64-Bit Float DSP
          </p>
        </div>

        {/* Segmented LED Initialization Meter & Status */}
        <div className="mt-7 pt-5 border-t border-white/[0.07] space-y-2.5">
          <div
            className="hw-well p-1.5 rounded-[5px] border border-white/[0.05] grid gap-1"
            style={{ gridTemplateColumns: `repeat(${LED_SEGMENTS}, minmax(0, 1fr))` }}
          >
            {Array.from({ length: LED_SEGMENTS }, (_, idx) => {
              const lit = idx < activeSegments;
              const colorClass =
                idx >= LED_SEGMENTS - 3
                  ? 'bg-[#E59A3C] shadow-[0_0_8px_rgba(229,154,60,0.55)]'
                  : 'bg-[#38B2C4] shadow-[0_0_8px_rgba(56,178,196,0.45)]';
              return (
                <div
                  key={idx}
                  className={`h-[6px] rounded-[1.5px] transition-all duration-200 ${
                    lit ? colorClass : 'bg-white/[0.06]'
                  }`}
                />
              );
            })}
          </div>

          <div className="flex items-center justify-between text-[10.5px] font-mono">
            <span className="text-[#C8CDD8] truncate pr-2">{bootStageLabel}</span>
            <span className="text-[#38B2C4] tabular-nums shrink-0">{bootProgressPct}%</span>
          </div>
        </div>
      </div>
    </div>
  );
};
