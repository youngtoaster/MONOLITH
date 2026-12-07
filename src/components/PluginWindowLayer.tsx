import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ExternalLink, Power, RefreshCw, Save, Shield, Sliders, X } from 'lucide-react';
import { engineBridge, isTauriRuntime } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';
import type { EqBand, ExternalPluginParamInfo, PluginInstance, ProcessingMode } from '../types/daw';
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

    const unsub = engineBridge.subscribe((frame) => draw(frame.fftBins));
    return unsub;
  }, [bands, plugin.mode, scaleDb, selectedBandId]);

  return (
    <canvas
      ref={canvasRef}
      title="Drag EQ handle to adjust Frequency & Gain · Mouse wheel over handle to adjust Q"
      onMouseDown={(e) => {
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
        if (!closest) return;
        onSelectBand(closest.id);

        const updateFromPointer = (ev: MouseEvent) => {
          const r2 = canvas.getBoundingClientRect();
          const normX = clamp((ev.clientX - r2.left) / r2.width, 0, 1);
          const py = clamp(((ev.clientY - r2.top) / r2.height) * h, 8, h - 8);
          const freq = Math.round(EQ_MIN_HZ * Math.pow(EQ_MAX_HZ / EQ_MIN_HZ, normX));
          const gain =
            closest.type === 'hp' || closest.type === 'lp'
              ? closest.gain
              : Number(clamp(((midY - py) / (h * 0.44)) * scaleDb, -scaleDb, scaleDb).toFixed(1));
          useDawStore.getState().updateEqBand(trackId, plugin.id, closest.id, {
            enabled: true,
            freq,
            gain,
          });
        };

        updateFromPointer(e.nativeEvent);
        const onMove = (ev: MouseEvent) => updateFromPointer(ev);
        const onUp = () => {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
      }}
      onWheel={(e) => {
        e.preventDefault();
        const active = bands.find((b) => b.id === selectedBandId);
        if (!active) return;
        const delta = e.deltaY < 0 ? 0.25 : -0.25;
        const nextQ = Number(clamp(active.q + delta, 0.25, 12).toFixed(2));
        useDawStore.getState().updateEqBand(trackId, plugin.id, active.id, { q: nextQ });
      }}
      className="w-full h-[156px] block rounded-[5px] border border-white/[0.08] cursor-crosshair shadow-[inset_0_2px_8px_rgba(0,0,0,0.65)]"
    />
  );
};

interface ExternalPluginPanelProps {
  trackId: string;
  plugin: PluginInstance;
}

