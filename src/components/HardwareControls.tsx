import React, { useEffect, useId, useRef } from 'react';
import { engineBridge } from '../engine/tauriBridge';
import { clamp, dbToFaderNorm, faderNormToDb } from '../utils/dawMath';

interface RotaryKnobProps {
  label: string;
  value: number;
  min: number;
  max: number;
  defaultValue: number;
  step?: number;
  size?: number;
  accent?: 'amber' | 'cyan' | 'neutral';
  bipolar?: boolean;
  displayValue: string;
  onChange: (value: number) => void;
  compact?: boolean;
}

export const RotaryKnob: React.FC<RotaryKnobProps> = ({
  label,
  value,
  min,
  max,
  defaultValue,
  step = 0.1,
  size = 32,
  accent = 'amber',
  bipolar = false,
  displayValue,
  onChange,
  compact = false,
}) => {
  const gradId = useId();
  const dragRef = useRef<{ pointerId: number; startY: number; startVal: number } | null>(null);
  const norm = clamp((value - min) / (max - min || 1), 0, 1);
  const startAngle = -135;
  const endAngle = 135;
  const angle = startAngle + norm * (endAngle - startAngle);
  const strokeColor =
    accent === 'cyan' ? '#38B2C4' : accent === 'amber' ? '#E59A3C' : '#9AA0AE';

  const r = size * 0.42;
  const cx = size / 2;
  const cy = size / 2;

  const polarToCartesian = (deg: number) => {
    const rad = ((deg - 90) * Math.PI) / 180;
    return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
  };

  const describeArc = (a0: number, a1: number) => {
    const lo = Math.min(a0, a1);
    const hi = Math.max(a0, a1);
    if (hi - lo < 0.5) return '';
    const p0 = polarToCartesian(lo);
    const p1 = polarToCartesian(hi);
    const largeArc = hi - lo > 180 ? 1 : 0;
    return `M ${p0.x.toFixed(2)} ${p0.y.toFixed(2)} A ${r.toFixed(2)} ${r.toFixed(2)} 0 ${largeArc} 1 ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`;
  };

  const activeArc = bipolar ? describeArc(0, angle) : describeArc(startAngle, angle);

  const quantize = (v: number) => {
    const clamped = clamp(v, min, max);
    return Math.round(clamped / step) * step;
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!e.isPrimary || e.button !== 0 || dragRef.current) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { pointerId: e.pointerId, startY: e.clientY, startVal: value };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (dragRef.current?.pointerId !== e.pointerId) return;
    const sensitivity = e.shiftKey ? 450 : 140;
    const dy = dragRef.current.startY - e.clientY;
    const delta = (dy / sensitivity) * (max - min);
    onChange(quantize(dragRef.current.startVal + delta));
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (dragRef.current?.pointerId === e.pointerId) dragRef.current = null;
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    const fine = e.shiftKey ? step : (max - min) / 24;
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') {
      e.preventDefault();
      onChange(quantize(value + fine));
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') {
      e.preventDefault();
      onChange(quantize(value - fine));
    } else if (e.key === 'Home') {
      e.preventDefault();
      onChange(defaultValue);
    }
  };

  const pointerTip = polarToCartesian(angle);
  const innerX = cx + (pointerTip.x - cx) * 0.22;
  const innerY = cy + (pointerTip.y - cy) * 0.22;
  const outerX = cx + (pointerTip.x - cx) * 0.68;
  const outerY = cy + (pointerTip.y - cy) * 0.68;

  return (
    <div className="flex flex-col items-center select-none">
      {!compact && (
        <span className="text-[9.5px] font-medium text-[#858A96] leading-tight mb-0.5 whitespace-nowrap">
          {label}
        </span>
      )}
      <button
        type="button"
        role="slider"
        aria-label={label}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={Math.round(value * 100) / 100}
        aria-valuetext={displayValue}
        title={`${label}: ${displayValue} (drag vertically, double-click to reset)`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onLostPointerCapture={handlePointerUp}
        onDoubleClick={() => onChange(defaultValue)}
        onKeyDown={handleKeyDown}
        onWheel={(e) => {
          e.preventDefault();
          const dir = e.deltaY < 0 ? 1 : -1;
          onChange(quantize(value + dir * Math.max(step, (max - min) / 40)));
        }}
        className="studio-dial group relative flex items-center justify-center rounded-full cursor-ns-resize focus-visible:outline focus-visible:outline-[#E59A3C]"
        style={{ width: size, height: size }}
      >
        <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
          <defs>
            <radialGradient id={gradId} cx="36%" cy="28%" r="72%">
              <stop offset="0%" stopColor="#353841" />
              <stop offset="55%" stopColor="#202228" />
              <stop offset="100%" stopColor="#131519" />
            </radialGradient>
          </defs>
          {/* Recessed track arc */}
          <path
            d={describeArc(startAngle, endAngle)}
            fill="none"
            stroke="rgba(255,255,255,0.09)"
            strokeWidth={2.25}
            strokeLinecap="round"
          />
          {/* Illuminated active arc */}
          {activeArc && (
            <path
              d={activeArc}
              fill="none"
              stroke={strokeColor}
              strokeWidth={2.25}
              strokeLinecap="round"
            />
          )}
          {/* Machined dial cap */}
          <circle
            cx={cx}
            cy={cy}
            r={r * 0.74}
            fill={`url(#${gradId})`}
            stroke="rgba(255,255,255,0.12)"
            strokeWidth={0.85}
          />
          {/* Inner dark ring */}
          <circle
            cx={cx}
            cy={cy}
            r={r * 0.66}
            fill="none"
            stroke="rgba(0,0,0,0.45)"
            strokeWidth={0.75}
          />
          {/* Indicator line */}
          <line
            x1={innerX}
            y1={innerY}
            x2={outerX}
            y2={outerY}
            stroke="#F4F5F7"
            strokeWidth={1.65}
            strokeLinecap="round"
          />
        </svg>
      </button>
      <span className="font-mono tabular-nums text-[9.5px] text-[#C8CCD6] leading-tight mt-0.5 whitespace-nowrap">
        {displayValue}
      </span>
    </div>
  );
};

