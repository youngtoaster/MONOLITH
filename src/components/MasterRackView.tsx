import React, { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ClipboardPaste, Copy, CopyPlus, FolderOpen, Plus, Power, Save, Trash2, X } from 'lucide-react';
import { engineBridge } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';
import { STREAMING_LUFS_PRESETS, clamp, formatDb } from '../utils/dawMath';
import { pluginAccentColor } from '../utils/pluginMetadata';
import { getActivePluginDrag, PLUGIN_DRAG_MIME, setActivePluginDrag } from '../utils/dragTransfer';
import { LedMeterCanvas } from './HardwareControls';
import { PluginPickerMenu } from './PluginPickerMenu';

function meterLevel(value: number, floor = -70) {
  if (value <= floor) return '-∞';
  if (!Number.isFinite(value)) return '—';
  return (Math.abs(value) < 0.05 ? 0 : value).toFixed(1);
}

export const MasterRackView: React.FC = () => {
  const tracks = useDawStore((s) => s.tracks);
  const live = useDawStore(s => s.cleanLogicPlayback ? s.monitoredInserts : null);
  const referenceError = useDawStore(s => s.referenceImportError);
  const dismissReferenceError = useDawStore(s => s.dismissReferenceError);
  const loadingReference = useDawStore(s => s.stemImports.some(job => job.reference));
  const referenceTrack = useDawStore((s) => s.referenceTrack);
  const toggleReferenceAB = useDawStore((s) => s.toggleReferenceAB);
  const toggleReferenceAutoMatch = useDawStore((s) => s.toggleReferenceAutoMatch);
  const pickAndLoadReferenceTrack = useDawStore((s) => s.pickAndLoadReferenceTrack);
  const togglePluginBypass = useDawStore((s) => s.togglePluginBypass);
  const openPluginWindow = useDawStore((s) => s.openPluginWindow);
  const duplicatePlugin = useDawStore((s) => s.duplicatePlugin);
  const movePluginStep = useDawStore((s) => s.movePluginStep);
  const removePlugin = useDawStore((s) => s.removePlugin);
  const copyFxChain = useDawStore((s) => s.copyFxChain);
  const pasteFxChain = useDawStore((s) => s.pasteFxChain);
  const copiedFxChain = useDawStore((s) => s.copiedFxChain);
  const transferPlugin = useDawStore((s) => s.transferPlugin);
  const captureExternalPluginState = useDawStore((s) => s.captureExternalPluginState);
  const setPluginParam = useDawStore((s) => s.setPluginParam);
  const showToast = useDawStore((s) => s.showToast);
  const [masterPickerAnchor, setMasterPickerAnchor] = useState<{ left: number; top: number; bottom: number } | null>(null);
  const [masterDropIdx, setMasterDropIdx] = useState<number | 'append' | null>(null);

  const masterTrack = tracks.find((t) => t.kind === 'master')!;
  const limiter = masterTrack.inserts.find((p) => p.kind === 'clamp-limiter');

  const specCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const gonioCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const peakHoldFftRef = useRef<Float32Array>(new Float32Array(64).fill(-92));

  // Direct DOM refs for 60Hz EBU R128 broadcast loudness readouts
  const mRef = useRef<HTMLSpanElement | null>(null);
  const sRef = useRef<HTMLSpanElement | null>(null);
  const iRef = useRef<HTMLSpanElement | null>(null);
  const lraRef = useRef<HTMLSpanElement | null>(null);
  const highestPeak = useRef(-Infinity);
  const peakDisplay = useRef<HTMLSpanElement>(null);
  const tpRef = useRef<HTMLSpanElement | null>(null);
  const grRef = useRef<HTMLSpanElement | null>(null);
  const corrRef = useRef<HTMLSpanElement | null>(null);
  const corrPinRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const specCanvas = specCanvasRef.current;
    const gonioCanvas = gonioCanvasRef.current;
    if (!specCanvas || !gonioCanvas) return;
    const sCtx = specCanvas.getContext('2d');
    const gCtx = gonioCanvas.getContext('2d');
    if (!sCtx || !gCtx) return;

    const resize = () => {
      const dpr = Math.min(specCanvas.ownerDocument.defaultView?.devicePixelRatio || 1, 2);
      const sw = specCanvas.clientWidth || 380;
      const sh = specCanvas.clientHeight || 168;
      specCanvas.width = Math.round(sw * dpr);
      specCanvas.height = Math.round(sh * dpr);
      sCtx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const gw = gonioCanvas.clientWidth || 160;
      const gh = gonioCanvas.clientHeight || 140;
      gonioCanvas.width = Math.round(gw * dpr);
      gonioCanvas.height = Math.round(gh * dpr);
      gCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(specCanvas);
    observer.observe(gonioCanvas);

    const unsub = engineBridge.subscribe((frame) => {
      if (mRef.current) mRef.current.textContent = meterLevel(frame.lufsMomentary);
      if (sRef.current) sRef.current.textContent = meterLevel(frame.lufsShortTerm);
      if (iRef.current) iRef.current.textContent = meterLevel(frame.lufsIntegrated);
      if (lraRef.current) lraRef.current.textContent = Number.isFinite(frame.lraLu) ? frame.lraLu.toFixed(1) + ' LU' : '—';
      const peak = frame.truePeakDbtp;
      if (frame.isPlaying && Number.isFinite(peak) && peak > -96 && peak > highestPeak.current) {
        highestPeak.current = peak;
        if (peakDisplay.current) {
          peakDisplay.current.textContent = meterLevel(peak, -96) + ' dBTP';
          peakDisplay.current.style.color = peak > 0 ? '#ff8f88' : '';
        }
      }
      if (tpRef.current) {
        tpRef.current.textContent = meterLevel(peak, -96);
        tpRef.current.style.color = Number.isFinite(peak) && peak > 0 ? '#ff8f88' : '';
      }
      if (grRef.current) grRef.current.textContent = `${frame.masterGrDb.toFixed(1)} dB`;
      if (corrRef.current) corrRef.current.textContent = `${frame.phaseCorrelation >= 0 ? '+' : ''}${frame.phaseCorrelation.toFixed(2)}`;
      if (corrPinRef.current) {
        const pct = ((frame.phaseCorrelation + 1) / 2) * 100;
        corrPinRef.current.style.left = `${clamp(pct, 2, 98)}%`;
      }

      // 1. FFT Spectrum Analyzer
      const sw = specCanvas.clientWidth || 380;
      const sh = specCanvas.clientHeight || 168;
      sCtx.fillStyle = '#07080A';
      sCtx.fillRect(0, 0, sw, sh);

      sCtx.strokeStyle = 'rgba(255,255,255,0.05)';
      sCtx.lineWidth = 1;
      for (let g = 1; g <= 4; g++) {
        const y = (g / 5) * sh;
        sCtx.beginPath();
        sCtx.moveTo(0, y);
        sCtx.lineTo(sw, y);
        sCtx.stroke();
      }
      const freqs = ['50', '100', '250', '500', '1k', '2.5k', '5k', '10k', '16k'];
      sCtx.fillStyle = '#606572';
      sCtx.font = '9px "JetBrains Mono", monospace';
      freqs.forEach((label, idx) => {
        const x = ((idx + 0.6) / freqs.length) * sw;
        sCtx.beginPath();
        sCtx.moveTo(x, 0);
        sCtx.lineTo(x, sh - 12);
        sCtx.stroke();
        sCtx.fillText(label, x - 8, sh - 3);
      });

      const bins = frame.fftBins;
      const plotH = sh - 15;
      const hold = peakHoldFftRef.current;

      sCtx.beginPath();
      sCtx.moveTo(0, plotH);
      for (let i = 0; i < bins.length; i++) {
        const db = bins[i];
        hold[i] = db > hold[i] ? db : Math.max(-92, hold[i] - 0.18);
        const x = (i / (bins.length - 1)) * sw;
        const y = plotH - clamp((db + 90) / 90, 0, 1) * (plotH - 6);
        sCtx.lineTo(x, y);
      }
      sCtx.lineTo(sw, plotH);
      sCtx.closePath();
      sCtx.fillStyle = frame.refActiveB ? 'rgba(229, 154, 60, 0.16)' : 'rgba(56, 178, 196, 0.16)';
      sCtx.fill();

      sCtx.beginPath();
      for (let i = 0; i < bins.length; i++) {
        const x = (i / (bins.length - 1)) * sw;
        const y = plotH - clamp((bins[i] + 90) / 90, 0, 1) * (plotH - 6);
        if (i === 0) sCtx.moveTo(x, y);
        else sCtx.lineTo(x, y);
      }
      sCtx.strokeStyle = frame.refActiveB ? '#E59A3C' : '#38B2C4';
      sCtx.lineWidth = 1.5;
      sCtx.stroke();

      sCtx.beginPath();
      for (let i = 0; i < hold.length; i++) {
        const x = (i / (hold.length - 1)) * sw;
        const y = plotH - clamp((hold[i] + 90) / 90, 0, 1) * (plotH - 6);
        if (i === 0) sCtx.moveTo(x, y);
        else sCtx.lineTo(x, y);
      }
      sCtx.strokeStyle = 'rgba(229, 154, 60, 0.42)';
      sCtx.lineWidth = 1;
      sCtx.stroke();

      // 2. Goniometer / Vectorscope
      const gw = gonioCanvas.clientWidth || 160;
      const gh = gonioCanvas.clientHeight || 140;
      gCtx.fillStyle = '#07080A';
      gCtx.fillRect(0, 0, gw, gh);

      const cx = gw / 2;
      const cy = gh / 2;
      const radius = Math.min(cx, cy) - 10;

      gCtx.strokeStyle = 'rgba(255,255,255,0.08)';
      gCtx.lineWidth = 1;
      gCtx.beginPath();
      gCtx.arc(cx, cy, radius, 0, Math.PI * 2);
      gCtx.moveTo(cx, cy - radius);
      gCtx.lineTo(cx, cy + radius);
      gCtx.moveTo(cx - radius, cy);
      gCtx.lineTo(cx + radius, cy);
      const d = radius * 0.707;
      gCtx.moveTo(cx - d, cy - d);
      gCtx.lineTo(cx + d, cy + d);
      gCtx.moveTo(cx + d, cy - d);
      gCtx.lineTo(cx - d, cy + d);
      gCtx.stroke();

      gCtx.fillStyle = '#6A6F7C';
      gCtx.font = '8.5px "JetBrains Mono", monospace';
      gCtx.fillText('M', cx - 3, cy - radius - 2);
      gCtx.fillText('L', cx - d - 8, cy - d + 2);
      gCtx.fillText('R', cx + d + 2, cy - d + 2);

      const pts = frame.goniometer;
      gCtx.beginPath();
      for (let i = 0; i < pts.length; i += 2) {
        const l = pts[i];
        const r = pts[i + 1];
        const mid = (l + r) * 0.707;
        const side = (l - r) * 0.707;
        const px = cx - side * radius * 0.88;
        const py = cy - mid * radius * 0.88;
        if (i === 0) gCtx.moveTo(px, py);
        else gCtx.lineTo(px, py);
      }
      gCtx.strokeStyle = frame.monoCheck ? '#E59A3C' : '#38B2C4';
      gCtx.lineWidth = 1.5;
      gCtx.stroke();
    });

    return () => { observer.disconnect(); unsub(); };
  }, []);

  const activePresetId = typeof limiter?.params.targetPreset === 'string' ? limiter.params.targetPreset : 'spotify';

  return (
    <div
      className="h-full bg-studio-base p-2.5 grid grid-cols-12 gap-2.5 overflow-auto"
      data-testid="master-rack-view"
    >
      {/* Left 3 cols: Master Bus FX Chain + Reference Track A/B */}
      <div className="col-span-12 @min-[960px]/drawer:col-span-3 flex flex-col gap-2 min-w-0">
        <div className="bg-studio-surface border border-white/[0.07] rounded-[6px] p-2.5 flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[10.5px] font-semibold text-studio-ink">Master Bus Chain</span>
            <span className="font-mono text-[9px] text-studio-muted">32-bit Float Rust</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              aria-label="Add plug-in to Master Bus"
              onClick={(e) => {
                if (masterPickerAnchor) {
                  setMasterPickerAnchor(null);
                  return;
                }
                const rect = e.currentTarget.getBoundingClientRect();
                setMasterPickerAnchor({ left: rect.left, top: rect.top, bottom: rect.bottom });
              }}
              className="hw-keycap inline-flex items-center gap-1 rounded px-2 h-6 text-[10px] text-[#7ADCE9]"
            >
              <Plus className="w-3 h-3" />
              <span>Add FX…</span>
            </button>
            <PluginPickerMenu
              trackId={masterTrack.id}
              anchorRect={masterPickerAnchor}
              onClose={() => setMasterPickerAnchor(null)}
            />
            <button
              type="button"
              title="Copy Master Bus FX chain"
              onClick={() => copyFxChain(masterTrack.id)}
              className="hw-keycap inline-flex items-center gap-1 rounded px-2 h-6 text-[10px]"
            >
              <Copy className="w-3 h-3" />
              <span>Copy</span>
            </button>
            {copiedFxChain && copiedFxChain.length > 0 && (
              <button
                type="button"
                title={`Paste ${copiedFxChain.length} copied insert(s) onto Master Bus`}
                onClick={() => pasteFxChain(masterTrack.id)}
                className="hw-keycap inline-flex items-center gap-1 rounded px-2 h-6 text-[10px] text-[#7ADCE9]"
              >
                <ClipboardPaste className="w-3 h-3" />
                <span>Paste</span>
              </button>
            )}
            <button className="hw-keycap rounded px-2 h-6 text-[10px]" onClick={() => useDawStore.getState().setExportModalOpen(true)}>Export mix…</button>
          </div>
          <div
            onDragOver={(e) => {
              const drag = getActivePluginDrag();
              if (!drag) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = drag.shiftOrigin || e.shiftKey ? 'copy' : 'move';
              setMasterDropIdx('append');
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setMasterDropIdx(null);
            }}
            onDrop={(e) => {
              const drag = getActivePluginDrag();
              if (!drag) return;
              e.preventDefault();
              transferPlugin(drag.sourceTrackId, drag.pluginId, masterTrack.id, undefined, drag.shiftOrigin || e.shiftKey);
              setActivePluginDrag(null);
              setMasterDropIdx(null);
            }}
            className={`hw-well rounded-[4px] p-1 flex flex-col gap-1 transition-colors ${
              masterDropIdx !== null ? 'ring-1 ring-[#38B2C4]' : ''
            }`}
          >
            {masterTrack.inserts.map((plg, idx) => {
              const isBypassed = plg.bypass || (live !== null && !live.has(plg.id));
              const accent = pluginAccentColor(plg);
              return (
              <div
                key={plg.id}
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = 'copyMove';
                  e.dataTransfer.setData(
                    PLUGIN_DRAG_MIME,
                    JSON.stringify({ sourceTrackId: masterTrack.id, pluginId: plg.id, sourceIndex: idx }),
                  );
                  setActivePluginDrag({
                    sourceTrackId: masterTrack.id,
                    pluginId: plg.id,
                    pluginName: plg.name,
                    sourceIndex: idx,
                    shiftOrigin: e.shiftKey,
                  });
                }}
                onDragEnd={() => {
                  setActivePluginDrag(null);
                  setMasterDropIdx(null);
                }}
                onDragOver={(e) => {
                  const drag = getActivePluginDrag();
                  if (!drag) return;
                  e.preventDefault();
                  e.stopPropagation();
                  e.dataTransfer.dropEffect = drag.shiftOrigin || e.shiftKey ? 'copy' : 'move';
                  setMasterDropIdx(idx);
                }}
                onDrop={(e) => {
                  const drag = getActivePluginDrag();
                  if (!drag) return;
                  e.preventDefault();
                  e.stopPropagation();
                  transferPlugin(drag.sourceTrackId, drag.pluginId, masterTrack.id, idx, drag.shiftOrigin || e.shiftKey);
                  setActivePluginDrag(null);
                  setMasterDropIdx(null);
                }}
                className={`group flex items-center h-[24px] pr-1.5 rounded-[3px] text-[10.5px] gap-1.5 overflow-hidden border transition-colors ${
                  masterDropIdx === idx ? 'ring-1 ring-[#F2B15B]' : ''
                } ${
                  isBypassed
                    ? 'bg-studio-base border-white/[0.04] text-[#5C616E]'
                    : 'bg-studio-raised border-white/[0.06] text-studio-ink shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]'
                }`}
              >
                <span className="w-1 h-full shrink-0" style={{ backgroundColor: isBypassed ? '#3D424D' : accent }} />
                <button
                  type="button"
                  aria-label={`Bypass master ${plg.name}`}
                  aria-pressed={isBypassed}
                  onClick={() => togglePluginBypass(masterTrack.id, plg.id)}
                  className={isBypassed ? 'text-[#4B505C]' : 'text-[#E59A3C]'}
                >
                  <Power className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  onClick={() => openPluginWindow(masterTrack.id, plg.id)}
                  className="flex-1 text-left truncate hover:text-[#F2B15B] font-medium transition-colors"
                >
                  {plg.name}
                </button>
                <span className="font-mono text-[8.5px] text-[#5CC5D6] shrink-0">
                  {plg.kind === 'external'
                    ? plg.externalFormat ?? 'VST3'
                    : plg.mode === 'MidSide'
                      ? 'M/S'
                      : plg.mode === 'DualMono'
                        ? 'D/M'
                        : 'ST'}
                </span>
                <div className="hidden group-hover:flex items-center gap-0.5 shrink-0">
                  <button
                    type="button"
                    aria-label={`Move master ${plg.name} up`}
                    disabled={idx === 0}
                    onClick={() => movePluginStep(masterTrack.id, plg.id, -1)}
                    className="text-[#696E7B] hover:text-white disabled:opacity-25 transition-colors"
                  >
                    <ArrowUp className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    aria-label={`Move master ${plg.name} down`}
                    disabled={idx === masterTrack.inserts.length - 1}
                    onClick={() => movePluginStep(masterTrack.id, plg.id, 1)}
                    className="text-[#696E7B] hover:text-white disabled:opacity-25 transition-colors"
                  >
                    <ArrowDown className="w-3 h-3" />
                  </button>
                  {plg.kind === 'external' ? (
                    <button
                      type="button"
                      aria-label={`Snapshot master ${plg.name}`}
                      onClick={() => void captureExternalPluginState(masterTrack.id, plg.id)}
                      className="text-[#696E7B] hover:text-[#7ADCE9] transition-colors"
                    >
                      <Save className="w-3 h-3" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      aria-label={`Duplicate master ${plg.name}`}
                      onClick={() => duplicatePlugin(masterTrack.id, plg.id)}
                      className="text-[#696E7B] hover:text-[#7ADCE9] transition-colors"
                    >
                      <CopyPlus className="w-3 h-3" />
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  aria-label={`Remove master ${plg.name}`}
                  title={`Remove ${plg.name}`}
                  onClick={() => removePlugin(masterTrack.id, plg.id)}
                  className="text-[#696E7B] hover:text-[#F06C76] transition-colors shrink-0"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </div>
              );
            })}
          </div>
        </div>

        {/* Reference Track A/B Comparator */}
        <div className="bg-studio-surface border border-white/[0.07] rounded-[6px] p-2.5 flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            {referenceError ? <div role="alert" className="flex flex-1 min-w-0 items-center gap-1 text-[10.5px] text-[#f2b873]">
              <span className="[overflow-wrap:anywhere]">{referenceError}</span>
              <button type="button" className="shrink-0 p-1" onClick={dismissReferenceError} aria-label="Dismiss reference error">
                <X size={13}/>
              </button>
            </div> : <span className="text-[10.5px] font-semibold text-studio-ink">Reference A/B</span>}
            <button
              type="button"
              aria-pressed={referenceTrack.autoLoudnessMatch}
              title={'Match to ' + (Number.isFinite(referenceTrack.mixIntegratedLufs) ? referenceTrack.mixIntegratedLufs : -14) +
                ' LUFS. Boost up to 6 dB with 1 dB of true peak headroom. Older references without a peak reading can only be turned down.'}
              onClick={toggleReferenceAutoMatch}
              className={`shrink-0 px-2 py-0.5 text-[9px] font-mono rounded-[4px] transition-colors ${
                referenceTrack.autoLoudnessMatch
                  ? 'bg-[#38B2C4]/18 text-[#69CDDC] shadow-[inset_0_0_0_1px_rgba(56,178,196,0.35)]'
                  : 'hw-well text-studio-muted hover:text-white'
              }`}
            >
              Auto LUFS {!referenceTrack.autoLoudnessMatch ? 'Off' : !referenceTrack.loaded ? 'On'
                : formatDb(referenceTrack.gainOffsetDb) + ' dB'}
            </button>
          </div>
          <div className="hw-well grid grid-cols-2 p-[2px] gap-[2px] rounded-[5px]">
            <button
              type="button"
              aria-pressed={!referenceTrack.activeB}
              onClick={() => {
                if (referenceTrack.activeB) toggleReferenceAB();
              }}
              className={`h-7 text-[10.5px] font-semibold rounded-[3px] transition-colors ${
                !referenceTrack.activeB
                  ? 'bg-[#38B2C4]/22 text-[#7ED9E8] shadow-[inset_0_0_0_1px_rgba(56,178,196,0.42)]'
                  : 'text-studio-muted hover:text-studio-ink'
              }`}
            >
              A · Active Mix
            </button>
            <button
              type="button"
              disabled={!referenceTrack.loaded}
              title={referenceTrack.loaded ? 'Listen to ' + referenceTrack.name : 'Load a reference mix first'}
              aria-pressed={referenceTrack.activeB}
              onClick={() => {
                if (!referenceTrack.activeB) toggleReferenceAB();
              }}
              className={`h-7 text-[10.5px] font-semibold rounded-[3px] transition-colors ${
                referenceTrack.activeB
                  ? 'bg-[#E59A3C]/24 text-[#F5C075] shadow-[inset_0_0_0_1px_rgba(229,154,60,0.45)]'
                  : 'text-studio-muted hover:text-studio-ink'
              }`}
            >
              B · Reference
            </button>
          </div>
          <div className="flex items-center gap-1.5">
            <div className="hw-well flex-1 min-w-0 h-6 border border-white/[0.07] rounded-[4px] px-2 flex items-center justify-between text-[9.5px] text-[#C8CCD6]">
              <span className="truncate">
                {referenceTrack.loaded ? referenceTrack.name : 'No reference mix loaded'}
              </span>
              {referenceTrack.loaded && (
                <span className="font-mono text-[9px] text-[#E59A3C] ml-1.5 shrink-0">
                  {meterLevel(referenceTrack.integratedLufs)} LUFS
                </span>
              )}
            </div>
            <button
              type="button"
              disabled={loadingReference}
              aria-busy={loadingReference}
              onClick={() => void pickAndLoadReferenceTrack()}
              title="Load Local WAV/MP3/FLAC Reference Mix (EBU R128 Measured)"
              className="hw-keycap h-6 px-2 border border-white/[0.07] rounded-[4px] flex items-center gap-1 text-[9.5px] text-[#C8CCD6] hover:text-white transition-colors shrink-0"
            >
              <FolderOpen className="w-3 h-3 text-[#E59A3C]" />
              <span>{loadingReference ? 'Analyzing…' : referenceError ? 'Try again' : 'Load Ref...'}</span>
            </button>
          </div>
        </div>
      </div>

      {/* Center 4 cols: Real-Time FFT Spectrum Analyzer */}
      <div className="col-span-12 @min-[960px]/drawer:col-span-4 bg-studio-surface border border-white/[0.07] rounded-[6px] p-2.5 flex flex-col min-w-0">
        <div className="flex items-center justify-between mb-1.5">
          <span className="text-[10.5px] font-semibold text-studio-ink">
            Spectrum Analyzer · 20Hz–20kHz
          </span>
          <span className="font-mono text-[9px] text-studio-muted">
            {referenceTrack.activeB ? 'Ref B' : 'Master A'}
          </span>
        </div>
        <div className="relative flex-1 min-h-[155px] border border-white/[0.07] rounded-[4px] overflow-hidden">
          <canvas ref={specCanvasRef} className="absolute inset-0 w-full h-full block" />
        </div>
        {/* Quick Streaming Target Presets */}
        <div className="mt-2 flex items-center justify-between gap-1.5 flex-wrap">
          <span className="text-[9.5px] text-studio-muted">Target</span>
          <div className="hw-well flex items-center p-[2px] gap-[2px] rounded-[4px]">
            {STREAMING_LUFS_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                onClick={() => {
                  let slot = limiter;
                  if (!slot) {
                    useDawStore.getState().addStockPlugin(masterTrack.id, 'clamp-limiter');
                    slot = useDawStore.getState().tracks.find(t => t.id === masterTrack.id)?.inserts.find(p => p.kind === 'clamp-limiter');
                  }
                  if (!slot) return;
                  if (slot.bypass) togglePluginBypass(masterTrack.id, slot.id);
                  setPluginParam(masterTrack.id, slot.id, 'targetPreset', preset.id);
                  setPluginParam(masterTrack.id, slot.id, 'ceilingDbtp', preset.ceilingDbtp);
                  const drive = preset.id === 'club' ? 8.2 : preset.id === 'apple' ? 2.4 : 4.2;
                  setPluginParam(masterTrack.id, slot.id, 'driveDb', drive);
                  showToast(`Applied ${preset.label} mastering target (${preset.targetLufs} LUFS / ${preset.ceilingDbtp} dBTP)`);
                }}
                className={`px-2 py-0.5 text-[9px] font-mono rounded-[2.5px] transition-colors whitespace-nowrap ${
                  activePresetId === preset.id
                    ? 'bg-[#E59A3C]/22 text-[#F2B15B]'
                    : 'text-studio-muted hover:text-white'
                }`}
              >
                {preset.label} {preset.targetLufs}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Mid-Right 2 cols: Goniometer / Vectorscope & Phase Correlation */}
      <div className="col-span-12 @min-[960px]/drawer:col-span-2 bg-studio-surface border border-white/[0.07] rounded-[6px] p-2.5 flex flex-col min-w-0">
        <div className="flex items-center justify-between mb-1.5">
          <span className="text-[10.5px] font-semibold text-studio-ink">Goniometer</span>
          <span ref={corrRef} className="font-mono tabular-nums text-[9.5px] text-[#66CCDC]">
            +0.86
          </span>
        </div>
        <div className="relative flex-1 min-h-[135px] border border-white/[0.07] rounded-[4px] overflow-hidden">
          <canvas ref={gonioCanvasRef} className="absolute inset-0 w-full h-full block" />
        </div>
        <div className="mt-2">
          <div className="relative h-2.5 bg-[#07080A] border border-white/[0.07] rounded-[3px] overflow-hidden">
            <div className="absolute left-1/2 top-0 bottom-0 w-px bg-white/[0.15]" />
            <div className="absolute left-1/2 right-0 top-0 bottom-0 bg-[#38B2C4]/14" />
            <div className="absolute left-0 right-1/2 top-0 bottom-0 bg-[#D64550]/12" />
            <div
              ref={corrPinRef}
              className="absolute top-0 bottom-0 w-1 -ml-0.5 bg-[#E59A3C] rounded-[1px]"
              style={{ left: '92%' }}
            />
          </div>
          <div className="flex justify-between font-mono text-[8px] text-[#6A6F7C] mt-0.5">
            <span>-1</span>
            <span>0</span>
            <span>+1</span>
          </div>
        </div>
      </div>

      {/* Right 3 cols: ITU-R BS.1770 / EBU R128 LUFS Loudness Meter */}
      <div className="col-span-12 @min-[960px]/drawer:col-span-3 bg-studio-surface border border-white/[0.07] rounded-[6px] p-2.5 flex flex-col justify-between min-w-0">
        <div className="flex items-center justify-between mb-1.5">
          <span className="text-[10.5px] font-semibold text-studio-ink">EBU R128 Loudness</span>
          <button className="hw-keycap px-1 text-[9px]" title="Reset highest playback true peak" onClick={()=>{
            highestPeak.current = -Infinity;
            if (peakDisplay.current) {
              peakDisplay.current.textContent = '—';
              peakDisplay.current.style.color = '';
            }
          }}>Peak hold <span ref={peakDisplay}>—</span></button>
        </div>

        <div className="flex gap-2.5 flex-1 min-h-0">
          <div className="flex-1 grid grid-cols-2 gap-1.5">
            <div className="hardware-lcd border border-white/[0.07] rounded-[4px] p-2 flex flex-col justify-between">
              <span className="text-[8.5px] text-studio-muted">Integrated (I)</span>
              <div>
                <span ref={iRef} aria-label="Integrated loudness (LUFS)" className="font-mono tabular-nums text-[19px] font-semibold text-[#F0AD54] leading-none">
                  -∞
                </span>
                <span className="font-mono text-[8px] text-[#6A6F7C] ml-1">LUFS</span>
              </div>
            </div>
            <div className="hardware-lcd border border-white/[0.07] rounded-[4px] p-2 flex flex-col justify-between">
              <span className="text-[8.5px] text-studio-muted">True Peak</span>
              <div>
                <span ref={tpRef} aria-label="Current true peak (dBTP)" className="font-mono tabular-nums text-[19px] font-semibold text-[#66CCDC] leading-none">
                  -∞
                </span>
                <span className="font-mono text-[8px] text-[#6A6F7C] ml-1">dBTP</span>
              </div>
            </div>
            <div className="hardware-lcd border border-white/[0.07] rounded-[4px] p-2 flex flex-col justify-between">
              <span className="text-[8.5px] text-studio-muted">Short-Term (S)</span>
              <span ref={sRef} className="font-mono tabular-nums text-[14px] font-medium text-studio-ink">
                -∞
              </span>
            </div>
            <div className="hardware-lcd border border-white/[0.07] rounded-[4px] p-2 flex flex-col justify-between">
              <span className="text-[8.5px] text-studio-muted">Momentary (M)</span>
              <span ref={mRef} className="font-mono tabular-nums text-[14px] font-medium text-studio-ink">
                -∞
              </span>
            </div>
            <div className="hw-well rounded-[4px] px-2 py-1 flex items-center justify-between text-[9.5px]">
              <span className="text-studio-muted">LRA</span>
              <span ref={lraRef} className="font-mono tabular-nums text-[#C8CCD6]">0.0 LU</span>
            </div>
            <div className="hw-well rounded-[4px] px-2 py-1 flex items-center justify-between text-[9.5px]">
              <span className="text-studio-muted">Lim GR</span>
              <span ref={grRef} className="font-mono tabular-nums text-[#F2B15B]">0.0 dB</span>
            </div>
          </div>

          <div className="flex flex-col items-center justify-center shrink-0">
            <LedMeterCanvas width={22} height={175} showGainReduction />
            <span className="font-mono text-[7.5px] text-[#6A6F7C] mt-1">L R GR</span>
          </div>
        </div>
      </div>
    </div>
  );
};