const ExternalPluginPanel: React.FC<ExternalPluginPanelProps> = ({ trackId, plugin }) => {
  const setPluginParam = useDawStore((s) => s.setPluginParam);
  const setExtParamValue = useDawStore((s) => s.setExternalPluginParamValue);
  const captureExternalPluginState = useDawStore((s) => s.captureExternalPluginState);
  const showToast = useDawStore((s) => s.showToast);

  const [params, setParams] = useState<ExternalPluginParamInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [openingGui, setOpeningGui] = useState(false);

  const num = (key: string, fallback: number) =>
    typeof plugin.params[key] === 'number' ? (plugin.params[key] as number) : fallback;

  const loadParams = useCallback(async () => {
    if (!isTauriRuntime()) return;
    setLoading(true);
    setError(null);
    try {
      const list = await engineBridge.getExternalPluginParams(plugin.id, plugin);
      setParams(list);
    } catch (err) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  }, [plugin]);

  useEffect(() => {
    void loadParams();
  }, [plugin.id, loadParams]);

  const handleOpenNativeGui = async () => {
    setOpeningGui(true);
    try {
      await engineBridge.openExternalPluginEditor(plugin.id, plugin);
    } catch (err) {
      showToast(`Native plugin UI: ${String(err)}`);
    } finally {
      setOpeningGui(false);
    }
  };

  const filteredParams = params
    .filter((p) => !p.readOnly && p.title.trim().length > 0)
    .filter((p) => !search.trim() || p.title.toLowerCase().includes(search.toLowerCase()))
    .slice(0, 64);

  return (
    <div className="flex flex-col gap-3">
      <div className="bg-[#0F1014] border border-white/[0.07] rounded-[6px] p-3 text-[11px] text-[#C8CDD6] flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="font-semibold text-[#F4F5F7] truncate">
              {plugin.vendor} · {plugin.name} ({plugin.externalFormat ?? 'VST3'})
            </div>
            <p className="text-[9.5px] text-[#7A808D] font-mono truncate">{plugin.externalPath}</p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => void handleOpenNativeGui()}
              disabled={openingGui || !isTauriRuntime()}
              className="h-7 px-2.5 rounded-[5px] bg-[#E59A3C] hover:bg-[#EEAA54] text-[#08090E] text-[10.5px] font-bold flex items-center gap-1.5 disabled:opacity-40 transition-colors"
            >
              <ExternalLink className="w-3 h-3" />
              {openingGui ? 'Opening...' : 'Native GUI'}
            </button>
            <button
              type="button"
              onClick={() => void captureExternalPluginState(trackId, plugin.id)}
              disabled={!isTauriRuntime()}
              title="Snapshot current 3rd-party plugin preset state into project"
              className="h-7 px-2 rounded-[5px] bg-[#1C1F27] hover:bg-[#262A35] border border-white/[0.08] text-[#D8DCE4] text-[10px] font-medium flex items-center gap-1 disabled:opacity-40"
            >
              <Save className="w-3 h-3 text-[#38B2C4]" />
              Save State
            </button>
          </div>
        </div>
        <div className="flex items-center justify-between text-[9.5px] text-[#848A98]">
          <span className="inline-flex items-center gap-1 text-[#34B37E] font-mono">
            <Shield className="w-3 h-3" /> Live Real-Time + Offline Host
          </span>
          <span className="font-mono">
            {plugin.stateChunkB64 ? `Preset Chunk: ${plugin.stateChunkB64.length} chars` : 'Default Init Patch'}
          </span>
        </div>
      </div>

      {/* Live Parameter Matrix */}
      <div className="bg-[#0F1014] border border-white/[0.07] rounded-[6px] p-2.5 flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[10.5px] font-semibold text-[#E8EBF0]">
            <Sliders className="w-3 h-3 text-[#E59A3C]" />
            <span>
              Parameters {params.length > 0 ? `(${params.filter((p) => !p.readOnly).length})` : ''}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter params..."
              className="hw-well h-6 w-36 rounded-[4px] border border-white/[0.08] px-2 text-[10px] text-[#ECEEF2] placeholder:text-[#5C6270] outline-none"
            />
            <button
              type="button"
              onClick={() => void loadParams()}
              title="Refresh parameter values from native plugin"
              className="h-6 px-2 rounded-[4px] bg-[#1B1E26] hover:bg-[#252934] border border-white/[0.08] text-[#C8CDD6] text-[10px] flex items-center gap-1"
            >
              <RefreshCw className={`w-2.5 h-2.5 ${loading ? 'animate-spin' : ''}`} />
              Sync
            </button>
          </div>
        </div>

        {error ? (
          <div className="text-[10px] text-[#F06C76] py-2 px-2 bg-[#161215] rounded border border-[#F06C76]/25">
            {error}
          </div>
        ) : filteredParams.length === 0 ? (
          <div className="text-[10px] text-[#787E8C] py-4 text-center">
            {loading
              ? 'Loading plugin parameter table...'
              : 'Click "Native GUI" to edit controls inside the plugin window or press Sync after playback starts.'}
          </div>
        ) : (
          <div className="max-h-48 overflow-y-auto pr-1 grid grid-cols-2 gap-2">
            {filteredParams.map((param) => {
              const current =
                plugin.externalParams?.[param.id] !== undefined
                  ? plugin.externalParams[param.id]
                  : param.valueNormalized;
              return (
                <div
                  key={param.id}
                  className="bg-[#15171D] border border-white/[0.06] rounded-[4px] px-2 py-1.5 flex flex-col gap-1"
                >
                  <div className="flex items-center justify-between gap-1 text-[9.5px]">
                    <span className="text-[#DDE1E8] truncate font-medium" title={param.title}>
                      {param.title}
                    </span>
                    <span className="font-mono text-[#7ADCE9] shrink-0 text-[9px]">
                      {Math.round(current * 100)}%
                    </span>
                  </div>
                  <input
                    type="range"
                    aria-label={param.title}
                    min={0}
                    max={1}
                    step={param.stepCount > 1 ? 1 / param.stepCount : 0.005}
                    value={current}
                    onChange={(e) => {
                      const nextVal = Number(e.target.value);
                      setExtParamValue(trackId, plugin.id, param.id, nextVal);
                    }}
                    className="w-full h-1.5 accent-[#E59A3C] cursor-pointer"
                  />
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Monolith Insert Mix & Output Trim */}
      <div className="grid grid-cols-2 gap-3 bg-[#0F1014] border border-white/[0.07] rounded-[6px] p-2.5">
        <RotaryKnob
          label="Wet / Dry Mix"
          value={num('mixPct', 100)}
          min={0}
          max={100}
          defaultValue={100}
          step={1}
          displayValue={`${Math.round(num('mixPct', 100))}%`}
          onChange={(v) => setPluginParam(trackId, plugin.id, 'mixPct', v)}
        />
        <RotaryKnob
          label="Output Trim"
          bipolar
          accent="cyan"
          value={num('outputDb', 0)}
          min={-24}
          max={24}
          defaultValue={0}
          step={0.2}
          displayValue={`${num('outputDb', 0) >= 0 ? '+' : ''}${num('outputDb', 0).toFixed(1)}dB`}
          onChange={(v) => setPluginParam(trackId, plugin.id, 'outputDb', v)}
        />
      </div>
    </div>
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
  const tracks = useDawStore((s) => s.tracks);
  const togglePluginBypass = useDawStore((s) => s.togglePluginBypass);
  const setPluginMode = useDawStore((s) => s.setPluginMode);
  const setPluginSidechain = useDawStore((s) => s.setPluginSidechain);
  const setPluginParam = useDawStore((s) => s.setPluginParam);
  const updateEqBand = useDawStore((s) => s.updateEqBand);
  const closePluginWindow = useDawStore((s) => s.closePluginWindow);

  const track = tracks.find((t) => t.id === trackId);
  const scSources = tracks.filter((t) => t.id !== trackId && (t.kind === 'audio' || t.kind === 'midi' || t.kind === 'aux'));

  const num = (key: string, fallback: number) =>
    typeof plugin.params[key] === 'number' ? (plugin.params[key] as number) : fallback;
  const str = (key: string, fallback: string) =>
    typeof plugin.params[key] === 'string' ? (plugin.params[key] as string) : fallback;
  const bool = (key: string, fallback: boolean) =>
    typeof plugin.params[key] === 'boolean' ? (plugin.params[key] as boolean) : fallback;

  const renderBody = () => {
    if (plugin.kind === 'sculpt-eq' || plugin.kind === 'linear-eq') {
      const bands = plugin.eqBands ?? [];
      const selectedId = num('selectedBand', 1);
      const band: EqBand = bands.find((b) => b.id === selectedId) ?? bands[0];
      const scaleDb = num('scaleDb', plugin.kind === 'linear-eq' ? 6 : 18);

      return (
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between text-[10px]">
            <span className="text-[#8E94A0]">
              {plugin.kind === 'linear-eq'
                ? `Linear-Phase FIR (${num('phaseLatencySamples', 2048)} smp)`
                : '8-Band Parametric & Dynamic EQ (rustfft)'}
            </span>
            <div className="flex items-center gap-1.5">
              <span className="text-[#6A6E7A] text-[9.5px]">Scale</span>
              <div className="hw-well flex items-center p-0.5 rounded-[4px] gap-0.5">
                {(plugin.kind === 'linear-eq' ? [3, 6, 12] : [6, 12, 18]).map((sc) => (
                  <button
                    key={sc}
                    type="button"
                    onClick={() => setPluginParam(trackId, plugin.id, 'scaleDb', sc)}
                    className={`px-1.5 py-0.5 font-mono text-[9px] rounded-[3px] transition-colors ${
                      scaleDb === sc
                        ? 'bg-[#E59A3C]/20 text-[#F3B96A] font-medium'
                        : 'text-[#8E94A0] hover:text-[#EAECEF]'
                    }`}
                  >
                    ±{sc}dB
                  </button>
                ))}
              </div>
            </div>
          </div>

          <EqCurveCanvas
            trackId={trackId}
            plugin={plugin}
            scaleDb={scaleDb}
            selectedBandId={band.id}
            onSelectBand={(id) => setPluginParam(trackId, plugin.id, 'selectedBand', id)}
          />

          {/* Band selector row */}
          <div className="hw-well flex items-center gap-0.5 p-0.5 rounded-[5px]">
            {bands.map((b) => (
              <button
                key={b.id}
                type="button"
                onClick={() => setPluginParam(trackId, plugin.id, 'selectedBand', b.id)}
                className={`flex-1 py-1 font-mono text-[9.5px] rounded-[4px] transition-colors ${
                  b.id === band.id
                    ? 'bg-[#E59A3C]/20 text-[#F3B96A] font-semibold ring-1 ring-inset ring-[#E59A3C]/45'
                    : b.enabled
                      ? 'text-[#C8CDD6] hover:bg-white/[0.04]'
                      : 'text-[#5A5F6B] hover:text-[#8E94A0]'
                }`}
              >
                B{b.id}
              </button>
            ))}
          </div>

          {/* Active band precision controls */}
          {band && (
            <div className="bg-[#0F1014] border border-white/[0.07] rounded-[6px] p-2.5 flex items-center justify-between gap-2 flex-wrap shadow-[inset_0_1px_4px_rgba(0,0,0,0.45)]">
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    aria-pressed={band.enabled}
                    onClick={() => updateEqBand(trackId, plugin.id, band.id, { enabled: !band.enabled })}
                    className={`px-2 py-0.5 text-[9.5px] font-medium rounded-[4px] border transition-colors ${
                      band.enabled
                        ? 'bg-[#38B2C4]/20 border-[#38B2C4]/50 text-[#7ADCE9]'
                        : 'bg-[#17191E] border-white/[0.08] text-[#6A6E7A]'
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
                    className="h-6 bg-[#17191E] border border-white/[0.08] rounded-[4px] text-[9.5px] text-[#EAECEF] px-1.5 outline-none"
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
                    className="h-6 bg-[#17191E] border border-white/[0.08] rounded-[4px] text-[9.5px] text-[#7ADCE9] px-1.5 outline-none"
                  >
                    <option value="Stereo">Stereo</option>
                    <option value="Mid">Mid</option>
                    <option value="Side">Side</option>
                  </select>
                </div>
                {(band.type === 'hp' || band.type === 'lp') ? (
                  <div className="flex items-center gap-1 text-[9px] text-[#8E94A0]">
                    <span>Slope:</span>
                    {([6, 12, 24, 48] as const).map((sl) => (
                      <button
                        key={sl}
                        type="button"
                        onClick={() => updateEqBand(trackId, plugin.id, band.id, { slope: sl })}
                        className={`px-1.5 py-0.5 rounded-[3px] font-mono border transition-colors ${
                          (band.slope ?? 12) === sl
                            ? 'bg-[#E59A3C]/20 border-[#E59A3C]/50 text-[#F3B96A]'
                            : 'border-white/[0.08] text-[#7A808D] hover:text-[#EAECEF]'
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
                      onClick={() =>
                        updateEqBand(trackId, plugin.id, band.id, {
                          dynamicEnabled: !band.dynamicEnabled,
                          dynamicRange: !band.dynamicEnabled ? -3 : 0,
                        })
                      }
                      className={`text-left px-2 py-0.5 text-[9.5px] rounded-[4px] border w-fit transition-colors ${
                        band.dynamicEnabled
                          ? 'bg-[#38B2C4]/15 border-[#38B2C4]/45 text-[#7ADCE9]'
                          : 'border-white/[0.08] text-[#7A808D] hover:text-[#EAECEF]'
                      }`}
                    >
                      Dynamic EQ: {band.dynamicEnabled ? `${band.dynamicRange.toFixed(1)} dB` : 'Off'}
                    </button>
                  )
                )}
              </div>

              <div className="flex items-center gap-3">
                <RotaryKnob
                  label="Freq"
                  value={band.freq}
                  min={20}
                  max={20000}
                  defaultValue={1000}
                  step={10}
                  displayValue={band.freq >= 1000 ? `${(band.freq / 1000).toFixed(2)}k` : `${Math.round(band.freq)}Hz`}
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
        const x = ((db + 48) / 48) * 140;
        const y = 110 - ((out + 48) / 48) * 110;
        curvePts.push(`${x.toFixed(1)},${clamp(y, 2, 108).toFixed(1)}`);
      }
      return (
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <div className="hw-well flex items-center gap-0.5 p-0.5 rounded-[5px]">
              {(['VCA', 'FET', 'Opto'] as const).map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setPluginParam(trackId, plugin.id, 'circuit', c)}
                  className={`px-2.5 py-1 text-[10px] font-semibold rounded-[4px] transition-colors ${
                    circuit === c
                      ? 'bg-[#E59A3C]/20 text-[#F3B96A] ring-1 ring-inset ring-[#E59A3C]/45'
                      : 'text-[#8E94A0] hover:text-[#EAECEF]'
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

          <div className="flex gap-3 items-center">
            <svg width={140} height={110} className="bg-[#090A0D] border border-white/[0.08] rounded-[5px] shrink-0 shadow-[inset_0_2px_6px_rgba(0,0,0,0.6)]">
              <line x1={0} y1={110} x2={140} y2={0} stroke="rgba(255,255,255,0.1)" strokeDasharray="3 3" />
              <polyline fill="none" stroke="#E59A3C" strokeWidth={2} points={curvePts.join(' ')} />
            </svg>
            <div className="grid grid-cols-4 gap-3 flex-1">
              <RotaryKnob label="Thresh" value={thresh} min={-48} max={0} defaultValue={-16} step={0.5} displayValue={`${thresh.toFixed(1)}dB`} onChange={(v) => setPluginParam(trackId, plugin.id, 'thresholdDb', v)} />
              <RotaryKnob label="Ratio" value={ratio} min={1} max={20} defaultValue={3.5} step={0.5} displayValue={`${ratio.toFixed(1)}:1`} onChange={(v) => setPluginParam(trackId, plugin.id, 'ratio', v)} />
              <RotaryKnob label="Attack" value={num('attackMs', 12)} min={0.5} max={120} defaultValue={12} step={0.5} accent="cyan" displayValue={`${num('attackMs', 12).toFixed(1)}ms`} onChange={(v) => setPluginParam(trackId, plugin.id, 'attackMs', v)} />
              <RotaryKnob label="Release" value={num('releaseMs', 140)} min={15} max={800} defaultValue={140} step={5} accent="cyan" displayValue={`${Math.round(num('releaseMs', 140))}ms`} onChange={(v) => setPluginParam(trackId, plugin.id, 'releaseMs', v)} />
              <RotaryKnob label="Knee" value={knee} min={0} max={12} defaultValue={3.5} step={0.5} accent="neutral" displayValue={`${knee.toFixed(1)}dB`} onChange={(v) => setPluginParam(trackId, plugin.id, 'kneeDb', v)} />
              <RotaryKnob label="SC HPF" value={num('scHpfHz', 90)} min={20} max={400} defaultValue={90} step={5} accent="cyan" displayValue={`${Math.round(num('scHpfHz', 90))}Hz`} onChange={(v) => setPluginParam(trackId, plugin.id, 'scHpfHz', v)} />
              <RotaryKnob label="Mix" value={num('mixPct', 100)} min={0} max={100} defaultValue={100} step={1} displayValue={`${Math.round(num('mixPct', 100))}%`} onChange={(v) => setPluginParam(trackId, plugin.id, 'mixPct', v)} />
              <RotaryKnob label="Makeup" value={num('makeupDb', 0)} min={-6} max={18} defaultValue={0} step={0.2} displayValue={`+${num('makeupDb', 0).toFixed(1)}dB`} onChange={(v) => setPluginParam(trackId, plugin.id, 'makeupDb', v)} />
            </div>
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
          <div className="grid grid-cols-3 gap-2 text-[9.5px] bg-[#0F1014] border border-white/[0.07] rounded-[5px] p-2">
            <label className="flex items-center justify-between gap-1">
              <span className="text-[#7A808D]">X1</span>
              <input type="range" min={60} max={320} value={num('xover1Hz', 140)} onChange={(e) => setPluginParam(trackId, plugin.id, 'xover1Hz', Number(e.target.value))} className="mono-slider flex-1" />
              <span className="font-mono text-[#EAECEF] w-10 text-right">{Math.round(num('xover1Hz', 140))}</span>
            </label>
            <label className="flex items-center justify-between gap-1">
              <span className="text-[#7A808D]">X2</span>
              <input type="range" min={400} max={2400} value={num('xover2Hz', 1100)} onChange={(e) => setPluginParam(trackId, plugin.id, 'xover2Hz', Number(e.target.value))} className="mono-slider flex-1" />
              <span className="font-mono text-[#EAECEF] w-10 text-right">{Math.round(num('xover2Hz', 1100))}</span>
            </label>
            <label className="flex items-center justify-between gap-1">
              <span className="text-[#7A808D]">X3</span>
              <input type="range" min={2600} max={10000} value={num('xover3Hz', 5200)} onChange={(e) => setPluginParam(trackId, plugin.id, 'xover3Hz', Number(e.target.value))} className="mono-slider flex-1" />
              <span className="font-mono text-[#EAECEF] w-10 text-right">{Math.round(num('xover3Hz', 5200))}</span>
            </label>
          </div>
          <div className="grid grid-cols-4 gap-2">
            {bands.map((b) => (
              <div key={b.id} className="bg-[#0F1014] border border-white/[0.07] rounded-[6px] p-2 flex flex-col items-center gap-2">
                <div className="w-full flex items-center justify-between text-[9px]">
                  <span className="text-[#C8CDD6] font-medium truncate">{b.label}</span>
                  <button
                    type="button"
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
              </div>
            ))}
          </div>
        </div>
      );
    }

    if (plugin.kind === 'clamp-limiter') {
      const preset = str('targetPreset', 'spotify');
      return (
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-1.5 flex-wrap">
            <span className="text-[10px] text-[#8E94A0]">4× Oversampled True-Peak · ebur128 Target:</span>
            <div className="hw-well flex gap-0.5 p-0.5 rounded-[5px]">
              {STREAMING_LUFS_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => {
                    setPluginParam(trackId, plugin.id, 'targetPreset', p.id);
                    setPluginParam(trackId, plugin.id, 'ceilingDbtp', p.ceilingDbtp);
                    setPluginParam(trackId, plugin.id, 'driveDb', p.id === 'club' ? 8.2 : p.id === 'apple' ? 2.4 : 4.2);
                  }}
                  className={`px-2 py-0.5 font-mono text-[9px] rounded-[4px] transition-colors ${
                    preset === p.id
                      ? 'bg-[#E59A3C]/20 text-[#F3B96A] ring-1 ring-inset ring-[#E59A3C]/45'
                      : 'text-[#8E94A0] hover:text-[#EAECEF]'
                  }`}
                >
                  {p.label} ({p.targetLufs})
                </button>
              ))}
            </div>
          </div>
          <div className="grid grid-cols-4 gap-3 bg-[#0F1014] border border-white/[0.07] rounded-[6px] p-3">
            <RotaryKnob label="Drive / Gain" size={40} value={num('driveDb', 4.2)} min={0} max={18} defaultValue={4.2} step={0.1} displayValue={`+${num('driveDb', 4.2).toFixed(1)} dB`} onChange={(v) => setPluginParam(trackId, plugin.id, 'driveDb', v)} />
            <RotaryKnob label="Ceiling" size={40} accent="cyan" value={num('ceilingDbtp', -1.0)} min={-2.0} max={-0.1} defaultValue={-1.0} step={0.1} displayValue={`${num('ceilingDbtp', -1.0).toFixed(1)} dBTP`} onChange={(v) => setPluginParam(trackId, plugin.id, 'ceilingDbtp', v)} />
            <RotaryKnob label="Lookahead" size={40} accent="neutral" value={num('lookaheadMs', 1.5)} min={0} max={5} defaultValue={1.5} step={0.1} displayValue={`${num('lookaheadMs', 1.5).toFixed(1)} ms`} onChange={(v) => setPluginParam(trackId, plugin.id, 'lookaheadMs', v)} />
            <RotaryKnob label="Release" size={40} accent="neutral" value={num('releaseMs', 65)} min={10} max={400} defaultValue={65} step={5} displayValue={`${Math.round(num('releaseMs', 65))} ms`} onChange={(v) => setPluginParam(trackId, plugin.id, 'releaseMs', v)} />
          </div>
        </div>
      );
    }

    if (plugin.kind === 'stereofield') {
      const bassMono = num('bassMonoHz', 125);
      return (
        <div className="flex flex-col gap-3">
          <div className="bg-[#090A0D] border border-white/[0.08] rounded-[6px] p-2.5">
            <div className="flex justify-between text-[9.5px] mb-1.5">
              <span className="text-[#E59A3C] font-medium">Bass Mono-Maker Zone (&lt; {Math.round(bassMono)} Hz → Pure Mono)</span>
              <span className="text-[#7ADCE9] font-mono">Phase-Safe: {bool('phaseSafe', true) ? 'ON' : 'OFF'}</span>
            </div>
            <div className="h-5 w-full bg-[#131417] rounded-[4px] overflow-hidden flex border border-white/[0.08]">
              <div
                className="h-full bg-[#E59A3C]/25 border-r border-[#E59A3C]/70 flex items-center justify-center font-mono text-[8.5px] text-[#F3B96A]"
                style={{ width: `${clamp((bassMono / 400) * 55, 10, 55)}%` }}
              >
                MONO
              </div>
              <div className="flex-1 h-full bg-[#38B2C4]/15 flex items-center justify-center font-mono text-[8.5px] text-[#7ADCE9]">
                STEREO FIELD ({Math.round(num('highWidthPct', 124))}% High)
              </div>
            </div>
          </div>
          <div className="grid grid-cols-5 gap-2">
            <RotaryKnob label="Mono Cutoff" value={bassMono} min={20} max={400} defaultValue={125} step={5} displayValue={`${Math.round(bassMono)} Hz`} onChange={(v) => setPluginParam(trackId, plugin.id, 'bassMonoHz', v)} />
            <RotaryKnob label="Low Width" accent="cyan" value={num('lowWidthPct', 0)} min={0} max={150} defaultValue={0} step={2} displayValue={`${Math.round(num('lowWidthPct', 0))}%`} onChange={(v) => setPluginParam(trackId, plugin.id, 'lowWidthPct', v)} />
            <RotaryKnob label="Mid Width" accent="cyan" value={num('midWidthPct', 106)} min={0} max={200} defaultValue={100} step={2} displayValue={`${Math.round(num('midWidthPct', 106))}%`} onChange={(v) => setPluginParam(trackId, plugin.id, 'midWidthPct', v)} />
            <RotaryKnob label="High Width" accent="cyan" value={num('highWidthPct', 124)} min={0} max={200} defaultValue={100} step={2} displayValue={`${Math.round(num('highWidthPct', 124))}%`} onChange={(v) => setPluginParam(trackId, plugin.id, 'highWidthPct', v)} />
            <RotaryKnob label="Haas" accent="neutral" value={num('haasMs', 0.4)} min={0} max={12} defaultValue={0} step={0.1} displayValue={`${num('haasMs', 0.4).toFixed(1)} ms`} onChange={(v) => setPluginParam(trackId, plugin.id, 'haasMs', v)} />
          </div>
        </div>
      );
    }

    if (plugin.kind === 'vocal-tune') {
      return (
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2 bg-[#0F1014] border border-white/[0.07] rounded-[6px] p-2">
            <div className="flex items-center gap-2 text-[10px]">
              <label className="flex items-center gap-1.5">
                <span className="text-[#7A808D]">Root</span>
                <select
                  value={str('root', 'F')}
                  onChange={(e) => setPluginParam(trackId, plugin.id, 'root', e.target.value)}
                  className="bg-[#17191E] border border-white/[0.08] rounded-[4px] px-1.5 h-6 font-mono text-[#F3B96A] outline-none"
                >
                  {NOTE_NAMES.map((n) => (
                    <option key={n} value={n}>{n}</option>
                  ))}
                </select>
              </label>
              <label className="flex items-center gap-1.5">
                <span className="text-[#7A808D]">Scale</span>
                <select
                  value={str('scale', 'Minor')}
                  onChange={(e) => setPluginParam(trackId, plugin.id, 'scale', e.target.value)}
                  className="bg-[#17191E] border border-white/[0.08] rounded-[4px] px-1.5 h-6 text-[#EAECEF] outline-none"
                >
                  <option value="Minor">Minor</option>
                  <option value="Major">Major</option>
                  <option value="Dorian">Dorian</option>
                  <option value="Phrygian">Phrygian</option>
                  <option value="Harmonic Minor">Harmonic Minor</option>
                </select>
              </label>
            </div>
            <button
              type="button"
              aria-pressed={bool('preserveFormant', true)}
              onClick={() => setPluginParam(trackId, plugin.id, 'preserveFormant', !bool('preserveFormant', true))}
              className={`px-2 py-1 text-[9.5px] rounded-[4px] border transition-colors ${
                bool('preserveFormant', true)
                  ? 'bg-[#38B2C4]/20 border-[#38B2C4]/50 text-[#7ADCE9]'
                  : 'border-white/[0.08] text-[#7A808D]'
              }`}
            >
              Preserve Formant
            </button>
          </div>
          <div className="grid grid-cols-4 gap-3">
            <RotaryKnob label="Retune Speed" size={38} value={num('retuneSpeedMs', 14)} min={0} max={200} defaultValue={14} step={1} displayValue={`${Math.round(num('retuneSpeedMs', 14))} ms`} onChange={(v) => setPluginParam(trackId, plugin.id, 'retuneSpeedMs', v)} />
            <RotaryKnob label="Humanize" size={38} accent="cyan" value={num('humanizePct', 32)} min={0} max={100} defaultValue={32} step={1} displayValue={`${Math.round(num('humanizePct', 32))}%`} onChange={(v) => setPluginParam(trackId, plugin.id, 'humanizePct', v)} />
            <RotaryKnob label="Formant" size={38} bipolar accent="neutral" value={num('formantShift', 0)} min={-12} max={12} defaultValue={0} step={0.5} displayValue={`${num('formantShift', 0).toFixed(1)} st`} onChange={(v) => setPluginParam(trackId, plugin.id, 'formantShift', v)} />
            <RotaryKnob label="Mix" size={38} value={num('mixPct', 100)} min={0} max={100} defaultValue={100} step={1} displayValue={`${Math.round(num('mixPct', 100))}%`} onChange={(v) => setPluginParam(trackId, plugin.id, 'mixPct', v)} />
          </div>
        </div>
      );
    }

    if (plugin.kind === 'warmth') {
      return (
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <div className="hw-well flex gap-0.5 p-0.5 rounded-[5px]">
              {(['Tape', 'Triode Tube', 'Transformer'] as const).map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setPluginParam(trackId, plugin.id, 'circuit', c)}
                  className={`px-2 py-0.5 text-[10px] rounded-[4px] transition-colors ${
                    str('circuit', 'Tape') === c
                      ? 'bg-[#E59A3C]/20 text-[#F3B96A] ring-1 ring-inset ring-[#E59A3C]/45'
                      : 'text-[#8E94A0] hover:text-[#EAECEF]'
                  }`}
                >
                  {c}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => setPluginParam(trackId, plugin.id, 'autoGain', !bool('autoGain', true))}
              className={`px-2 py-0.5 text-[9.5px] rounded-[4px] border transition-colors ${
                bool('autoGain', true) ? 'bg-[#38B2C4]/15 border-[#38B2C4]/45 text-[#7ADCE9]' : 'border-white/[0.08] text-[#7A808D]'
              }`}
            >
              Auto-Gain: {bool('autoGain', true) ? 'ON' : 'OFF'}
            </button>
          </div>
          <div className="grid grid-cols-3 gap-4 bg-[#0F1014] border border-white/[0.07] rounded-[6px] p-3">
            <RotaryKnob label="Drive" size={40} value={num('drivePct', 28)} min={0} max={100} defaultValue={28} step={1} displayValue={`${Math.round(num('drivePct', 28))}%`} onChange={(v) => setPluginParam(trackId, plugin.id, 'drivePct', v)} />
            <RotaryKnob label="Bias (Even/Odd)" size={40} bipolar accent="cyan" value={num('bias', 0.12)} min={-0.5} max={0.5} defaultValue={0} step={0.02} displayValue={num('bias', 0.12).toFixed(2)} onChange={(v) => setPluginParam(trackId, plugin.id, 'bias', v)} />
            <RotaryKnob label="Mix" size={40} accent="neutral" value={num('mixPct', 42)} min={0} max={100} defaultValue={42} step={1} displayValue={`${Math.round(num('mixPct', 42))}%`} onChange={(v) => setPluginParam(trackId, plugin.id, 'mixPct', v)} />
          </div>
        </div>
      );
    }

    if (plugin.kind === 'de-esser') {
      return (
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <div className="hw-well flex gap-0.5 p-0.5 rounded-[5px]">
              {(['Split-Band', 'Wideband'] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setPluginParam(trackId, plugin.id, 'topology', t)}
                  className={`px-2 py-0.5 text-[10px] rounded-[4px] transition-colors ${
                    str('topology', 'Split-Band') === t
                      ? 'bg-[#38B2C4]/20 text-[#7ADCE9] ring-1 ring-inset ring-[#38B2C4]/45'
                      : 'text-[#8E94A0] hover:text-[#EAECEF]'
                  }`}
                >
                  {t}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => setPluginParam(trackId, plugin.id, 'listen', !bool('listen', false))}
              className={`px-2 py-0.5 text-[9.5px] rounded-[4px] border transition-colors ${
                bool('listen', false) ? 'bg-[#E59A3C]/20 border-[#E59A3C]/50 text-[#F3B96A]' : 'border-white/[0.08] text-[#8E94A0]'
              }`}
            >
              Listen Sibilance
            </button>
          </div>
          <div className="grid grid-cols-3 gap-4 bg-[#0F1014] border border-white/[0.07] rounded-[6px] p-3">
            <RotaryKnob label="Frequency" size={38} accent="cyan" value={num('freqHz', 6850)} min={2000} max={12000} defaultValue={6850} step={50} displayValue={`${(num('freqHz', 6850) / 1000).toFixed(2)}k`} onChange={(v) => setPluginParam(trackId, plugin.id, 'freqHz', v)} />
            <RotaryKnob label="Threshold" size={38} value={num('thresholdDb', -24)} min={-48} max={0} defaultValue={-24} step={0.5} displayValue={`${num('thresholdDb', -24).toFixed(1)}dB`} onChange={(v) => setPluginParam(trackId, plugin.id, 'thresholdDb', v)} />
            <RotaryKnob label="Max Range" size={38} value={num('rangeDb', -7.5)} min={-18} max={0} defaultValue={-7.5} step={0.5} displayValue={`${num('rangeDb', -7.5).toFixed(1)}dB`} onChange={(v) => setPluginParam(trackId, plugin.id, 'rangeDb', v)} />
          </div>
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
                onClick={() => setPluginParam(trackId, plugin.id, 'algorithm', alg)}
                className={`px-2.5 py-0.5 text-[10px] rounded-[4px] transition-colors ${
                  str('algorithm', 'Plate') === alg
                    ? 'bg-[#38B2C4]/20 text-[#7ADCE9] ring-1 ring-inset ring-[#38B2C4]/45'
                    : 'text-[#8E94A0] hover:text-[#EAECEF]'
                }`}
              >
                {alg}
              </button>
            ))}
          </div>
          <div className="grid grid-cols-5 gap-2 bg-[#0F1014] border border-white/[0.07] rounded-[6px] p-3">
            <RotaryKnob label="Pre-Delay" value={num('preDelayMs', 24)} min={0} max={150} defaultValue={24} step={1} displayValue={`${Math.round(num('preDelayMs', 24))}ms`} onChange={(v) => setPluginParam(trackId, plugin.id, 'preDelayMs', v)} />
            <RotaryKnob label="Decay" accent="cyan" value={num('decaySec', 2.15)} min={0.2} max={10} defaultValue={2.15} step={0.05} displayValue={`${num('decaySec', 2.15).toFixed(2)}s`} onChange={(v) => setPluginParam(trackId, plugin.id, 'decaySec', v)} />
            <RotaryKnob label="Damping" accent="neutral" value={num('dampingHz', 6400)} min={800} max={16000} defaultValue={6400} step={100} displayValue={`${(num('dampingHz', 6400) / 1000).toFixed(1)}k`} onChange={(v) => setPluginParam(trackId, plugin.id, 'dampingHz', v)} />
            <RotaryKnob label="Width" accent="cyan" value={num('widthPct', 118)} min={0} max={180} defaultValue={100} step={2} displayValue={`${Math.round(num('widthPct', 118))}%`} onChange={(v) => setPluginParam(trackId, plugin.id, 'widthPct', v)} />
            <RotaryKnob label="Mix" value={num('mixPct', 100)} min={0} max={100} defaultValue={35} step={1} displayValue={`${Math.round(num('mixPct', 100))}%`} onChange={(v) => setPluginParam(trackId, plugin.id, 'mixPct', v)} />
          </div>
        </div>
      );
    }

    if (plugin.kind === 'echocraft-delay') {
      return (
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <div className="hw-well flex gap-0.5 p-0.5 rounded-[5px]">
              {(['Stereo', 'Ping-Pong', 'Tape'] as const).map((st) => (
                <button
                  key={st}
                  type="button"
                  onClick={() => setPluginParam(trackId, plugin.id, 'style', st)}
                  className={`px-2 py-0.5 text-[10px] rounded-[4px] transition-colors ${
                    str('style', 'Ping-Pong') === st
                      ? 'bg-[#E59A3C]/20 text-[#F3B96A] ring-1 ring-inset ring-[#E59A3C]/45'
                      : 'text-[#8E94A0] hover:text-[#EAECEF]'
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
              className="h-6 bg-[#17191E] border border-white/[0.08] rounded-[4px] font-mono text-[10px] text-[#7ADCE9] px-1.5 outline-none"
            >
              <option value="1/4">1/4 Sync</option>
              <option value="1/8">1/8 Sync</option>
              <option value="1/8D">1/8D Dotted</option>
              <option value="1/8T">1/8T Triplet</option>
              <option value="1/16">1/16 Sync</option>
            </select>
          </div>
          <div className="grid grid-cols-4 gap-3 bg-[#0F1014] border border-white/[0.07] rounded-[6px] p-3">
            <RotaryKnob label="Feedback" value={num('feedbackPct', 36)} min={0} max={92} defaultValue={36} step={1} displayValue={`${Math.round(num('feedbackPct', 36))}%`} onChange={(v) => setPluginParam(trackId, plugin.id, 'feedbackPct', v)} />
            <RotaryKnob label="Low Cut" accent="cyan" value={num('lowCutHz', 240)} min={20} max={1200} defaultValue={240} step={10} displayValue={`${Math.round(num('lowCutHz', 240))}Hz`} onChange={(v) => setPluginParam(trackId, plugin.id, 'lowCutHz', v)} />
            <RotaryKnob label="High Cut" accent="cyan" value={num('highCutHz', 4800)} min={1000} max={18000} defaultValue={4800} step={100} displayValue={`${(num('highCutHz', 4800) / 1000).toFixed(1)}k`} onChange={(v) => setPluginParam(trackId, plugin.id, 'highCutHz', v)} />
            <RotaryKnob label="Mix" value={num('mixPct', 32)} min={0} max={100} defaultValue={32} step={1} displayValue={`${Math.round(num('mixPct', 32))}%`} onChange={(v) => setPluginParam(trackId, plugin.id, 'mixPct', v)} />
          </div>
        </div>
      );
    }

    // 3rd-party VST3 / CLAP Native Bridge Window
    return <ExternalPluginPanel trackId={trackId} plugin={plugin} />;
  };

  return (
    <div
      role="dialog"
      aria-label={`${plugin.name} plugin editor`}
      style={{ right: 24 + offsetIndex * 28, top: 68 + offsetIndex * 24 }}
      className="fixed w-[554px] max-w-[94vw] bg-[#141519] border border-white/[0.11] rounded-[8px] shadow-[0_24px_64px_rgba(0,0,0,0.78)] z-40 overflow-hidden"
    >
      {/* Header Bar with Stereo / Dual-Mono / Mid-Side & Sidechain Key Input */}
      <div className="h-[40px] bg-[#191B20] border-b border-white/[0.07] px-3.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            aria-label={`Bypass ${plugin.name}`}
            aria-pressed={plugin.bypass}
            onClick={() => togglePluginBypass(trackId, plugin.id)}
            className={`w-6 h-6 flex items-center justify-center rounded-[4px] border transition-colors ${
              plugin.bypass
                ? 'bg-[#0F1014] border-white/[0.08] text-[#555A66]'
                : 'bg-[#38B2C4]/20 border-[#38B2C4]/50 text-[#7ADCE9]'
            }`}
          >
            <Power className="w-3 h-3" />
          </button>
          <span className="text-[12px] font-semibold text-[#F4F5F7] truncate tracking-[-0.01em]">
            {plugin.name}
          </span>
          <span className="text-[10.5px] text-[#7A808D] truncate">
            · {track?.name}
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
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
                    : 'text-[#7A808D] hover:text-[#EAECEF]'
                }`}
              >
                {lbl}
              </button>
            ))}
          </div>

          {/* External Sidechain Key Selector */}
          <select
            aria-label={`External sidechain key for ${plugin.name}`}
            value={plugin.sidechainSourceId ?? ''}
            onChange={(e) => setPluginSidechain(trackId, plugin.id, e.target.value || null)}
            title="External Sidechain Key Input"
            className="h-6 bg-[#0F1014] border border-white/[0.08] rounded-[4px] text-[9.5px] text-[#C8CDD6] px-1.5 max-w-[112px] outline-none"
          >
            <option value="">SC: Internal</option>
            {scSources.map((src) => (
              <option key={src.id} value={src.id}>
                SC: {src.name}
              </option>
            ))}
          </select>

          <button
            type="button"
            aria-label={`Close ${plugin.name}`}
            onClick={() => closePluginWindow(plugin.id)}
            className="w-6 h-6 flex items-center justify-center rounded-[4px] text-[#8E94A0] hover:bg-white/[0.07] hover:text-white transition-colors"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Plugin Body */}
      <div className="p-3.5 bg-[#141519]">{renderBody()}</div>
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
        if (!plugin) return null;
        return (
          <SinglePluginWindow
            key={plugin.id}
            trackId={win.trackId}
            plugin={plugin}
            offsetIndex={idx}
          />
        );
      })}
    </>
  );
};