interface ChannelFaderProps {
  label: string;
  valueDb: number;
  height?: number;
  accent?: 'amber' | 'cyan';
  onChange: (db: number) => void;
  showTicks?: boolean;
}

const FADER_TICKS = [6, 0, -6, -12, -24, -48];

export const ChannelFader: React.FC<ChannelFaderProps> = ({
  label,
  valueDb,
  height = 128,
  accent = 'amber',
  onChange,
  showTicks = true,
}) => {
  const railRef = useRef<HTMLDivElement | null>(null);
  const norm = dbToFaderNorm(valueDb);
  const capH = 22;
  const usable = Math.max(20, height - capH);
  const topPx = (1 - norm) * usable;

  const updateFromClientY = (clientY: number) => {
    const rect = railRef.current?.getBoundingClientRect();
    if (!rect) return;
    const rel = clamp((clientY - rect.top - capH / 2) / usable, 0, 1);
    onChange(faderNormToDb(1 - rel));
  };

  return (
    <div className="relative flex items-center justify-center select-none" style={{ height }}>
      {showTicks && (
        <div className="relative w-4 mr-1 h-full pointer-events-none" aria-hidden="true">
          {FADER_TICKS.map((tick) => {
            const y = (1 - dbToFaderNorm(tick)) * usable + capH / 2;
            return (
              <div
                key={tick}
                className="absolute right-0 flex items-center gap-0.5 -translate-y-1/2"
                style={{ top: y }}
              >
                <span
                  className={`font-mono text-[7.5px] tabular-nums ${
                    tick === 0 ? 'text-[#E59A3C] font-semibold' : 'text-[#5E636F]'
                  }`}
                >
                  {tick}
                </span>
                <span
                  className={`h-px ${
                    tick === 0 ? 'w-1.5 bg-[#E59A3C]/70' : 'w-1 bg-white/[0.12]'
                  }`}
                />
              </div>
            );
          })}
        </div>
      )}
      <div
        ref={railRef}
        role="slider"
        tabIndex={0}
        aria-label={label}
        aria-valuemin={-72}
        aria-valuemax={6}
        aria-valuenow={Math.round(valueDb * 10) / 10}
        aria-valuetext={valueDb <= -71.5 ? '-inf dB' : `${valueDb.toFixed(1)} dB`}
        onPointerDown={(e) => {
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          updateFromClientY(e.clientY);
        }}
        onPointerMove={(e) => {
          if (e.buttons !== 1) return;
          updateFromClientY(e.clientY);
        }}
        onDoubleClick={() => onChange(0)}
        onKeyDown={(e) => {
          const step = e.shiftKey ? 0.2 : 1.0;
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            onChange(clamp(valueDb + step, -72, 6));
          } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            onChange(clamp(valueDb - step, -72, 6));
          } else if (e.key === 'Home') {
            e.preventDefault();
            onChange(0);
          }
        }}
        className="group relative w-6 h-full flex items-center justify-center cursor-ns-resize focus-visible:outline focus-visible:outline-[#E59A3C]"
      >
        {/* Recessed machined fader slot */}
        <div className="w-[4px] h-full rounded-[2px] bg-[#07080A] shadow-[inset_0_1px_3px_rgba(0,0,0,0.95),0_0_0_1px_rgba(255,255,255,0.05)]" />
        {/* Unity 0 dB reference hairline */}
        <div
          className="absolute left-0 right-0 h-px bg-white/[0.16] pointer-events-none"
          style={{ top: (1 - dbToFaderNorm(0)) * usable + capH / 2 }}
        />
        {/* Sculpted hardware fader cap */}
        <div
          className={`absolute left-0.5 right-0.5 rounded-[3px] border border-[#090A0C] pointer-events-none transition-[filter] duration-100 group-hover:brightness-110 ${
            accent === 'cyan' ? 'hardware-fader-cap-cyan' : 'hardware-fader-cap'
          }`}
          style={{ height: capH, top: topPx }}
        />
      </div>
    </div>
  );
};

