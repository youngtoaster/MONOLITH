import React, { useEffect, useRef } from 'react';
import { Power, SlidersHorizontal, Upload } from 'lucide-react';
import { engineBridge } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';
import { STREAMING_LUFS_PRESETS, clamp } from '../utils/dawMath';
import { LedMeterCanvas } from './HardwareControls';

const SAMPLE_REFERENCES = [
  { name: 'Commercial Ref — Nocturne Master (24b).wav', lufs: -9.2 },
  { name: 'Streaming Ref — Spotify Alt-HipHop.wav', lufs: -13.8 },
  { name: 'Vinyl Ref — Warm Analog Master.wav', lufs: -12.4 },
];

export const MasterRackView: React.FC = () => {
  const tracks = useDawStore((s) => s.tracks);
  const referenceTrack = useDawStore((s) => s.referenceTrack);
  const toggleReferenceAB = useDawStore((s) => s.toggleReferenceAB);
  const toggleReferenceAutoMatch = useDawStore((s) => s.toggleReferenceAutoMatch);
  const loadReferenceTrack = useDawStore((s) => s.loadReferenceTrack);
  const togglePluginBypass = useDawStore((s) => s.togglePluginBypass);
  const openPluginWindow = useDawStore((s) => s.openPluginWindow);
  const setPluginParam = useDawStore((s) => s.setPluginParam);
  const showToast = useDawStore((s) => s.showToast);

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

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const resize = () => {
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

    const unsub = engineBridge.subscribe((frame) => {
      if (mRef.current) mRef.current.textContent = frame.lufsMomentary <= -69 ? '-∞' : frame.lufsMomentary.toFixed(1);
      if (sRef.current) sRef.current.textContent = frame.lufsShortTerm <= -69 ? '-∞' : frame.lufsShortTerm.toFixed(1);
      if (iRef.current) iRef.current.textContent = frame.lufsIntegrated.toFixed(1);
      if (lraRef.current) lraRef.current.textContent = `${frame.lraLu.toFixed(1)} LU`;
      if (tpRef.current) tpRef.current.textContent = `${frame.truePeakDbtp.toFixed(1)}`;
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

    return unsub;
  }, []);

  const activePresetId = typeof limiter?.params.targetPreset === 'string' ? limiter.params.targetPreset : 'spotify';

  return (
    <div
      className="h-full bg-[#0C0C0E] p-2.5 grid grid-cols-12 gap-2.5 overflow-auto"
      data-testid="master-rack-view"
    >
      {/* Left 3 cols: Master Bus FX Chain + Reference Track A/B */}
      <div className="col-span-12 lg:col-span-3 flex flex-col gap-2 min-w-0">
        <div className="bg-[#131418] border border-white/[0.07] rounded-[6px] p-2.5 flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[10.5px] font-semibold text-[#F1F2F4]">Master Bus Chain</span>
            <span className="font-mono text-[9px] text-[#787D8A]">64-bit Float</span>
          </div>
          <div className="hw-well rounded-[4px] p-1 flex flex-col gap-1">
            {masterTrack.inserts.map((plg) => (
              <div
                key={plg.id}
                className={`flex items-center h-[23px] px-2 rounded-[3px] text-[10.5px] gap-1.5 transition-colors ${
                  plg.bypass
                    ? 'bg-[#101114] text-[#5C616E]'
                    : 'bg-[#1E2026] hover:bg-[#252830] text-[#ECEEF2] shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]'
                }`}
              >
                <button
                  type="button"
                  aria-label={`Bypass master ${plg.name}`}
                  aria-pressed={plg.bypass}
                  onClick={() => togglePluginBypass('master', plg.id)}
                  className={plg.bypass ? 'text-[#4B505C]' : 'text-[#E59A3C]'}
                >
                  <Power className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  onClick={() => openPluginWindow('master', plg.id)}
                  className="flex-1 text-left truncate hover:text-[#F2B15B] font-medium transition-colors"
                >
                  {plg.name}
                </button>
                <span className="font-mono text-[8.5px] text-[#5CC5D6] shrink-0">
                  {plg.mode === 'MidSide' ? 'M/S' : plg.mode === 'DualMono' ? 'D/M' : 'ST'}
                </span>
                <SlidersHorizontal className="w-2.5 h-2.5 text-[#696E7B] shrink-0" />
              </div>
            ))}
          </div>
        </div>

        {/* Reference Track A/B Comparator */}
        <div className="bg-[#131418] border border-white/[0.07] rounded-[6px] p-2.5 flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="text-[10.5px] font-semibold text-[#F1F2F4]">Reference A/B</span>
            <button
              type="button"
              aria-pressed={referenceTrack.autoLoudnessMatch}
              onClick={toggleReferenceAutoMatch}
              className={`px-2 py-0.5 text-[9px] font-mono rounded-[4px] transition-all ${
                referenceTrack.autoLoudnessMatch
                  ? 'bg-[#38B2C4]/18 text-[#69CDDC] shadow-[inset_0_0_0_1px_rgba(56,178,196,0.35)]'
                  : 'hw-well text-[#787D8A] hover:text-white'
              }`}
            >
              Auto LUFS {referenceTrack.autoLoudnessMatch ? `${referenceTrack.gainOffsetDb.toFixed(1)}dB` : 'Off'}
            </button>
          </div>
          <div className="hw-well grid grid-cols-2 p-[2px] gap-[2px] rounded-[5px]">
            <button
              type="button"
              aria-pressed={!referenceTrack.activeB}
              onClick={() => {
                if (referenceTrack.activeB) toggleReferenceAB();
              }}
              className={`h-7 text-[10.5px] font-semibold rounded-[3px] transition-all ${
                !referenceTrack.activeB
                  ? 'bg-[#38B2C4]/22 text-[#7ED9E8] shadow-[inset_0_0_0_1px_rgba(56,178,196,0.42)]'
                  : 'text-[#787D8A] hover:text-[#ECEEF2]'
              }`}
            >
              A · Active Mix
            </button>
            <button
              type="button"
              aria-pressed={referenceTrack.activeB}
              onClick={() => {
                if (!referenceTrack.activeB) toggleReferenceAB();
              }}
              className={`h-7 text-[10.5px] font-semibold rounded-[3px] transition-all ${
                referenceTrack.activeB
                  ? 'bg-[#E59A3C]/24 text-[#F5C075] shadow-[inset_0_0_0_1px_rgba(229,154,60,0.45)]'
                  : 'text-[#787D8A] hover:text-[#ECEEF2]'
              }`}
            >
              B · Reference
            </button>
          </div>
          <div className="flex items-center gap-1.5">
            <select
              aria-label="Select reference track"
              value={referenceTrack.name}
              onChange={(e) => {
                const match = SAMPLE_REFERENCES.find((r) => r.name === e.target.value);
                if (match) loadReferenceTrack(match.name, match.lufs);
              }}
              className="hw-well flex-1 min-w-0 h-6 border border-white/[0.07] rounded-[4px] text-[9.5px] text-[#C8CCD6] px-1.5"
            >
              {SAMPLE_REFERENCES.map((r) => (
                <option key={r.name} value={r.name}>
                  {r.name} ({r.lufs} LUFS)
                </option>
              ))}
            </select>
            <label
              title="Load local WAV/MP3 reference name"
              className="hw-keycap h-6 px-2 border border-white/[0.07] rounded-[4px] flex items-center cursor-pointer text-[#C8CCD6] hover:text-white transition-colors"
            >
              <Upload className="w-3 h-3" />
              <input
                type="file"
                accept=".wav,.mp3,.flac"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) loadReferenceTrack(f.name, -10.5);
                }}
              />
            </label>
          </div>
        </div>
      </div>

      {/* Center 4 cols: Real-Time FFT Spectrum Analyzer */}
      <div className="col-span-12 lg:col-span-4 bg-[#131418] border border-white/[0.07] rounded-[6px] p-2.5 flex flex-col min-w-0">
        <div className="flex items-center justify-between mb-1.5">
          <span className="text-[10.5px] font-semibold text-[#F1F2F4]">
            Spectrum Analyzer · 20Hz–20kHz
          </span>
          <span className="font-mono text-[9px] text-[#858A96]">
            {referenceTrack.activeB ? 'Ref B' : 'Master A'}
          </span>
        </div>
        <div className="flex-1 min-h-[155px] border border-white/[0.07] rounded-[4px] overflow-hidden">
          <canvas ref={specCanvasRef} className="w-full h-full block" />
        </div>
        {/* Quick Streaming Target Presets */}
        <div className="mt-2 flex items-center justify-between gap-1.5 flex-wrap">
          <span className="text-[9.5px] text-[#7A7F8C]">Target</span>
          <div className="hw-well flex items-center p-[2px] gap-[2px] rounded-[4px]">
            {STREAMING_LUFS_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                onClick={() => {
                  if (!limiter) return;
                  setPluginParam('master', limiter.id, 'targetPreset', preset.id);
                  setPluginParam('master', limiter.id, 'ceilingDbtp', preset.ceilingDbtp);
                  const drive = preset.id === 'club' ? 8.2 : preset.id === 'apple' ? 2.4 : 4.2;
                  setPluginParam('master', limiter.id, 'driveDb', drive);
                  showToast(`Applied ${preset.label} mastering target (${preset.targetLufs} LUFS / ${preset.ceilingDbtp} dBTP)`);
                }}
                className={`px-2 py-0.5 text-[9px] font-mono rounded-[2.5px] transition-all whitespace-nowrap ${
                  activePresetId === preset.id
                    ? 'bg-[#E59A3C]/22 text-[#F2B15B]'
                    : 'text-[#858A96] hover:text-white'
                }`}
              >
                {preset.label} {preset.targetLufs}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Mid-Right 2 cols: Goniometer / Vectorscope & Phase Correlation */}
      <div className="col-span-12 lg:col-span-2 bg-[#131418] border border-white/[0.07] rounded-[6px] p-2.5 flex flex-col min-w-0">
        <div className="flex items-center justify-between mb-1.5">
          <span className="text-[10.5px] font-semibold text-[#F1F2F4]">Goniometer</span>
          <span ref={corrRef} className="font-mono tabular-nums text-[9.5px] text-[#66CCDC]">
            +0.86
          </span>
        </div>
        <div className="flex-1 min-h-[135px] border border-white/[0.07] rounded-[4px] overflow-hidden">
          <canvas ref={gonioCanvasRef} className="w-full h-full block" />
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
      <div className="col-span-12 lg:col-span-3 bg-[#131418] border border-white/[0.07] rounded-[6px] p-2.5 flex flex-col justify-between min-w-0">
        <div className="flex items-center justify-between mb-1.5">
          <span className="text-[10.5px] font-semibold text-[#F1F2F4]">EBU R128 Loudness</span>
          <span className="font-mono text-[8.5px] text-[#787D8A]">BS.1770-4</span>
        </div>

        <div className="flex gap-2.5 flex-1 min-h-0">
          <div className="flex-1 grid grid-cols-2 gap-1.5">
            <div className="hardware-lcd border border-white/[0.07] rounded-[4px] p-2 flex flex-col justify-between">
              <span className="text-[8.5px] text-[#7A7F8C]">Integrated (I)</span>
              <div>
                <span ref={iRef} className="font-mono tabular-nums text-[19px] font-semibold text-[#F0AD54] leading-none">
                  -13.6
                </span>
                <span className="font-mono text-[8px] text-[#6A6F7C] ml-1">LUFS</span>
              </div>
            </div>
            <div className="hardware-lcd border border-white/[0.07] rounded-[4px] p-2 flex flex-col justify-between">
              <span className="text-[8.5px] text-[#7A7F8C]">True Peak</span>
              <div>
                <span ref={tpRef} className="font-mono tabular-nums text-[19px] font-semibold text-[#66CCDC] leading-none">
                  -1.0
                </span>
                <span className="font-mono text-[8px] text-[#6A6F7C] ml-1">dBTP</span>
              </div>
            </div>
            <div className="hardware-lcd border border-white/[0.07] rounded-[4px] p-2 flex flex-col justify-between">
              <span className="text-[8.5px] text-[#7A7F8C]">Short-Term (S)</span>
              <span ref={sRef} className="font-mono tabular-nums text-[14px] font-medium text-[#ECEEF2]">
                -∞
              </span>
            </div>
            <div className="hardware-lcd border border-white/[0.07] rounded-[4px] p-2 flex flex-col justify-between">
              <span className="text-[8.5px] text-[#7A7F8C]">Momentary (M)</span>
              <span ref={mRef} className="font-mono tabular-nums text-[14px] font-medium text-[#ECEEF2]">
                -∞
              </span>
            </div>
            <div className="hw-well rounded-[4px] px-2 py-1 flex items-center justify-between text-[9.5px]">
              <span className="text-[#7A7F8C]">LRA</span>
              <span ref={lraRef} className="font-mono tabular-nums text-[#C8CCD6]">5.4 LU</span>
            </div>
            <div className="hw-well rounded-[4px] px-2 py-1 flex items-center justify-between text-[9.5px]">
              <span className="text-[#7A7F8C]">Lim GR</span>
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
