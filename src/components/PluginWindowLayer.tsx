import { FactoryControlContext, FactoryPlotHandle } from "./FactoryDirectControls";
import { StudioRack } from './StudioRack';
import { FACTORY_PANELS, FactoryGroup, FactoryPeaks, SettingDisplay, SettingPlot, factoryValue, signed } from './FactoryPanel';
import { LegacyFactoryPreview } from './LegacyFactoryPreview';
import '../factory-editors.css';
import { isStudioEffect } from '../data/studioEffects';
import { EffectLibrary } from './EffectLibrary';
import React, { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Copy, CopyPlus, Power, Trash2, X } from 'lucide-react';
import { engineBridge } from '../engine/tauriBridge';
import { AUX_SIDECHAIN_LOOP, auxSidechainFeedbackSources, supportsExternalSidechain } from '../engine/auxRouting';
import { useDawStore } from '../store/useDawStore';
import type { EqBand, PluginInstance, ProcessingMode } from '../types/daw';
import {
  NOTE_NAMES,
  STREAMING_LUFS_PRESETS,
  clamp,
  computeCompTransferDb,
  computeEqCurveGainDb,
} from '../utils/dawMath';
import { RotaryKnob } from './HardwareControls';

const EQ_MIN_HZ = 20;
const EQ_MAX_HZ = 20000;

function freqToNorm(hz: number): number {
  return Math.log10(clamp(hz, EQ_MIN_HZ, EQ_MAX_HZ) / EQ_MIN_HZ) / Math.log10(EQ_MAX_HZ / EQ_MIN_HZ);
}

interface EqDisplayProps {
  trackId: string;
  plugin: PluginInstance;
  scaleDb: number;
  selectedBandId: number;
  onSelectBand: (id: number) => void;
}