interface LedMeterCanvasProps {
  trackIndex?: number; // omit for master stereo bus
  width?: number;
  height?: number;
  showGainReduction?: boolean;
  orientation?: 'vertical' | 'horizontal';
  testId?: string;
}

/** 60fps LED Peak + RMS + GR meter subscribing directly to the binary telemetry DataView stream (zero React re-renders). */
export const LedMeterCanvas: React.FC<LedMeterCanvasProps> = ({
  trackIndex,
  width = 14,
  height = 128,
  showGainReduction = false,
  orientation = 'vertical',
  testId,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const peakHoldRef = useRef({ l: -96, r: -96 });

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const dbToNorm = (db: number) => clamp((db + 60) / 63, 0, 1);

    const unsub = engineBridge.subscribe((frame) => {
      const theme = document.documentElement.dataset.studioTheme;
      const levelColor = theme === 'vector' ? '#CCFF00' : theme === 'studio-black' ? '#52DFE6' : '#34B37E';
      const m =
        trackIndex === undefined
          ? {
              peakL: frame.masterPeakL,
              peakR: frame.masterPeakR,
              rmsL: frame.masterRmsL,
              rmsR: frame.masterRmsR,
              grDb: frame.masterGrDb,
            }
          : frame.tracks[trackIndex] ?? {
              peakL: -96,
              peakR: -96,
              rmsL: -96,
              rmsR: -96,
              grDb: 0,
            };

      peakHoldRef.current.l =
        m.peakL > peakHoldRef.current.l ? m.peakL : Math.max(-96, peakHoldRef.current.l - 0.35);
      peakHoldRef.current.r =
        m.peakR > peakHoldRef.current.r ? m.peakR : Math.max(-96, peakHoldRef.current.r - 0.35);

      ctx.fillStyle = '#07080A';
      ctx.fillRect(0, 0, width, height);

      if (orientation === 'horizontal') {
        const chH = Math.max(2, (height - 3) / 2);
        const drawH = (peakDb: number, rmsDb: number, y: number) => {
          const pNorm = dbToNorm(peakDb);
          const rNorm = dbToNorm(rmsDb);
          const segs = Math.max(8, Math.floor(width / 3));
          for (let s = 0; s < segs; s++) {
            const frac = (s + 1) / segs;
            const x = s * (width / segs);
            const sw = Math.max(1, width / segs - 1);
            if (frac <= pNorm) {
              ctx.fillStyle = frac > 0.92 ? '#D64550' : frac > 0.74 ? '#E59A3C' : levelColor;
              ctx.globalAlpha = frac <= rNorm ? 0.95 : 0.55;
              ctx.fillRect(x, y, sw, chH);
            } else {
              ctx.fillStyle = '#15171C';
              ctx.globalAlpha = 1;
              ctx.fillRect(x, y, sw, chH);
            }
          }
          ctx.globalAlpha = 1;
        };
        drawH(m.peakL, m.rmsL, 1);
        drawH(m.peakR, m.rmsR, chH + 2);
        return;
      }

      const grW = showGainReduction ? 3 : 0;
      const gap = showGainReduction ? 2 : 0;
      const meterAreaW = width - grW - gap;
      const chW = Math.max(2, (meterAreaW - 3) / 2);
      const segs = Math.max(14, Math.floor(height / 3.5));
      const segStep = height / segs;

      const drawV = (peakDb: number, rmsDb: number, holdDb: number, x: number) => {
        const pNorm = dbToNorm(peakDb);
        const rNorm = dbToNorm(rmsDb);
        const hNorm = dbToNorm(holdDb);
        for (let s = 0; s < segs; s++) {
          const frac = (s + 1) / segs;
          const y = height - (s + 1) * segStep;
          const sh = Math.max(1.2, segStep - 1);
          if (frac <= pNorm) {
            ctx.fillStyle = frac > 0.92 ? '#D64550' : frac > 0.74 ? '#E59A3C' : levelColor;
            ctx.globalAlpha = frac <= rNorm ? 0.95 : 0.58;
            ctx.fillRect(x, y, chW, sh);
          } else {
            ctx.fillStyle = '#15171C';
            ctx.globalAlpha = 1;
            ctx.fillRect(x, y, chW, sh);
          }
        }
        ctx.globalAlpha = 1;
        if (hNorm > 0.04) {
          const hy = height - hNorm * height;
          ctx.fillStyle = hNorm > 0.92 ? '#F06C76' : '#F3C784';
          ctx.fillRect(x, Math.max(0, hy), chW, 1.5);
        }
      };

      drawV(m.peakL, m.rmsL, peakHoldRef.current.l, 1);
      drawV(m.peakR, m.rmsR, peakHoldRef.current.r, 2 + chW);

      // Tungsten gain-reduction bar dropping from top downward
      if (showGainReduction) {
        const gx = meterAreaW + gap;
        ctx.fillStyle = '#14161B';
        ctx.fillRect(gx, 0, grW, height);
        const grNorm = clamp(Math.abs(m.grDb) / 14, 0, 1);
        if (grNorm > 0.01) {
          ctx.fillStyle = '#E59A3C';
          ctx.fillRect(gx, 0, grW, grNorm * height);
        }
      }
    });

    return unsub;
  }, [trackIndex, width, height, showGainReduction, orientation]);

  return (
    <canvas
      ref={canvasRef}
      data-testid={testId}
      className="block rounded-[2px] border border-white/[0.06] shrink-0"
      style={{ width, height }}
      aria-hidden="true"
    />
  );
};
