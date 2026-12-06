import React, { useState } from 'react';
import {
  CheckCircle2,
  Download,
  FolderArchive,
  Plug,
  RefreshCw,
  Settings,
  Shield,
  Upload,
  X,
} from 'lucide-react';
import { engineBridge } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';
import type { DitherMode, ExportFormat, ExportScope } from '../types/daw';
import { computeLatencyMs } from '../utils/dawMath';

export const ExportBounceModal: React.FC = () => {
  const open = useDawStore((s) => s.exportModalOpen);
  const setOpen = useDawStore((s) => s.setExportModalOpen);
  const projectTitle = useDawStore((s) => s.projectTitle);
  const sampleRate = useDawStore((s) => s.audioSettings.sampleRate);
  const tracks = useDawStore((s) => s.tracks);
  const showToast = useDawStore((s) => s.showToast);

  const [scope, setScope] = useState<ExportScope>('master');
  const [format, setFormat] = useState<ExportFormat>('wav-24');
  const [dither, setDither] = useState<DitherMode>('tpdf');
  const [normalize, setNormalize] = useState(true);
  const [targetLufs, setTargetLufs] = useState(-14.0);
  const [ceilingDbtp, setCeilingDbtp] = useState(-1.0);
  const [bouncing, setBouncing] = useState(false);
  const [doneResult, setDoneResult] = useState<{
    files: string[];
    integratedLufs: number;
    truePeakDbtp: number;
  } | null>(null);

  if (!open) return null;

  const is16Bit = format === 'wav-16';
  const safeBase = projectTitle.replace(/[^a-zA-Z0-9]+/g, '_') || 'Monolith_Session';

  const handleBounce = async () => {
    setBouncing(true);
    setDoneResult(null);
    await new Promise((r) => setTimeout(r, 220));
    const res = await engineBridge.bounceOffline({
      scope,
      format,
      dither: is16Bit ? dither : 'none',
      sampleRate,
      normalizeLoudness: normalize,
      targetLufs,
      ceilingDbtp,
      baseName: safeBase,
      tracks,
    });
    setBouncing(false);
    setDoneResult(res);
    showToast(`Exported ${res.files.length} file(s) · ${res.integratedLufs.toFixed(1)} LUFS`);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="export-modal-title"
      className="fixed inset-0 bg-black/65 backdrop-blur-sm flex items-center justify-center p-4 z-50"
    >
      <div className="w-[520px] max-w-full bg-[#141519] border border-white/[0.1] rounded-[8px] shadow-[0_24px_64px_rgba(0,0,0,0.78)] overflow-hidden">
        <div className="h-[44px] px-4 bg-[#191B20] border-b border-white/[0.07] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Download className="w-4 h-4 text-[#E59A3C]" />
            <h2 id="export-modal-title" className="text-[13px] font-semibold text-[#F1F2F4]">
              Offline Bounce & Dithering Engine
            </h2>
          </div>
          <button
            type="button"
            aria-label="Close export dialog"
            onClick={() => {
              setDoneResult(null);
              setOpen(false);
            }}
            className="w-7 h-7 flex items-center justify-center text-[#8E93A0] hover:text-white rounded-[5px] hover:bg-white/[0.06] transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 flex flex-col gap-4 text-[11px]">
          <div>
            <span className="block text-[#8E93A0] mb-1.5">Bounce Scope</span>
            <div className="hw-well grid grid-cols-3 p-[3px] gap-[3px] rounded-[6px]">
              {(
                [
                  ['master', 'Master Mix'],
                  ['track-stems', 'Track Stems'],
                  ['bus-stems', 'Bus Stems'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={scope === id}
                  onClick={() => setScope(id)}
                  className={`h-8 rounded-[4px] font-medium transition-all ${
                    scope === id
                      ? 'bg-[#E59A3C]/22 text-[#F5C075] shadow-[inset_0_0_0_1px_rgba(229,154,60,0.45)]'
                      : 'text-[#8E93A0] hover:text-white hover:bg-white/[0.05]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1.5">
              <span className="text-[#8E93A0]">Audio Format</span>
              <select
                aria-label="Export audio format"
                value={format}
                onChange={(e) => setFormat(e.target.value as ExportFormat)}
                className="hw-well h-8 border border-white/[0.08] rounded-[5px] px-2.5 text-[#F1F2F4]"
              >
                <option value="wav-16">WAV 16-bit PCM (CD / Streaming)</option>
                <option value="wav-24">WAV 24-bit PCM (Master)</option>
                <option value="wav-32f">WAV 32-bit Float (Archive)</option>
                <option value="flac">FLAC Lossless (24-bit)</option>
                <option value="mp3-320">MP3 320 kbps CBR</option>
              </select>
            </label>

            <label className="flex flex-col gap-1.5">
              <span className="text-[#8E93A0]">
                Dithering {is16Bit ? '(Active for 16-bit)' : '(16-bit only)'}
              </span>
              <select
                aria-label="Dithering algorithm"
                disabled={!is16Bit}
                value={is16Bit ? dither : 'none'}
                onChange={(e) => setDither(e.target.value as DitherMode)}
                className="hw-well h-8 border border-white/[0.08] disabled:opacity-45 rounded-[5px] px-2.5 text-[#F1F2F4]"
              >
                <option value="tpdf">TPDF (Triangular PDF)</option>
                <option value="noise-shaped">POW-r / 1st-Order Noise-Shaped</option>
                <option value="none">None (Truncate)</option>
              </select>
            </label>
          </div>

          <div className="bg-[#0F1014] border border-white/[0.07] rounded-[6px] p-3 flex flex-col gap-2.5">
            <label className="flex items-center justify-between cursor-pointer">
              <span className="text-[#ECEEF2] font-medium">
                Offline EBU R128 Loudness Normalization
              </span>
              <input
                type="checkbox"
                checked={normalize}
                onChange={(e) => setNormalize(e.target.checked)}
                className="accent-[#38B2C4]"
              />
            </label>
            {normalize && (
              <div className="grid grid-cols-2 gap-3 pt-1">
                <label className="flex items-center justify-between text-[10.5px]">
                  <span className="text-[#8E93A0]">Target LUFS</span>
                  <select
                    value={targetLufs}
                    onChange={(e) => setTargetLufs(parseFloat(e.target.value))}
                    className="hw-well h-6 border border-white/[0.08] rounded-[4px] font-mono px-2 text-[#F2B15B]"
                  >
                    <option value={-14}>-14.0 LUFS (Spotify / YT)</option>
                    <option value={-16}>-16.0 LUFS (Apple Music)</option>
                    <option value={-9}>-9.0 LUFS (Club / CD)</option>
                    <option value={-23}>-23.0 LUFS (Broadcast)</option>
                  </select>
                </label>
                <label className="flex items-center justify-between text-[10.5px]">
                  <span className="text-[#8E93A0]">True Peak</span>
                  <select
                    value={ceilingDbtp}
                    onChange={(e) => setCeilingDbtp(parseFloat(e.target.value))}
                    className="hw-well h-6 border border-white/[0.08] rounded-[4px] font-mono px-2 text-[#66CCDC]"
                  >
                    <option value={-1.0}>-1.0 dBTP</option>
                    <option value={-0.3}>-0.3 dBTP</option>
                    <option value={-1.5}>-1.5 dBTP</option>
                    <option value={-2.0}>-2.0 dBTP</option>
                  </select>
                </label>
              </div>
            )}
          </div>

          {doneResult && (
            <div className="bg-[#0D1511] border border-[#34B37E]/40 rounded-[6px] p-3 text-[10.5px]">
              <div className="flex items-center gap-1.5 text-[#52D19A] font-medium mb-1">
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>
                  Bounce Complete · {doneResult.integratedLufs.toFixed(1)} LUFS ·{' '}
                  {doneResult.truePeakDbtp.toFixed(1)} dBTP
                </span>
              </div>
              <ul className="font-mono text-[9.5px] text-[#C8CCD6] max-h-24 overflow-y-auto space-y-0.5">
                {doneResult.files.map((f) => (
                  <li key={f} className="truncate">
                    {f}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="flex items-center justify-between pt-2.5 border-t border-white/[0.07]">
            <span className="font-mono text-[10px] text-[#7A7F8C]">
              {sampleRate / 1000} kHz · Real-time Rust DSP offline render
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  setDoneResult(null);
                  setOpen(false);
                }}
                className="hw-keycap h-8 px-3.5 border border-white/[0.07] rounded-[5px] text-[#C8CCD6] hover:text-white transition-all"
              >
                Close
              </button>
              <button
                type="button"
                disabled={bouncing}
                onClick={() => void handleBounce()}
                className="h-8 px-4 font-semibold bg-[#E59A3C] hover:bg-[#EEAA52] disabled:opacity-50 text-[#0C0C0E] rounded-[5px] shadow-[inset_0_1px_0_rgba(255,255,255,0.25)] transition-all"
              >
                {bouncing ? 'Rendering Offline...' : 'Start Bounce'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export const AudioSettingsModal: React.FC = () => {
  const open = useDawStore((s) => s.audioSettingsModalOpen);
  const setOpen = useDawStore((s) => s.setAudioSettingsModalOpen);
  const settings = useDawStore((s) => s.audioSettings);
  const update = useDawStore((s) => s.updateAudioSettings);
  const toggleMidi = useDawStore((s) => s.toggleMidiInputPort);

  if (!open) return null;

  const latency = computeLatencyMs(settings.sampleRate, settings.bufferSize, settings.driver);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="audio-settings-title"
      className="fixed inset-0 bg-black/65 backdrop-blur-sm flex items-center justify-center p-4 z-50"
    >
      <div className="w-[480px] max-w-full bg-[#141519] border border-white/[0.1] rounded-[8px] shadow-[0_24px_64px_rgba(0,0,0,0.78)] overflow-hidden">
        <div className="h-[44px] px-4 bg-[#191B20] border-b border-white/[0.07] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Settings className="w-4 h-4 text-[#38B2C4]" />
            <h2 id="audio-settings-title" className="text-[13px] font-semibold text-[#F1F2F4]">
              Audio & MIDI Engine (cpal + midir)
            </h2>
          </div>
          <button
            type="button"
            aria-label="Close audio settings"
            onClick={() => setOpen(false)}
            className="w-7 h-7 flex items-center justify-center text-[#8E93A0] hover:text-white rounded-[5px] hover:bg-white/[0.06] transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 flex flex-col gap-3.5 text-[11px]">
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1.5">
              <span className="text-[#8E93A0]">Windows Driver Backend</span>
              <select
                value={settings.driver}
                onChange={(e) => update({ driver: e.target.value as 'ASIO' | 'WASAPI' })}
                className="hw-well h-8 border border-white/[0.08] rounded-[5px] px-2.5 text-[#F1F2F4]"
              >
                <option value="ASIO">ASIO (Low-Latency Tracking)</option>
                <option value="WASAPI">WASAPI Exclusive Mode</option>
              </select>
            </label>

            <label className="flex flex-col gap-1.5">
              <span className="text-[#8E93A0]">Sample Rate</span>
              <select
                value={settings.sampleRate}
                onChange={(e) => update({ sampleRate: Number(e.target.value) as 44100 | 48000 | 96000 })}
                className="hw-well h-8 border border-white/[0.08] rounded-[5px] px-2.5 font-mono text-[#F1F2F4]"
              >
                <option value={44100}>44.1 kHz</option>
                <option value={48000}>48.0 kHz</option>
                <option value={96000}>96.0 kHz</option>
              </select>
            </label>

            <label className="flex flex-col gap-1.5">
              <span className="text-[#8E93A0]">I/O Buffer Size</span>
              <select
                value={settings.bufferSize}
                onChange={(e) =>
                  update({ bufferSize: Number(e.target.value) as 64 | 128 | 256 | 512 | 1024 | 2048 })
                }
                className="hw-well h-8 border border-white/[0.08] rounded-[5px] px-2.5 font-mono text-[#F1F2F4]"
              >
                {[64, 128, 256, 512, 1024, 2048].map((sz) => (
                  <option key={sz} value={sz}>
                    {sz} samples
                  </option>
                ))}
              </select>
            </label>

            <label className="flex flex-col gap-1.5">
              <span className="text-[#8E93A0]">Recording Bit Depth</span>
              <select
                value={settings.bitDepth}
                onChange={(e) => update({ bitDepth: Number(e.target.value) as 16 | 24 | 32 })}
                className="hw-well h-8 border border-white/[0.08] rounded-[5px] px-2.5 font-mono text-[#F1F2F4]"
              >
                <option value={16}>16-bit Integer WAV</option>
                <option value={24}>24-bit Integer WAV</option>
                <option value={32}>32-bit Float WAV</option>
              </select>
            </label>
          </div>

          <div className="hardware-lcd border border-white/[0.07] rounded-[6px] p-3 grid grid-cols-3 text-center font-mono">
            <div>
              <span className="block text-[9px] text-[#7A7F8C]">Input</span>
              <span className="text-[13px] text-[#ECEEF2] tabular-nums">{latency.inputMs} ms</span>
            </div>
            <div>
              <span className="block text-[9px] text-[#7A7F8C]">Output</span>
              <span className="text-[13px] text-[#ECEEF2] tabular-nums">{latency.outputMs} ms</span>
            </div>
            <div>
              <span className="block text-[9px] text-[#7A7F8C]">Round-Trip</span>
              <span
                className={`text-[13px] font-semibold tabular-nums ${
                  latency.roundTripMs < 10 ? 'text-[#52D19A]' : 'text-[#F0AD54]'
                }`}
              >
                {latency.roundTripMs} ms
              </span>
            </div>
          </div>

          <div className="flex items-center justify-between gap-4">
            <label className="flex items-center gap-2 cursor-pointer text-[#C8CCD6]">
              <input
                type="checkbox"
                checked={settings.directMonitoring}
                onChange={(e) => update({ directMonitoring: e.target.checked })}
                className="accent-[#38B2C4]"
              />
              <span>Direct Input Monitoring</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer text-[#C8CCD6]">
              <input
                type="checkbox"
                checked={settings.punchInEnabled}
                onChange={(e) => update({ punchInEnabled: e.target.checked })}
                className="accent-[#E59A3C]"
              />
              <span>Auto Punch-In Over Loop</span>
            </label>
          </div>

          <div className="border-t border-white/[0.07] pt-3">
            <div className="flex items-center justify-between mb-2">
              <span className="text-[#8E93A0]">Hardware MIDI Inputs (midir)</span>
              <span className="font-mono text-[10px] text-[#5CC5D6]">
                Lock-free route → Active Instrument Track
              </span>
            </div>
            <div className="flex flex-col gap-1.5">
              {settings.midiInputs.map((port) => (
                <label
                  key={port.id}
                  className="hw-well flex items-center justify-between px-3 py-2 border border-white/[0.06] rounded-[5px] cursor-pointer hover:border-white/[0.12] transition-colors"
                >
                  <div className="flex items-center gap-2">
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        port.enabled ? 'bg-[#38B2C4]' : 'bg-[#464B57]'
                      }`}
                    />
                    <span className="text-[#ECEEF2]">{port.name}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[9.5px] text-[#7A7F8C]">
                      {port.enabled ? 'Connected' : 'Off'}
                    </span>
                    <input
                      type="checkbox"
                      checked={port.enabled}
                      onChange={() => toggleMidi(port.id)}
                      className="accent-[#38B2C4]"
                    />
                  </div>
                </label>
              ))}
            </div>
          </div>

          <div className="flex justify-end pt-2 border-t border-white/[0.07]">
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="h-8 px-4 font-semibold bg-[#E59A3C] hover:bg-[#EEAA52] text-[#0C0C0E] rounded-[5px] shadow-[inset_0_1px_0_rgba(255,255,255,0.25)] transition-all"
            >
              Done
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export const PluginManagerModal: React.FC = () => {
  const open = useDawStore((s) => s.pluginManagerModalOpen);
  const setOpen = useDawStore((s) => s.setPluginManagerModalOpen);
  const plugins = useDawStore((s) => s.externalPlugins);
  const lastScan = useDawStore((s) => s.lastPluginScanAt);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const tracks = useDawStore((s) => s.tracks);
  const addExternalPlugin = useDawStore((s) => s.addExternalPlugin);
  const toggleSandbox = useDawStore((s) => s.toggleExternalPluginSandbox);
  const scanPlugins = useDawStore((s) => s.scanExternalPlugins);

  const [formatFilter, setFormatFilter] = useState<'ALL' | 'VST3' | 'CLAP'>('ALL');
  const [customPath, setCustomPath] = useState('');

  if (!open) return null;

  const targetTrack = tracks.find((t) => t.id === selectedTrackId) ?? tracks[0];
  const filtered = plugins.filter((p) => formatFilter === 'ALL' || p.format === formatFilter);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="plugin-mgr-title"
      className="fixed inset-0 bg-black/65 backdrop-blur-sm flex items-center justify-center p-4 z-50"
    >
      <div className="w-[620px] max-w-full bg-[#141519] border border-white/[0.1] rounded-[8px] shadow-[0_24px_64px_rgba(0,0,0,0.78)] overflow-hidden">
        <div className="h-[44px] px-4 bg-[#191B20] border-b border-white/[0.07] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Plug className="w-4 h-4 text-[#E59A3C]" />
            <h2 id="plugin-mgr-title" className="text-[13px] font-semibold text-[#F1F2F4]">
              3rd-Party Plugin Host (VST3 & CLAP)
            </h2>
          </div>
          <button
            type="button"
            aria-label="Close plugin manager"
            onClick={() => setOpen(false)}
            className="w-7 h-7 flex items-center justify-center text-[#8E93A0] hover:text-white rounded-[5px] hover:bg-white/[0.06] transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 flex flex-col gap-3.5 text-[11px]">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="hw-well flex items-center p-[2px] gap-[2px] rounded-[5px]">
              {(['ALL', 'VST3', 'CLAP'] as const).map((fmt) => (
                <button
                  key={fmt}
                  type="button"
                  onClick={() => setFormatFilter(fmt)}
                  className={`px-2.5 py-1 text-[10px] font-mono rounded-[3px] transition-all ${
                    formatFilter === fmt
                      ? 'bg-[#E59A3C]/22 text-[#F5C075]'
                      : 'text-[#8E93A0] hover:text-white'
                  }`}
                >
                  {fmt}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-2.5">
              <span className="font-mono text-[9.5px] text-[#7A7F8C]">Last scan: {lastScan}</span>
              <button
                type="button"
                onClick={() => scanPlugins()}
                className="hw-keycap h-7 px-2.5 flex items-center gap-1.5 border border-white/[0.07] rounded-[5px] text-[#F1F2F4] transition-all"
              >
                <RefreshCw className="w-3 h-3 text-[#38B2C4]" />
                <span>Rescan</span>
              </button>
            </div>
          </div>

          <div className="max-h-[244px] overflow-y-auto border border-white/[0.07] rounded-[6px] divide-y divide-white/[0.06]">
            {filtered.map((plg) => (
              <div
                key={plg.id}
                className="px-3 py-2.5 bg-[#0F1014] hover:bg-[#15171D] flex items-center justify-between gap-3 transition-colors"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-[#F1F2F4]">{plg.name}</span>
                    <span className="text-[10px] text-[#8E93A0]">
                      {plg.vendor} · {plg.format} · v{plg.version}
                    </span>
                  </div>
                  <div className="font-mono text-[9px] text-[#666B77] truncate">{plg.path}</div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    aria-pressed={plg.sandboxed}
                    onClick={() => toggleSandbox(plg.id)}
                    title="Out-of-process crash-safe sandbox"
                    className={`h-6 px-2 flex items-center gap-1 text-[9.5px] rounded-[4px] transition-all ${
                      plg.sandboxed
                        ? 'bg-[#34B37E]/16 text-[#52D19A] shadow-[inset_0_0_0_1px_rgba(52,179,126,0.35)]'
                        : 'hw-well text-[#7A7F8C] hover:text-white'
                    }`}
                  >
                    <Shield className="w-3 h-3" />
                    <span>{plg.sandboxed ? 'Sandboxed' : 'In-Proc'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => addExternalPlugin(targetTrack.id, plg)}
                    className="h-6 px-2.5 text-[10px] font-semibold bg-[#E59A3C] hover:bg-[#EEAA52] text-[#0C0C0E] rounded-[4px] transition-all"
                  >
                    Insert → {targetTrack.name.slice(0, 12)}
                  </button>
                </div>
              </div>
            ))}
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!customPath.trim()) return;
              scanPlugins(customPath);
              setCustomPath('');
            }}
            className="flex gap-2"
          >
            <input
              type="text"
              value={customPath}
              onChange={(e) => setCustomPath(e.target.value)}
              placeholder="Add custom .vst3 or .clap path (e.g. C:\Plugins\TapeComp.clap)"
              className="hw-well flex-1 h-8 border border-white/[0.08] rounded-[5px] px-2.5 font-mono text-[10.5px] text-[#ECEEF2] placeholder:text-[#555A66]"
            />
            <button
              type="submit"
              className="hw-keycap h-8 px-3.5 border border-white/[0.07] rounded-[5px] text-[#ECEEF2] hover:text-white transition-all"
            >
              Register
            </button>
          </form>
        </div>
      </div>
    </div>
  );
};

export const MonoBundleModal: React.FC = () => {
  const open = useDawStore((s) => s.bundleModalOpen);
  const setOpen = useDawStore((s) => s.setBundleModalOpen);
  const projectTitle = useDawStore((s) => s.projectTitle);
  const setProjectTitle = useDawStore((s) => s.setProjectTitle);
  const exportMonoBundleJson = useDawStore((s) => s.exportMonoBundleJson);
  const importMonoBundleJson = useDawStore((s) => s.importMonoBundleJson);
  const showToast = useDawStore((s) => s.showToast);

  const [loadError, setLoadError] = useState<string | null>(null);

  if (!open) return null;

  const bundle = exportMonoBundleJson();

  const handleDownload = () => {
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${bundle.bundleName}.project.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`Saved ${bundle.bundleName}/project.json`);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="bundle-modal-title"
      className="fixed inset-0 bg-black/65 backdrop-blur-sm flex items-center justify-center p-4 z-50"
    >
      <div className="w-[540px] max-w-full bg-[#141519] border border-white/[0.1] rounded-[8px] shadow-[0_24px_64px_rgba(0,0,0,0.78)] overflow-hidden">
        <div className="h-[44px] px-4 bg-[#191B20] border-b border-white/[0.07] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <FolderArchive className="w-4 h-4 text-[#E59A3C]" />
            <h2 id="bundle-modal-title" className="text-[13px] font-semibold text-[#F1F2F4]">
              .mono Self-Contained Project Bundle
            </h2>
          </div>
          <button
            type="button"
            aria-label="Close project bundle dialog"
            onClick={() => setOpen(false)}
            className="w-7 h-7 flex items-center justify-center text-[#8E93A0] hover:text-white rounded-[5px] hover:bg-white/[0.06] transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 flex flex-col gap-3.5 text-[11px]">
          <label className="flex flex-col gap-1.5">
            <span className="text-[#8E93A0]">Session Title</span>
            <input
              type="text"
              value={projectTitle}
              onChange={(e) => setProjectTitle(e.target.value)}
              className="hw-well h-8 border border-white/[0.08] rounded-[5px] px-3 text-[#F1F2F4]"
            />
          </label>

          <div className="hardware-lcd border border-white/[0.07] rounded-[6px] p-3 font-mono text-[10px] text-[#C8CCD6] space-y-1 max-h-[200px] overflow-y-auto">
            <div className="text-[#F0AD54] font-semibold">{bundle.bundleName}/</div>
            <div className="pl-3">
              ├─ project.json ({bundle.tracks.length} tracks · {bundle.regions.length} regions · {bundle.sourceBeats.length} sourceBeats)
            </div>
            <div className="pl-3 text-[#5CC5D6]">├─ audio/ ({bundle.directories.audio.length} WAV files with BWF timestamps)</div>
            {bundle.directories.audio.map((f) => (
              <div key={f} className="pl-8 text-[#787D8A] truncate">
                · {f}
              </div>
            ))}
            <div className="pl-3 text-[#5CC5D6]">└─ peaks/ ({bundle.directories.peaks.length} .peak waveform caches)</div>
          </div>

          {loadError && (
            <p role="alert" className="text-[10.5px] text-[#F06C76]">
              {loadError}
            </p>
          )}

          <div className="flex items-center justify-between pt-2.5 border-t border-white/[0.07]">
            <label className="hw-keycap h-8 px-3 inline-flex items-center gap-1.5 border border-white/[0.07] rounded-[5px] text-[#ECEEF2] hover:text-white cursor-pointer transition-all">
              <Upload className="w-3.5 h-3.5" />
              <span>Load project.json</span>
              <input
                type="file"
                accept=".json"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  const reader = new FileReader();
                  reader.onload = () => {
                    const res = importMonoBundleJson(String(reader.result ?? ''));
                    if (!res.ok) {
                      setLoadError(res.error ?? 'Failed to load bundle.');
                    } else {
                      setLoadError(null);
                      setOpen(false);
                    }
                  };
                  reader.readAsText(file);
                }}
              />
            </label>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="hw-keycap h-8 px-3.5 border border-white/[0.07] rounded-[5px] text-[#C8CCD6] hover:text-white transition-all"
              >
                Close
              </button>
              <button
                type="button"
                onClick={handleDownload}
                className="h-8 px-4 inline-flex items-center gap-1.5 font-semibold bg-[#E59A3C] hover:bg-[#EEAA52] text-[#0C0C0E] rounded-[5px] shadow-[inset_0_1px_0_rgba(255,255,255,0.25)] transition-all"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Save .mono Manifest</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