const EqCurveCanvas: React.FC<EqDisplayProps> = ({
  trackId,
  plugin,
  scaleDb,
  selectedBandId,
  onSelectBand,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const eqDrag = useRef<{id:number; band:EqBand; startX:number; startY:number} | null>(null);
  const bands = plugin.eqBands ?? [];

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const w = 500;
    const h = 156;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const draw = (fftBins?: Float32Array) => {
      ctx.fillStyle = '#090A0D';
      ctx.fillRect(0, 0, w, h);

      // Grid lines
      const gridFreqs = [30, 60, 120, 250, 500, 1000, 2500, 5000, 10000, 16000];
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.045)';
      ctx.lineWidth = 1;
      ctx.fillStyle = '#6A6E7A';
      ctx.font = '8.5px "JetBrains Mono", monospace';
      for (const f of gridFreqs) {
        const x = freqToNorm(f) * w;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
        ctx.stroke();
        ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, x + 2, h - 4);
      }

      const midY = h / 2;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.11)';
      ctx.beginPath();
      ctx.moveTo(0, midY);
      ctx.lineTo(w, midY);
      ctx.stroke();

      // Live rustfft background spectrum
      if (fftBins) {
        ctx.beginPath();
        ctx.moveTo(0, h);
        for (let i = 0; i < fftBins.length; i++) {
          const x = (i / (fftBins.length - 1)) * w;
          const y = h - clamp((fftBins[i] + 92) / 92, 0, 1) * (h * 0.86);
          ctx.lineTo(x, y);
        }
        ctx.lineTo(w, h);
        ctx.closePath();
        ctx.fillStyle = 'rgba(156, 163, 175, 0.09)';
        ctx.fill();
      }

      const plotCurve = (filter: 'All' | 'Mid' | 'Side', stroke: string, fill?: string) => {
        ctx.beginPath();
        for (let px = 0; px <= w; px += 3) {
          const hz = EQ_MIN_HZ * Math.pow(EQ_MAX_HZ / EQ_MIN_HZ, px / w);
          const db = computeEqCurveGainDb(bands, hz, filter);
          const y = midY - (db / scaleDb) * (h * 0.44);
          if (px === 0) ctx.moveTo(px, y);
          else ctx.lineTo(px, y);
        }
        ctx.strokeStyle = stroke;
        ctx.lineWidth = filter === 'All' ? 2 : 1.25;
        ctx.stroke();
        if (fill) {
          ctx.lineTo(w, midY);
          ctx.lineTo(0, midY);
          ctx.closePath();
          ctx.fillStyle = fill;
          ctx.fill();
        }
      };

      if (plugin.mode === 'MidSide') {
        plotCurve('Mid', '#E59A3C');
        plotCurve('Side', '#38B2C4');
      } else {
        plotCurve('All', '#E59A3C', 'rgba(229, 154, 60, 0.14)');
      }

      // Draw draggable/selectable band nodes
      for (const b of bands) {
        const bx = freqToNorm(b.freq) * w;
        const by = b.type === 'hp' || b.type === 'lp' ? midY : midY - (b.gain / scaleDb) * (h * 0.44);
        const isSel = b.id === selectedBandId;

        if (b.enabled && b.dynamicEnabled && Math.abs(b.dynamicRange) > 0.1) {
          const dy = (b.dynamicRange / scaleDb) * (h * 0.44);
          ctx.strokeStyle = 'rgba(56, 178, 196, 0.78)';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(bx, by);
          ctx.lineTo(bx, by - dy);
          ctx.stroke();
        }

        ctx.beginPath();
        ctx.arc(bx, clamp(by, 8, h - 12), isSel ? 7 : 5.2, 0, Math.PI * 2);
        ctx.fillStyle = !b.enabled
          ? '#20222A'
          : b.routing === 'Side'
            ? '#38B2C4'
            : '#E59A3C';
        ctx.fill();
        ctx.strokeStyle = isSel ? '#F4F5F7' : '#090A0D';
        ctx.lineWidth = isSel ? 1.75 : 1;
        ctx.stroke();

        ctx.fillStyle = b.enabled ? '#090A0D' : '#6A6E7A';
        ctx.font = 'bold 8px "JetBrains Mono", monospace';
        ctx.textAlign = 'center';
        ctx.fillText(String(b.id), bx, clamp(by, 8, h - 12) + 2.8);
        ctx.textAlign = 'start';
      }
    };

    draw();
    const unsub = engineBridge.subscribe((frame) => draw(frame.fftBins));
    return unsub;
  }, [bands, plugin.mode, scaleDb, selectedBandId]);

  return (
    <canvas
      ref={canvasRef}
      aria-label="EQ response and master spectrum. Left and right change frequency; up and down change gain."
      tabIndex={0}
      title="Drag EQ handle to adjust Frequency & Gain · Mouse wheel over handle to adjust Q"
      onPointerDown={(e) => {
        if (!e.isPrimary || e.button !== 0) return;
        const canvas = e.currentTarget;
        const rect = canvas.getBoundingClientRect();
        const w = 500;
        const h = 156;
        const midY = h / 2;
        const cx = ((e.clientX - rect.left) / rect.width) * w;
        const cy = ((e.clientY - rect.top) / rect.height) * h;

        let closest = bands[0];
        let bestDist = Infinity;
        for (const b of bands) {
          const bx = freqToNorm(b.freq) * w;
          const by =
            b.type === 'hp' || b.type === 'lp'
              ? midY
              : midY - (b.gain / scaleDb) * (h * 0.44);
          const d = Math.hypot(bx - cx, by - cy);
          if (d < bestDist) {
            bestDist = d;
            closest = b;
          }
        }
        if (!closest || bestDist > 24) return;
        onSelectBand(closest.id);
        eqDrag.current = {id:e.pointerId,band:closest,startX:e.clientX,startY:e.clientY};
        canvas.setPointerCapture(e.pointerId);
        canvas.focus();
        e.preventDefault();
      }}
      onPointerMove={e => {
        const drag=eqDrag.current;
        if (!drag || drag.id !== e.pointerId) return;
        const r=e.currentTarget.getBoundingClientRect();
        const fine = e.shiftKey ? 0.1 : 1;
        const freq=Math.round(EQ_MIN_HZ * (EQ_MAX_HZ/EQ_MIN_HZ)**clamp(
          freqToNorm(drag.band.freq)+(e.clientX-drag.startX)/r.width*fine,0,1));
        const gain=Number(clamp(drag.band.gain-(e.clientY-drag.startY)/r.height/.44*scaleDb*fine,-18,18).toFixed(1));
        const current=useDawStore.getState().tracks.find(t=>t.id===trackId)?.inserts.find(p=>p.id===plugin.id)?.eqBands?.find(b=>b.id===drag.band.id);
        if (!current) return;
        const nextGain=drag.band.type==='hp'||drag.band.type==='lp'?drag.band.gain:gain;
        if (current.freq!==freq || current.gain!==nextGain)
          useDawStore.getState().updateEqBand(trackId,plugin.id,drag.band.id,{freq,gain:nextGain});
      }}
      onLostPointerCapture={()=>{eqDrag.current=null}}
      onPointerCancel={()=>{eqDrag.current=null}}
      onKeyDown={e=>{
        const band=bands.find(b=>b.id===selectedBandId);
        if (!band || !['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key)) return;
        e.preventDefault();
        const direction=e.key==='ArrowRight'||e.key==='ArrowUp'?1:-1;
        if (e.key==='ArrowLeft'||e.key==='ArrowRight')
          useDawStore.getState().updateEqBand(trackId,plugin.id,band.id,{freq:clamp(Math.round(band.freq*2**(direction*(e.shiftKey?1:1/12))),20,20000)});
        else if (band.type!=='hp'&&band.type!=='lp')
          useDawStore.getState().updateEqBand(trackId,plugin.id,band.id,{gain:Number(clamp(band.gain+direction*(e.shiftKey?1:.1),-18,18).toFixed(1))});
      }}
      onWheel={(e) => {
        e.preventDefault();
        const active = bands.find((b) => b.id === selectedBandId);
        if (!active) return;
        const delta = e.deltaY < 0 ? 0.25 : -0.25;
        const nextQ = Number(clamp(active.q + delta, 0.25, 12).toFixed(2));
        useDawStore.getState().updateEqBand(trackId, plugin.id, active.id, { q: nextQ });
      }}
      className="factory-eq-canvas touch-none w-full h-[136px] block rounded-[5px] border border-white/[0.08] cursor-crosshair shadow-[inset_0_2px_8px_rgba(0,0,0,0.65)]"
    />
  );
};

interface SinglePluginWindowProps {
  trackId: string;
  plugin: PluginInstance;
  offsetIndex: number;
}

const SinglePluginWindow: React.FC<SinglePluginWindowProps> = ({
  trackId,
  plugin,
  offsetIndex,
}) => {
  const [initialIndex] = useState(offsetIndex);
  const [position, setPosition] = useState<{x: number; y: number} | null>(null);
  const grab = useRef<{x: number; y: number} | null>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement;
    const editor = editorRef.current;
    editor?.focus({ preventScroll: true });
    return () => {
      if (previous instanceof HTMLElement && previous !== document.body) {
        queueMicrotask(() => {
          if (previous.isConnected && document.activeElement === document.body) previous.focus({preventScroll: true});
        });
      }
    };
  }, []);
  const initialTop = `min(${68 + initialIndex * 24}px, 18dvh)`;
  const top = position ? `clamp(0px, ${position.y}px, calc(100dvh - 112px))` : initialTop;
  const tracks = useDawStore((s) => s.tracks);
  const togglePluginBypass = useDawStore((s) => s.togglePluginBypass);
  const setPluginMode = useDawStore((s) => s.setPluginMode);
  const setPluginSidechain = useDawStore((s) => s.setPluginSidechain);
  const setPluginParam = useDawStore((s) => s.setPluginParam);
  const updateEqBand = useDawStore((s) => s.updateEqBand);
  const closePluginWindow = useDawStore((s) => s.closePluginWindow);

  const track = tracks.find((t) => t.id === trackId);
  const panel = plugin.kind === 'external' ? null : FACTORY_PANELS[plugin.kind];
  const slotIndex = track?.inserts.findIndex(p => p.id === plugin.id) ?? -1;
  const slotNumber = slotIndex + 1;
  const totalSlots = track?.inserts.length ?? 0;
  const clean = useDawStore(s => s.cleanLogicPlayback);
  const openPluginWindow = useDawStore((s) => s.openPluginWindow);
  const duplicatePlugin = useDawStore((s) => s.duplicatePlugin);
  const movePluginStep = useDawStore((s) => s.movePluginStep);
  const removePlugin = useDawStore((s) => s.removePlugin);
  const applyPluginSnapshot = useDawStore((s) => s.applyPluginSnapshot);

  // Live A/B compare bank per open editor instance
  type BankSnapshot = {
    params: PluginInstance['params'];
    eqBands?: EqBand[];
    mode: ProcessingMode;
    sidechainSourceId: string | null;
  };
  const [abSlot, setAbSlot] = useState<'A' | 'B'>('A');
  const [abCache, setAbCache] = useState<{ A?: BankSnapshot; B?: BankSnapshot }>({});
  const [abPluginId, setAbPluginId] = useState(plugin.id);
  if (abPluginId !== plugin.id) {
    setAbPluginId(plugin.id);
    setAbSlot('A');
    setAbCache({});
  }
  const captureCurrentBank = (): BankSnapshot => ({
    params: { ...plugin.params },
    eqBands: plugin.eqBands ? plugin.eqBands.map((b) => ({ ...b })) : undefined,
    mode: plugin.mode,
    sidechainSourceId: plugin.sidechainSourceId,
  });
  const switchAbBank = (target: 'A' | 'B') => {
    if (target === abSlot) return;
    const currentSnap = captureCurrentBank();
    const nextCache = { ...abCache, [abSlot]: currentSnap };
    const storedTarget = nextCache[target];
    setAbCache(nextCache);
    setAbSlot(target);
    if (storedTarget) {
      applyPluginSnapshot(trackId, plugin.id, storedTarget);
    }
  };
  const copyToOtherBank = () => {
    const target = abSlot === 'A' ? 'B' : 'A';
    setAbCache((prev) => ({ ...prev, [abSlot]: captureCurrentBank(), [target]: captureCurrentBank() }));
    useDawStore.getState().showToast(`Copied ${abSlot} → ${target} for ${plugin.name}`);
  };
  const stepToSiblingInsert = (delta: -1 | 1) => {
    if (!track) return;
    const target = track.inserts[slotIndex + delta];
    if (!target) return;
    closePluginWindow(plugin.id);
    openPluginWindow(trackId, target.id);
  };
  const scSources = tracks.filter((t) => t.id !== trackId && (t.kind === 'audio' || t.kind === 'midi' || t.kind === 'aux'));
  const feedbackKeys = React.useMemo(() => supportsExternalSidechain(plugin)
    ? auxSidechainFeedbackSources(tracks, trackId)
    : new Set<string>(), [plugin.kind, tracks, trackId]);

  const num = (key: string, fallback: number) =>
    typeof plugin.params[key] === 'number' ? (plugin.params[key] as number) : fallback;
  const str = (key: string, fallback: string) =>
    typeof plugin.params[key] === 'string' ? (plugin.params[key] as string) : fallback;
  const bool = (key: string, fallback: boolean) =>
    typeof plugin.params[key] === 'boolean' ? (plugin.params[key] as boolean) : fallback;

  const renderBody = () => {
    if (plugin.kind === 'prism-eq' || plugin.kind === 'sculpt-eq' || plugin.kind === 'linear-eq') {
      const bands = plugin.eqBands ?? [];
      const selectedId = num('selectedBand', 1);
      const band = bands.find((b) => b.id === selectedId) ?? bands[0];
      const scaleDb = num('scaleDb', plugin.kind === 'linear-eq' ? 6 : 18);

      return (
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between text-[10px]">
            <span className="text-studio-muted">
              {plugin.kind === 'linear-eq'
                ? '8 bands · mastering scale'
                : plugin.kind === 'prism-eq' ? '6 bands · shelves and bells' : '8 bands · static and dynamic'}
            </span>
            <div className="flex items-center gap-1.5">
              <span className="text-[#6A6E7A] text-[9.5px]">Scale</span>
              <div className="hw-well flex items-center p-0.5 rounded-[4px] gap-0.5">
                {(plugin.kind === 'linear-eq' ? [3, 6, 12] : [6, 12, 18]).map((sc) => (
                  <button
                    key={sc}
                    type="button"
                    aria-pressed={scaleDb === sc}
                    onClick={() => setPluginParam(trackId, plugin.id, 'scaleDb', sc)}
                    className={`px-1.5 py-0.5 font-mono text-[9px] rounded-[3px] transition-colors ${
                      scaleDb === sc
                        ? 'bg-[#E59A3C]/20 text-[#F3B96A] font-medium'
                        : 'text-studio-muted hover:text-studio-ink'
                    }`}
                  >
                    ±{sc}dB
                  </button>
                ))}
              </div>
            </div>
          </div>

          <SettingDisplay title={plugin.kind === 'linear-eq' ? 'Mastering EQ response' : plugin.kind === 'prism-eq' ? 'Prism response' : 'Dynamic EQ response'}
            kind="Settings curve · master spectrum overlay" variant={plugin.kind}>
            <EqCurveCanvas
              trackId={trackId}
              plugin={plugin}
              scaleDb={scaleDb}
              selectedBandId={band?.id ?? selectedId}
              onSelectBand={(id) => setPluginParam(trackId, plugin.id, 'selectedBand', id)}
            />
            <div className="factory-axis"><span>20 Hz</span><span>{plugin.mode === 'MidSide' ? 'Amber: Mid · Cyan: Side' : 'Frequency · logarithmic'}</span><span>20 kHz</span></div>
          </SettingDisplay>

          {/* Band selector row */}
          <div className="factory-band-selector">
            {bands.map((b) => (
              <button
                key={b.id}
                type="button"
                aria-label={`Band ${b.id}${b.enabled ? '' : ', inactive'}`}
                aria-pressed={b.id === band?.id}
                onClick={() => setPluginParam(trackId, plugin.id, 'selectedBand', b.id)}
                className="factory-key"
              >
                B{b.id}
              </button>
            ))}
          </div>

          {/* Active band precision controls */}
          {band && (
            <FactoryGroup title={`Band ${band.id} controls`}>
              <div className="factory-eq-controls">
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    aria-pressed={band.enabled}
                    onClick={() => updateEqBand(trackId, plugin.id, band.id, { enabled: !band.enabled })}
                    className={`px-2 py-0.5 text-[9.5px] font-medium rounded-[4px] border transition-colors ${
                      band.enabled
                        ? 'bg-[#38B2C4]/20 border-[#38B2C4]/50 text-[#7ADCE9]'
                        : 'bg-studio-surface border-white/[0.08] text-[#6A6E7A]'
                    }`}
                  >
                    {band.enabled ? 'Active' : 'Off'}
                  </button>
                  <select
                    aria-label="EQ band filter type"
                    value={band.type}
                    onChange={(e) =>
                      updateEqBand(trackId, plugin.id, band.id, { type: e.target.value as EqBand['type'] })
                    }
                    className="h-6 bg-studio-surface border border-white/[0.08] rounded-[4px] text-[9.5px] text-studio-ink px-1.5 outline-none"
                  >
                    <option value="hp">High-Pass</option>
                    <option value="ls">Low Shelf</option>
                    <option value="bell">Bell</option>
                    <option value="hs">High Shelf</option>
                    <option value="lp">Low-Pass</option>
                  </select>
                  <select
                    aria-label="EQ band M/S routing"
                    value={band.routing}
                    onChange={(e) =>
                      updateEqBand(trackId, plugin.id, band.id, { routing: e.target.value as EqBand['routing'] })
                    }
                    className="h-6 bg-studio-surface border border-white/[0.08] rounded-[4px] text-[9.5px] text-[#7ADCE9] px-1.5 outline-none"
                  >
                    <option value="Stereo">Stereo</option>
                    <option value="Mid">Mid</option>
                    <option value="Side">Side</option>
                  </select>
                </div>
                {(band.type === 'hp' || band.type === 'lp') ? (
                  <div className="flex items-center gap-1 text-[9px] text-studio-muted">
                    <span>Slope:</span>
                    {([6, 12, 24, 48] as const).map((sl) => (
                      <button
                        key={sl}
                        type="button"
                        aria-pressed={(band.slope ?? 12) === sl}
                        onClick={() => updateEqBand(trackId, plugin.id, band.id, { slope: sl })}
                        className={`px-1.5 py-0.5 rounded-[3px] font-mono border transition-colors ${
                          (band.slope ?? 12) === sl
                            ? 'bg-[#E59A3C]/20 border-[#E59A3C]/50 text-[#F3B96A]'
                            : 'border-white/[0.08] text-studio-muted hover:text-studio-ink'
                        }`}
                      >
                        {sl}
                      </button>
                    ))}
                  </div>
                ) : (
                  plugin.kind === 'sculpt-eq' && (
                    <button
                      type="button"
                      aria-pressed={band.dynamicEnabled}
                      onClick={() =>
                        updateEqBand(trackId, plugin.id, band.id, {
                          dynamicEnabled: !band.dynamicEnabled,
                          dynamicRange: !band.dynamicEnabled ? -3 : 0,
                        })
                      }
                      className={`text-left px-2 py-0.5 text-[9.5px] rounded-[4px] border w-fit transition-colors ${
                        band.dynamicEnabled
                          ? 'bg-[#38B2C4]/15 border-[#38B2C4]/45 text-[#7ADCE9]'
                          : 'border-white/[0.08] text-studio-muted hover:text-studio-ink'
                      }`}
                    >
                      Dynamic EQ: {band.dynamicEnabled ? `${band.dynamicRange.toFixed(1)} dB` : 'Off'}
                    </button>
                  )
                )}
              </div>

              <div className="factory-key-row">
                <RotaryKnob
                  label="Freq"
                  value={band.freq}
                  min={20}
                  max={20000}
                  defaultValue={1000}
                  step={10}
                  displayValue={band.freq >= 1000 ? factoryValue(band.freq / 1000, 'kHz') : factoryValue(Math.round(band.freq), 'Hz')}
                  onChange={(v) => updateEqBand(trackId, plugin.id, band.id, { freq: v })}
                />
                <RotaryKnob
                  label="Gain"
                  value={band.gain}
                  min={-18}
                  max={18}
                  defaultValue={0}
                  step={0.1}
                  bipolar
                  displayValue={`${band.gain > 0 ? '+' : ''}${band.gain.toFixed(1)}dB`}
                  onChange={(v) => updateEqBand(trackId, plugin.id, band.id, { gain: v })}
                />
                <RotaryKnob
                  label="Q"
                  value={band.q}
                  min={0.3}
                  max={10}
                  defaultValue={1}
                  step={0.1}
                  accent="cyan"
                  displayValue={band.q.toFixed(2)}
                  onChange={(v) => updateEqBand(trackId, plugin.id, band.id, { q: v })}
                />
                {plugin.kind === 'sculpt-eq' && band.dynamicEnabled && (
                  <RotaryKnob
                    label="Dyn Rng"
                    value={band.dynamicRange}
                    min={-12}
                    max={12}
                    defaultValue={0}
                    step={0.5}
                    bipolar
                    accent="cyan"
                    displayValue={`${band.dynamicRange.toFixed(1)}dB`}
                    onChange={(v) => updateEqBand(trackId, plugin.id, band.id, { dynamicRange: v })}
                  />
                )}
              </div>
              </div>
            </FactoryGroup>
          )}
        </div>
      );
    }

    if (plugin.kind === 'glue-comp') {
      const thresh = num('thresholdDb', -16);
      const ratio = num('ratio', 3.5);
      const knee = num('kneeDb', 3.5);
      const circuit = str('circuit', 'VCA');
      const curvePts: string[] = [];
      for (let db = -48; db <= 0; db += 2) {
        const out = computeCompTransferDb(db, thresh, ratio, knee);
        const x = 24 + ((db + 48) / 48) * 432;
        const y = 94 - ((out + 48) / 48) * 83;
        curvePts.push(`${x.toFixed(1)},${clamp(y, 4, 102).toFixed(1)}`);
      }
      return (
        <div className="flex flex-col gap-3">
          <div className="factory-key-row justify-between">
            <div className="hw-well factory-key-row items-center gap-0.5 p-0.5 rounded-[5px]">
              {(['VCA', 'FET', 'Opto'] as const).map((c) => (
                <button
                  key={c}
                  type="button"
                  aria-pressed={circuit === c}
                  onClick={() => setPluginParam(trackId, plugin.id, 'circuit', c)}
                  className={`px-2.5 py-1 text-[10px] font-semibold rounded-[4px] transition-colors ${
                    circuit === c
                      ? 'bg-[#E59A3C]/20 text-[#F3B96A] ring-1 ring-inset ring-[#E59A3C]/45'
                      : 'text-studio-muted hover:text-studio-ink'
                  }`}
                >
                  {c}
                </button>
              ))}
            </div>
            <span className="font-mono text-[9.5px] text-[#7ADCE9]">
              SC HPF: {num('scHpfHz', 90)} Hz
            </span>
          </div>

          <SettingDisplay title="Bus compression transfer" kind="Static compression settings" variant="glue-transfer" readings={[
            ['Circuit', circuit], ['Threshold', factoryValue(thresh, 'dB')], ['Ratio', factoryValue(ratio, ':1')], ['Knee', factoryValue(knee, 'dB')],
          ]}>
            <SettingPlot label="Configured compressor curve without connection to live gain reduction">
              <line x1={24} y1={94} x2={456} y2={11} className="factory-reference"/>
              <polyline className="factory-trace" points={curvePts.join(' ')} />
              <FactoryPlotHandle controlKey="thresholdDb" x={456+9*thresh} y={11-83*thresh/48}
                decode={x=>(x-456)/9}/>
            </SettingPlot>
            <div className="factory-axis"><span>Input −48 dB</span><span>0 dB</span></div>
          </SettingDisplay>
          <div className="factory-grid">
            <FactoryGroup title="Compression">
              <RotaryKnob label="Thresh" value={thresh} min={-48} max={0} defaultValue={-16} step={0.5} displayValue={`${thresh.toFixed(1)}dB`} onChange={(v) => setPluginParam(trackId, plugin.id, 'thresholdDb', v)} />
              <RotaryKnob label="Ratio" value={ratio} min={1} max={20} defaultValue={3.5} step={0.5} displayValue={`${ratio.toFixed(1)}:1`} onChange={(v) => setPluginParam(trackId, plugin.id, 'ratio', v)} />
              <RotaryKnob label="Knee" value={knee} min={0} max={12} defaultValue={3.5} step={0.5} accent="neutral" displayValue={factoryValue(knee, 'dB')} onChange={(v) => setPluginParam(trackId, plugin.id, 'kneeDb', v)} />
            </FactoryGroup>
            <FactoryGroup title="Detector timing">
              <RotaryKnob label="Attack" value={num('attackMs', 12)} min={0.5} max={120} defaultValue={12} step={0.5} accent="cyan" displayValue={`${num('attackMs', 12).toFixed(1)}ms`} onChange={(v) => setPluginParam(trackId, plugin.id, 'attackMs', v)} />
              <RotaryKnob label="Release" value={num('releaseMs', 140)} min={15} max={800} defaultValue={140} step={5} accent="cyan" displayValue={`${Math.round(num('releaseMs', 140))}ms`} onChange={(v) => setPluginParam(trackId, plugin.id, 'releaseMs', v)} />
              <RotaryKnob label="SC HPF" value={num('scHpfHz', 90)} min={20} max={400} defaultValue={90} step={5} accent="cyan" displayValue={`${Math.round(num('scHpfHz', 90))}Hz`} onChange={(v) => setPluginParam(trackId, plugin.id, 'scHpfHz', v)} />
            </FactoryGroup>
            <FactoryGroup title="Parallel output">
              <RotaryKnob label="Mix" value={num('mixPct', 100)} min={0} max={100} defaultValue={100} step={1} displayValue={`${Math.round(num('mixPct', 100))}%`} onChange={(v) => setPluginParam(trackId, plugin.id, 'mixPct', v)} />
              <RotaryKnob label="Makeup" value={num('makeupDb', 0)} min={-6} max={18} defaultValue={0} step={0.2} displayValue={signed(num('makeupDb', 0), 'dB')} onChange={(v) => setPluginParam(trackId, plugin.id, 'makeupDb', v)} />
            </FactoryGroup>
          </div>
        </div>
      );
    }

    if (plugin.kind === 'multiband-comp') {
      const bands = [
        { id: 1, label: `Low < ${Math.round(num('xover1Hz', 140))}Hz`, tKey: 'b1Thresh', rKey: 'b1Ratio', gKey: 'b1Gain', sKey: 'b1Solo' },
        { id: 2, label: `Lo-Mid`, tKey: 'b2Thresh', rKey: 'b2Ratio', gKey: 'b2Gain', sKey: 'b2Solo' },
        { id: 3, label: `Hi-Mid`, tKey: 'b3Thresh', rKey: 'b3Ratio', gKey: 'b3Gain', sKey: 'b3Solo' },
        { id: 4, label: `High > ${(num('xover3Hz', 5200) / 1000).toFixed(1)}k`, tKey: 'b4Thresh', rKey: 'b4Ratio', gKey: 'b4Gain', sKey: 'b4Solo' },
      ];
      return (
        <div className="flex flex-col gap-2.5">
          <FactoryGroup title="Crossover frequencies">
            <div className="factory-crossover-controls w-full">
              {([[60,320,140],[400,2400,1100],[2600,10000,5200]] as const).map(([min,max,initial], i) => {
                const key = 'xover' + (i + 1) + 'Hz';
                const current = num(key, initial);
                return <label key={key}>
                  <span>X{i + 1}</span>
                  <input type="range" aria-label={`Crossover ${i + 1}`} aria-valuetext={factoryValue(current,'Hz')} min={min} max={max}
                    value={current} onChange={e => setPluginParam(trackId, plugin.id, key, Number(e.target.value))} className="mono-slider"/>
                  <output aria-hidden="true">{factoryValue(current,'Hz')}</output>
                </label>;
              })}
            </div>
          </FactoryGroup>
          <div className="factory-band-modules">
            {bands.map((b) => (
              <FactoryGroup key={b.id} title={b.label}>
                <div className="w-full flex items-center justify-between text-[9px]">
                  <span className="text-[#C8CDD6] font-medium truncate">Band {b.id}</span>
                  <button
                    type="button"
                    aria-label={`Solo band ${b.id}`}
                    aria-pressed={bool(b.sKey, false)}
                    onClick={() => setPluginParam(trackId, plugin.id, b.sKey, !bool(b.sKey, false))}
                    className={`w-4 h-4 font-semibold rounded-[3px] border text-[8px] ${
                      bool(b.sKey, false) ? 'bg-[#E59A3C]/25 border-[#E59A3C]/60 text-[#F3B96A]' : 'border-white/[0.1] text-[#6A6E7A]'
                    }`}
                  >
                    S
                  </button>
                </div>
                <RotaryKnob label="Thresh" size={28} value={num(b.tKey, -18)} min={-42} max={0} defaultValue={-18} step={0.5} displayValue={`${num(b.tKey, -18).toFixed(0)}dB`} onChange={(v) => setPluginParam(trackId, plugin.id, b.tKey, v)} />
                <RotaryKnob label="Ratio" size={28} accent="cyan" value={num(b.rKey, 2.5)} min={1} max={12} defaultValue={2.5} step={0.1} displayValue={`${num(b.rKey, 2.5).toFixed(1)}:1`} onChange={(v) => setPluginParam(trackId, plugin.id, b.rKey, v)} />
                <RotaryKnob label="Gain" size={28} bipolar value={num(b.gKey, 0)} min={-6} max={9} defaultValue={0} step={0.2} displayValue={`${num(b.gKey, 0).toFixed(1)}dB`} onChange={(v) => setPluginParam(trackId, plugin.id, b.gKey, v)} />
              </FactoryGroup>
            ))}
          </div>
        </div>
      );
    }

    if (isStudioEffect(plugin.kind)) {
      return <StudioRack kind={plugin.kind} trackId={trackId} plugin={plugin}/>;
    }
    if (plugin.kind === 'chorus') {
      return <FactoryGroup title="Modulation and blend">
        {([['Rate','rateHz',0.1,5,0.6,0.05,'Hz'],['Depth','depthMs',0,9,3,0.1,'ms'],['Mix','mixPct',0,100,38,1,'%']] as const).map(([label,key,min,max,initial,step,unit]) =>
          <RotaryKnob key={key} label={label} size={46} value={num(key,initial)} min={min} max={max} defaultValue={initial} step={step}
            displayValue={factoryValue(num(key,initial),unit)} onChange={v=>setPluginParam(trackId,plugin.id,key,v)}/>)}
      </FactoryGroup>;
    }
    if (plugin.kind === 'pitch-shift') {
      return <FactoryGroup title="Transpose and mix">
        {([['Transpose','semitones',-12,12,0,'st'],['Fine','cents',-100,100,0,'ct'],['Mix','mixPct',0,100,100,'%']] as const).map(([label,key,min,max,initial,unit]) =>
          <RotaryKnob key={key} label={label} size={44} bipolar={min<0} value={num(key,initial)} min={min} max={max} defaultValue={initial} step={1}
            displayValue={min<0?signed(num(key,initial),unit):factoryValue(num(key,initial),unit)} onChange={v=>setPluginParam(trackId,plugin.id,key,v)}/>)}
      </FactoryGroup>;
    }
    if (plugin.kind === 'gain') {
      return <FactoryGroup title="Output trim">
        <RotaryKnob label="Gain" size={72} bipolar value={num('gainDb', 0)} min={-96} max={24} step={0.1} defaultValue={0}
          displayValue={signed(num('gainDb',0), 'dB')} onChange={v => setPluginParam(trackId, plugin.id, 'gainDb', v)} />
      </FactoryGroup>;
    }

    if (plugin.kind === 'clamp-limiter') {
      const preset = str('targetPreset', 'spotify');
      return (
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-1.5 flex-wrap">
            <span className="text-[10px] text-studio-muted">Delivery target presets</span>
            <div className="hw-well factory-key-row gap-0.5 p-0.5 rounded-[5px]">
              {STREAMING_LUFS_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  aria-pressed={preset === p.id}
                  onClick={() => {
                    setPluginParam(trackId, plugin.id, 'targetPreset', p.id);
                    setPluginParam(trackId, plugin.id, 'ceilingDbtp', p.ceilingDbtp);
                    setPluginParam(trackId, plugin.id, 'driveDb', p.id === 'club' ? 8.2 : p.id === 'apple' ? 2.4 : 4.2);
                  }}
                  className={`px-2 py-0.5 font-mono text-[9px] rounded-[4px] transition-colors ${
                    preset === p.id
                      ? 'bg-[#E59A3C]/20 text-[#F3B96A] ring-1 ring-inset ring-[#E59A3C]/45'
                      : 'text-studio-muted hover:text-studio-ink'
                  }`}
                >
                  {p.label} ({p.targetLufs})
                </button>
              ))}
            </div>
          </div>
          <FactoryGroup title="Limiting stage">
            <RotaryKnob label="Drive / Gain" size={40} value={num('driveDb', 4.2)} min={0} max={18} defaultValue={4.2} step={0.1} displayValue={`+${num('driveDb', 4.2).toFixed(1)} dB`} onChange={(v) => setPluginParam(trackId, plugin.id, 'driveDb', v)} />
            <RotaryKnob label="Ceiling" size={40} accent="cyan" value={num('ceilingDbtp', -1.0)} min={-2.0} max={-0.1} defaultValue={-1.0} step={0.1} displayValue={factoryValue(num('ceilingDbtp', -1.0), 'dBFS')} onChange={(v) => setPluginParam(trackId, plugin.id, 'ceilingDbtp', v)} />
            <RotaryKnob label="Lookahead setting" size={40} accent="neutral" value={num('lookaheadMs', 1.5)} min={0} max={5} defaultValue={1.5} step={0.1} displayValue={`${num('lookaheadMs', 1.5).toFixed(1)} ms`} onChange={(v) => setPluginParam(trackId, plugin.id, 'lookaheadMs', v)} />
            <RotaryKnob label="Release" size={40} accent="neutral" value={num('releaseMs', 65)} min={10} max={400} defaultValue={65} step={5} displayValue={`${Math.round(num('releaseMs', 65))} ms`} onChange={(v) => setPluginParam(trackId, plugin.id, 'releaseMs', v)} />
          </FactoryGroup>
        </div>
      );
    }

    if (plugin.kind === 'stereofield') {
      const bassMono = num('bassMonoHz', 125);
      return (
        <div className="flex flex-col gap-3">
          <FactoryGroup title="Width and alignment">
            <RotaryKnob label="Mono Cutoff" value={bassMono} min={20} max={400} defaultValue={125} step={5} displayValue={`${Math.round(bassMono)} Hz`} onChange={(v) => setPluginParam(trackId, plugin.id, 'bassMonoHz', v)} />
            <RotaryKnob label="Low Width" accent="cyan" value={num('lowWidthPct', 0)} min={0} max={150} defaultValue={0} step={2} displayValue={`${Math.round(num('lowWidthPct', 0))}%`} onChange={(v) => setPluginParam(trackId, plugin.id, 'lowWidthPct', v)} />
            <RotaryKnob label="Mid Width" accent="cyan" value={num('midWidthPct', 106)} min={0} max={200} defaultValue={100} step={2} displayValue={`${Math.round(num('midWidthPct', 106))}%`} onChange={(v) => setPluginParam(trackId, plugin.id, 'midWidthPct', v)} />
            <RotaryKnob label="High Width" accent="cyan" value={num('highWidthPct', 124)} min={0} max={200} defaultValue={100} step={2} displayValue={`${Math.round(num('highWidthPct', 124))}%`} onChange={(v) => setPluginParam(trackId, plugin.id, 'highWidthPct', v)} />
            <RotaryKnob label="Haas" accent="neutral" value={num('haasMs', 0.4)} min={0} max={12} defaultValue={0} step={0.1} displayValue={`${num('haasMs', 0.4).toFixed(1)} ms`} onChange={(v) => setPluginParam(trackId, plugin.id, 'haasMs', v)} />
          </FactoryGroup>
        </div>
      );
    }

    if (plugin.kind === 'vocal-tune') {
      return (
        <div className="flex flex-col gap-3">
          <div className="factory-key-row justify-between bg-studio-base border border-white/[0.07] rounded-[6px] p-2">
            <div className="flex items-center gap-2 text-[10px]">
              <label className="flex items-center gap-1.5">
                <span className="text-studio-muted">Root</span>
                <select
                  value={str('root', 'F')}
                  onChange={(e) => setPluginParam(trackId, plugin.id, 'root', e.target.value)}
                  className="bg-studio-surface border border-white/[0.08] rounded-[4px] px-1.5 h-6 font-mono text-[#F3B96A] outline-none"
                >
                  {NOTE_NAMES.map((n) => (
                    <option key={n} value={n}>{n}</option>
                  ))}
                </select>
              </label>
              <label className="flex items-center gap-1.5">
                <span className="text-studio-muted">Scale</span>
                <select
                  value={str('scale', 'Minor')}
                  onChange={(e) => setPluginParam(trackId, plugin.id, 'scale', e.target.value)}
                  className="bg-studio-surface border border-white/[0.08] rounded-[4px] px-1.5 h-6 text-studio-ink outline-none"
                >
                  <option value="Minor">Minor</option>
                  <option value="Major">Major</option>
                  <option value="Dorian">Dorian</option>
                  <option value="Phrygian">Phrygian</option>
                  <option value="Harmonic Minor">Harmonic Minor</option><option value="Chromatic">Chromatic</option>
                </select>
              </label>
            </div>
            <button className="hw-keycap px-2 py-1" onClick={()=>{
              const state=useDawStore.getState();
              state.beginHistoryTransaction('Use project key');
              try {setPluginParam(trackId,plugin.id,'root',state.keyRoot);setPluginParam(trackId,plugin.id,'scale',state.keyScale);}
              finally {state.commitHistoryTransaction();}
            }}>Use project key</button>

          </div>
          <FactoryGroup title="Correction response">
            <RotaryKnob label="Retune Speed" size={38} value={num('retuneSpeedMs', 14)} min={0} max={200} defaultValue={14} step={1} displayValue={`${Math.round(num('retuneSpeedMs', 14))} ms`} onChange={(v) => setPluginParam(trackId, plugin.id, 'retuneSpeedMs', v)} />
            <RotaryKnob label="Humanize" size={38} accent="cyan" value={num('humanizePct', 32)} min={0} max={100} defaultValue={32} step={1} displayValue={`${Math.round(num('humanizePct', 32))}%`} onChange={(v) => setPluginParam(trackId, plugin.id, 'humanizePct', v)} />
            <RotaryKnob label="Correction" size={38} value={num('amountPct',100)} min={0} max={100} defaultValue={100} step={1} displayValue={num('amountPct',100)+'%'} onChange={v=>setPluginParam(trackId,plugin.id,'amountPct',v)} />
            <RotaryKnob label="Mix" size={38} value={num('mixPct', 100)} min={0} max={100} defaultValue={100} step={1} displayValue={`${Math.round(num('mixPct', 100))}%`} onChange={(v) => setPluginParam(trackId, plugin.id, 'mixPct', v)} />
          </FactoryGroup>
        </div>
      );
    }

    if (plugin.kind === 'warmth') {
      return (
        <div className="flex flex-col gap-3">
          <div className="factory-key-row justify-between">
            <div className="hw-well factory-key-row gap-0.5 p-0.5 rounded-[5px]">
              {(['Tape', 'Triode Tube', 'Transformer'] as const).map((c) => (
                <button
                  key={c}
                  type="button"
                  aria-pressed={str('circuit', 'Tape') === c}
                  onClick={() => setPluginParam(trackId, plugin.id, 'circuit', c)}
                  className={`px-2 py-0.5 text-[10px] rounded-[4px] transition-colors ${
                    str('circuit', 'Tape') === c
                      ? 'bg-[#E59A3C]/20 text-[#F3B96A] ring-1 ring-inset ring-[#E59A3C]/45'
                      : 'text-studio-muted hover:text-studio-ink'
                  }`}
                >
                  {c}
                </button>
              ))}
            </div>
            <button
              type="button"
              aria-pressed={bool('autoGain', true)}
              onClick={() => setPluginParam(trackId, plugin.id, 'autoGain', !bool('autoGain', true))}
              className={`px-2 py-0.5 text-[9.5px] rounded-[4px] border transition-colors ${
                bool('autoGain', true) ? 'bg-[#38B2C4]/15 border-[#38B2C4]/45 text-[#7ADCE9]' : 'border-white/[0.08] text-studio-muted'
              }`}
            >
              Auto-Gain: {bool('autoGain', true) ? 'ON' : 'OFF'}
            </button>
          </div>
          <FactoryGroup title="Drive, bias and blend">
            <RotaryKnob label="Drive" size={40} value={num('drivePct', 28)} min={0} max={100} defaultValue={28} step={1} displayValue={`${Math.round(num('drivePct', 28))}%`} onChange={(v) => setPluginParam(trackId, plugin.id, 'drivePct', v)} />
            <RotaryKnob label="Bias (Even/Odd)" size={40} bipolar accent="cyan" value={num('bias', 0.12)} min={-0.5} max={0.5} defaultValue={0} step={0.02} displayValue={num('bias', 0.12).toFixed(2)} onChange={(v) => setPluginParam(trackId, plugin.id, 'bias', v)} />
            <RotaryKnob label="Mix" size={40} accent="neutral" value={num('mixPct', 42)} min={0} max={100} defaultValue={42} step={1} displayValue={`${Math.round(num('mixPct', 42))}%`} onChange={(v) => setPluginParam(trackId, plugin.id, 'mixPct', v)} />
          </FactoryGroup>
        </div>
      );
    }

    if (plugin.kind === 'de-esser') {
      return (
        <div className="flex flex-col gap-3">
          <div className="factory-key-row justify-between">
            <div className="hw-well factory-key-row gap-0.5 p-0.5 rounded-[5px]">
              {(['Split-Band', 'Wideband'] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  aria-pressed={str('topology', 'Split-Band') === t}
                  onClick={() => setPluginParam(trackId, plugin.id, 'topology', t)}
                  className={`px-2 py-0.5 text-[10px] rounded-[4px] transition-colors ${
                    str('topology', 'Split-Band') === t
                      ? 'bg-[#38B2C4]/20 text-[#7ADCE9] ring-1 ring-inset ring-[#38B2C4]/45'
                      : 'text-studio-muted hover:text-studio-ink'
                  }`}
                >
                  {t}
                </button>
              ))}
            </div>
            <button
              type="button"
              aria-pressed={bool('listen', false)}
              onClick={() => setPluginParam(trackId, plugin.id, 'listen', !bool('listen', false))}
              className={`px-2 py-0.5 text-[9.5px] rounded-[4px] border transition-colors ${
                bool('listen', false) ? 'bg-[#E59A3C]/20 border-[#E59A3C]/50 text-[#F3B96A]' : 'border-white/[0.08] text-studio-muted'
              }`}
            >
              Listen Sibilance
            </button>
          </div>
          <FactoryGroup title="Sibilance detector">
            <RotaryKnob label="Frequency" size={38} accent="cyan" value={num('freqHz', 6850)} min={2000} max={12000} defaultValue={6850} step={50} displayValue={factoryValue(num('freqHz', 6850) / 1000, 'kHz')} onChange={(v) => setPluginParam(trackId, plugin.id, 'freqHz', v)} />
            <RotaryKnob label="Threshold" size={38} value={num('thresholdDb', -24)} min={-48} max={0} defaultValue={-24} step={0.5} displayValue={`${num('thresholdDb', -24).toFixed(1)}dB`} onChange={(v) => setPluginParam(trackId, plugin.id, 'thresholdDb', v)} />
            <RotaryKnob label="Max Range" size={38} value={num('rangeDb', -7.5)} min={-18} max={0} defaultValue={-7.5} step={0.5} displayValue={`${num('rangeDb', -7.5).toFixed(1)}dB`} onChange={(v) => setPluginParam(trackId, plugin.id, 'rangeDb', v)} />
          </FactoryGroup>
        </div>
      );
    }

    if (plugin.kind === 'horizon-reverb') {
      return (
        <div className="flex flex-col gap-3">
          <div className="hw-well flex gap-0.5 p-0.5 rounded-[5px] w-fit">
            {(['Room', 'Plate', 'Hall'] as const).map((alg) => (
              <button
                key={alg}
                type="button"
                aria-pressed={str('algorithm', 'Plate') === alg}
                onClick={() => setPluginParam(trackId, plugin.id, 'algorithm', alg)}
                className={`px-2.5 py-0.5 text-[10px] rounded-[4px] transition-colors ${
                  str('algorithm', 'Plate') === alg
                    ? 'bg-[#38B2C4]/20 text-[#7ADCE9] ring-1 ring-inset ring-[#38B2C4]/45'
                    : 'text-studio-muted hover:text-studio-ink'
                }`}
              >
                {alg}
              </button>
            ))}
          </div>
          <FactoryGroup title="Tail, width and blend">
            <RotaryKnob label="Pre-Delay" value={num('preDelayMs', 24)} min={0} max={150} defaultValue={24} step={1} displayValue={`${Math.round(num('preDelayMs', 24))}ms`} onChange={(v) => setPluginParam(trackId, plugin.id, 'preDelayMs', v)} />
            <RotaryKnob label="Decay" accent="cyan" value={num('decaySec', 2.15)} min={0.2} max={10} defaultValue={2.15} step={0.05} displayValue={`${num('decaySec', 2.15).toFixed(2)}s`} onChange={(v) => setPluginParam(trackId, plugin.id, 'decaySec', v)} />
            <RotaryKnob label="Damping" accent="neutral" value={num('dampingHz', 6400)} min={800} max={16000} defaultValue={6400} step={100} displayValue={factoryValue(num('dampingHz', 6400) / 1000, 'kHz')} onChange={(v) => setPluginParam(trackId, plugin.id, 'dampingHz', v)} />
            <RotaryKnob label="Width" accent="cyan" value={num('widthPct', 118)} min={0} max={180} defaultValue={100} step={2} displayValue={`${Math.round(num('widthPct', 118))}%`} onChange={(v) => setPluginParam(trackId, plugin.id, 'widthPct', v)} />
            <RotaryKnob label="Mix" value={num('mixPct', 100)} min={0} max={100} defaultValue={35} step={1} displayValue={`${Math.round(num('mixPct', 100))}%`} onChange={(v) => setPluginParam(trackId, plugin.id, 'mixPct', v)} />
          </FactoryGroup>
        </div>
      );
    }

    if (plugin.kind === 'echocraft-delay') {
      return (
        <div className="flex flex-col gap-3">
          <div className="factory-key-row justify-between">
            <div className="hw-well factory-key-row gap-0.5 p-0.5 rounded-[5px]">
              {(['Stereo', 'Ping-Pong', 'Tape'] as const).map((st) => (
                <button
                  key={st}
                  type="button"
                  aria-pressed={str('style', 'Ping-Pong') === st}
                  onClick={() => setPluginParam(trackId, plugin.id, 'style', st)}
                  className={`px-2 py-0.5 text-[10px] rounded-[4px] transition-colors ${
                    str('style', 'Ping-Pong') === st
                      ? 'bg-[#E59A3C]/20 text-[#F3B96A] ring-1 ring-inset ring-[#E59A3C]/45'
                      : 'text-studio-muted hover:text-studio-ink'
                  }`}
                >
                  {st}
                </button>
              ))}
            </div>
            <select
              aria-label="Delay tempo sync division"
              value={str('syncDiv', '1/8D')}
              onChange={(e) => setPluginParam(trackId, plugin.id, 'syncDiv', e.target.value)}
              className="h-6 bg-studio-surface border border-white/[0.08] rounded-[4px] font-mono text-[10px] text-[#7ADCE9] px-1.5 outline-none"
            >
              <option value="Free">Milliseconds</option><option value="1/4">1/4 Sync</option>
              <option value="1/8">1/8 Sync</option>
              <option value="1/8D">1/8D Dotted</option>
              <option value="1/8T">1/8T Triplet</option>
              <option value="1/16">1/16 Sync</option>
            </select>
          </div>
          {str('syncDiv','1/8D')==='Free' && <label className="effect-time">Echo time <input type="range" min={10} max={2000} step={1}
            aria-label="Echo time" aria-valuetext={factoryValue(num('timeMs',320),'ms')}
            value={num('timeMs',320)} onChange={e=>setPluginParam(trackId,plugin.id,'timeMs',Number(e.target.value))}/>{num('timeMs',320)} ms</label>}
          <FactoryGroup title="Feedback, filters and blend">
            <RotaryKnob label="Feedback" value={num('feedbackPct', 36)} min={0} max={92} defaultValue={36} step={1} displayValue={`${Math.round(num('feedbackPct', 36))}%`} onChange={(v) => setPluginParam(trackId, plugin.id, 'feedbackPct', v)} />
            <RotaryKnob label="Low Cut" accent="cyan" value={num('lowCutHz', 240)} min={20} max={1200} defaultValue={240} step={10} displayValue={`${Math.round(num('lowCutHz', 240))}Hz`} onChange={(v) => setPluginParam(trackId, plugin.id, 'lowCutHz', v)} />
            <RotaryKnob label="High Cut" accent="cyan" value={num('highCutHz', 4800)} min={1000} max={18000} defaultValue={4800} step={100} displayValue={factoryValue(num('highCutHz', 4800) / 1000, 'kHz')} onChange={(v) => setPluginParam(trackId, plugin.id, 'highCutHz', v)} />
            <RotaryKnob label="Mix" value={num('mixPct', 32)} min={0} max={100} defaultValue={32} step={1} displayValue={`${Math.round(num('mixPct', 32))}%`} onChange={(v) => setPluginParam(trackId, plugin.id, 'mixPct', v)} />
          </FactoryGroup>
        </div>
      );
    }

    return null;
  };

  return (
    <div
      ref={editorRef}
      role="dialog"
      tabIndex={-1}
      data-factory-editor
      data-family={panel?.[1]}
      aria-label={`${plugin.name} plugin editor`}
      onPointerDownCapture={() => {
        const state = useDawStore.getState();
        if (state.openPluginWindows.at(-1)?.pluginId !== plugin.id || state.selectedTrackId !== trackId)
          state.openPluginWindow(trackId, plugin.id);
      }}
      style={{
        right: position ? undefined : `min(${24 + initialIndex * 28}px, 7vw)`,
        left: position ? `clamp(0px, ${position.x}px, calc(100vw - min(554px, 93vw - 8px)))` : undefined,
        top,
        maxHeight: `calc(100dvh - ${top} - 4px)`,
      }}
      data-track-id={trackId}
      data-insert-id={plugin.id}
      data-effect={plugin.kind}
      className="stock-editor factory-editor fixed w-[554px] max-w-[calc(93vw-8px)] bg-studio-surface border border-white/[0.11] rounded-[8px] shadow-[0_24px_64px_rgba(0,0,0,0.78)] z-40 flex flex-col overflow-hidden"
    >
      {/* Header Bar with Stereo / Dual-Mono / Mid-Side & Sidechain Key Input */}
      <div data-plugin-titlebar
        onPointerDown={e => {
          if (!e.isPrimary || e.button !== 0 || (e.target as Element).closest('button,select,input,label')) return;
          const rect = e.currentTarget.parentElement!.getBoundingClientRect();
          grab.current = {x: e.clientX - rect.left, y: e.clientY - rect.top};
          e.currentTarget.setPointerCapture(e.pointerId);
          e.preventDefault();
        }}
        onPointerMove={e => {
          if (grab.current && e.currentTarget.hasPointerCapture(e.pointerId))
            setPosition({x: e.clientX - grab.current.x, y: e.clientY - grab.current.y});
        }}
        onLostPointerCapture={() => { grab.current = null; }}
        className="cursor-grab active:cursor-grabbing touch-none select-none min-h-10 shrink-0 flex-wrap py-1 bg-[#191B20] border-b border-white/[0.07] px-3.5 flex items-center justify-between gap-2">
        <div className="factory-title">
          <button
            type="button"
            aria-label={`Bypass ${plugin.name}`}
            aria-pressed={plugin.bypass}
            onClick={() => togglePluginBypass(trackId, plugin.id)}
            className={`w-6 h-6 flex items-center justify-center rounded-[4px] border transition-colors ${
              plugin.bypass
                ? 'bg-studio-base border-white/[0.08] text-[#555A66]'
                : 'bg-[#38B2C4]/20 border-[#38B2C4]/50 text-[#7ADCE9]'
            }`}
          >
            <Power className="w-3 h-3" />
          </button>
          <strong title={plugin.name}>{plugin.name}</strong>

        </div>

        <div className="factory-title-controls">
          {totalSlots > 1 && (
            <div className="hw-well flex items-center p-0.5 rounded-[5px] gap-0.5" title="Step between inserts on this track">
              <button
                type="button"
                aria-label="Previous insert in chain"
                disabled={slotIndex <= 0}
                onClick={() => stepToSiblingInsert(-1)}
                className="w-5 h-5 flex items-center justify-center rounded-[3px] text-studio-muted hover:text-white disabled:opacity-30 transition-colors"
              >
                <ChevronLeft className="w-3 h-3" />
              </button>
              <span className="font-mono text-[9px] text-[#B8C4CE] px-1 tabular-nums">
                {slotNumber}/{totalSlots}
              </span>
              <button
                type="button"
                aria-label="Next insert in chain"
                disabled={slotIndex < 0 || slotIndex >= totalSlots - 1}
                onClick={() => stepToSiblingInsert(1)}
                className="w-5 h-5 flex items-center justify-center rounded-[3px] text-studio-muted hover:text-white disabled:opacity-30 transition-colors"
              >
                <ChevronRight className="w-3 h-3" />
              </button>
            </div>
          )}

          {/* A / B Instant Audition Compare */}
          <div className="hw-well flex items-center p-0.5 rounded-[5px] gap-0.5" role="group" aria-label="A/B compare states">
            {(['A', 'B'] as const).map((slot) => (
              <button
                key={slot}
                type="button"
                aria-pressed={abSlot === slot}
                onClick={() => switchAbBank(slot)}
                title={`Switch to compare state ${slot}`}
                className={`px-1.5 py-0.5 font-mono text-[8.5px] rounded-[3px] transition-colors ${
                  abSlot === slot
                    ? 'bg-[#38B2C4]/24 text-[#8CE6F2] font-semibold'
                    : 'text-studio-muted hover:text-studio-ink'
                }`}
              >
                {slot}
              </button>
            ))}
            <button
              type="button"
              onClick={copyToOtherBank}
              title={`Copy current settings to ${abSlot === 'A' ? 'B' : 'A'}`}
              className="px-1 py-0.5 font-mono text-[8px] text-studio-muted hover:text-[#F3B96A] transition-colors"
            >
              <Copy className="w-2.5 h-2.5" />
            </button>
          </div>

          {/* Stereo / Dual-Mono / M/S Mode Switcher */}
          <div className="hw-well flex p-0.5 rounded-[5px]">
            {(
              [
                ['Stereo', 'ST'],
                ['DualMono', 'D/M'],
                ['MidSide', 'M/S'],
              ] as Array<[ProcessingMode, string]>
            ).map(([mode, lbl]) => (
              <button
                key={mode}
                type="button"
                aria-label={`${mode} processing mode`}
                aria-pressed={plugin.mode === mode}
                onClick={() => setPluginMode(trackId, plugin.id, mode)}
                className={`px-1.5 py-0.5 font-mono text-[8.5px] rounded-[3px] transition-colors ${
                  plugin.mode === mode
                    ? 'bg-[#E59A3C]/22 text-[#F3B96A] font-semibold'
                    : 'text-studio-muted hover:text-studio-ink'
                }`}
              >
                {lbl}
              </button>
            ))}
          </div>

          {/* External Sidechain Key Selector */}
          {supportsExternalSidechain(plugin) && <select
            aria-label={`External sidechain key for ${plugin.name}`}
            value={plugin.sidechainSourceId ?? ''}
            onChange={(e) => setPluginSidechain(trackId, plugin.id, e.target.value || null)}
            title={feedbackKeys.has(plugin.sidechainSourceId ?? '') ? AUX_SIDECHAIN_LOOP : 'Pre-insert sidechain key'}
            className="h-6 bg-studio-base border border-white/[0.08] rounded-[4px] text-[9.5px] text-[#C8CDD6] px-1.5 max-w-[112px] outline-none"
          >
            <option value="">SC: Internal</option>
            {scSources.map((src) => (
              <option key={src.id} value={src.id} disabled={feedbackKeys.has(src.id)}>
                SC: {src.name}{feedbackKeys.has(src.id) ? ' (routing loop)' : ''}
              </option>
            ))}
          </select>}

          <button
            type="button"
            aria-label={`Close ${plugin.name}`}
            onClick={() => closePluginWindow(plugin.id)}
            className="w-6 h-6 flex items-center justify-center rounded-[4px] text-studio-muted hover:bg-white/[0.07] hover:text-white transition-colors"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <div className="insert-owner" aria-label="Insert location">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <i style={{background: track?.color}} />
          <strong title={track?.name}>{track?.name}</strong>
          <span>Insert {slotNumber}</span>
          <span data-bypassed={plugin.bypass}>{plugin.bypass ? 'Bypassed' : clean ? 'On · Clean playback' : 'On'}</span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            aria-label="Move insert earlier in chain"
            disabled={slotIndex <= 0}
            onClick={() => movePluginStep(trackId, plugin.id, -1)}
            className="factory-mini-btn"
            title="Move up in signal chain"
          >
            <ArrowUp className="w-3 h-3" />
          </button>
          <button
            type="button"
            aria-label="Move insert later in chain"
            disabled={slotIndex < 0 || slotIndex >= totalSlots - 1}
            onClick={() => movePluginStep(trackId, plugin.id, 1)}
            className="factory-mini-btn"
            title="Move down in signal chain"
          >
            <ArrowDown className="w-3 h-3" />
          </button>
          <button
            type="button"
            aria-label={`Duplicate ${plugin.name}`}
            onClick={() => duplicatePlugin(trackId, plugin.id)}
            className="factory-mini-btn"
            title="Duplicate insert below"
          >
            <CopyPlus className="w-3 h-3" />
          </button>
          <button
            type="button"
            aria-label={`Remove ${plugin.name} from track`}
            onClick={() => removePlugin(trackId, plugin.id)}
            className="factory-mini-btn hover:text-[#F06C76]"
            title="Remove insert"
          >
            <Trash2 className="w-3 h-3" />
          </button>
        </div>
      </div>

      <div className="factory-scroll">
        {panel && <div className="factory-face">
          <div>
            <div className="factory-face-code"><span>Monolith DSP</span>{panel[0]}</div>
            <p>{panel[2]}</p>
          </div>
          <FactoryPeaks trackId={trackId}/>
        </div>}
        <EffectLibrary plugin={plugin} trackId={trackId}/>
        <div className={'factory-body' + (isStudioEffect(plugin.kind) ? '' : ' factory-legacy')}>
          <FactoryControlContext.Provider value={{trackId, plugin}}>
          {!isStudioEffect(plugin.kind) && <LegacyFactoryPreview plugin={plugin} trackId={trackId}/>}
          {renderBody()}
          </FactoryControlContext.Provider>
        </div>
      </div>
    </div>
  );
};

export const PluginWindowLayer: React.FC = () => {
  const openPluginWindows = useDawStore((s) => s.openPluginWindows);
  const tracks = useDawStore((s) => s.tracks);

  if (openPluginWindows.length === 0) return null;

  return (
    <>
      {openPluginWindows.map((win, idx) => {
        const track = tracks.find((t) => t.id === win.trackId);
        const plugin = track?.inserts.find((p) => p.id === win.pluginId);
        if (!plugin || plugin.kind === 'external') return null;
        return (
          <SinglePluginWindow
            key={JSON.stringify([win.trackId, plugin.id])}
            trackId={win.trackId}
            plugin={plugin}
            offsetIndex={idx}
          />
        );
      })}
    </>
  );
};
