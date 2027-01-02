import { FactoryGraphicLanes } from "./FactoryDirectControls";
import { useEffect, useRef, type ReactNode } from 'react';
import { engineBridge } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';
import type { StockPluginKind } from '../types/daw';

type Family = 'analysis' | 'dynamics' | 'spectrum' | 'space' | 'pitch' | 'tone' | 'image';
type Panel = readonly [model: string, family: Family, purpose: string];
export const FACTORY_PANELS = {
  'bpm-counter': ['AN–01', 'analysis', 'Transient tempo analyzer'],
  'voice-transform': ['PT–02', 'pitch', 'Pitch and formant transformer'],
  'twin-delay': ['TM–02', 'space', 'Independent left and right echoes'],
  'platinum-room': ['TM–03', 'space', 'Early reflections and diffuse tail'],
  'level-comp': ['DY–02', 'dynamics', 'Stereo-linked compression'],
  'vox-level': ['DY–03', 'dynamics', 'Vocal gate and automatic makeup'],
  'noise-gate': ['DY–04', 'dynamics', 'Threshold and hold envelope'],
  'distortion': ['TN–02', 'tone', 'Hard-clipping tone stage'],
  'overdrive': ['TN–03', 'tone', 'Soft-clipping drive stage'],
  'air-exciter': ['TN–04', 'tone', 'Upper harmonic exciter'],
  'double-track': ['IM–02', 'image', 'Two delayed, detuned voices'],
  'pedalboard': ['TN–05', 'tone', 'Three-stage effects chain'],
  'click-synth': ['AN–02', 'analysis', 'Transport click instrument'],
  tremolo: ['TM–05', 'space', 'Stereo amplitude modulation'],
  bitcrusher: ['TN–06', 'tone', 'Bit-depth and sample-hold reduction'],
  'sample-delay': ['TM–06', 'space', 'Whole-sample stereo offset'],
  'prism-eq': ['EQ–01', 'spectrum', 'Six-band precision equalizer'],
  chorus: ['TM–04', 'space', 'Stereo modulated delay'],
  'pitch-shift': ['PT–01', 'pitch', 'Coarse transposition and fine detune'],
  gain: ['DY–01', 'dynamics', 'Stereo trim and level reference'],
  'sculpt-eq': ['EQ–02', 'spectrum', 'Eight-band dynamic equalizer'],
  'linear-eq': ['EQ–03', 'spectrum', 'Eight-band mastering equalizer'],
  'glue-comp': ['DY–05', 'dynamics', 'Parallel bus compressor'],
  'multiband-comp': ['DY–06', 'dynamics', 'Four-band crossover dynamics'],
  warmth: ['TN–01', 'tone', 'Harmonic coloration'],
  'de-esser': ['DY–07', 'dynamics', 'Sibilance band control'],
  'horizon-reverb': ['TM–01', 'space', 'Room, plate and hall reverb'],
  'echocraft-delay': ['TM–07', 'space', 'Clocked stereo delay'],
  stereofield: ['IM–01', 'image', 'Band width and bass mono'],
  'clamp-limiter': ['DY–08', 'dynamics', 'Peak limiting and mastering targets'],
  'vocal-tune': ['PT–03', 'pitch', 'Scale-locked vocal correction'],
} as const satisfies Record<StockPluginKind, Panel>;

const number = new Intl.NumberFormat('en-US', {maximumFractionDigits: 2, useGrouping: false});
export function factoryValue(value: number, unit = '') {
  return number.format(Number.isFinite(value) ? value : 0) +
    (unit ? (['%', '°', ':1', '×'].includes(unit) ? unit : ' ' + unit) : '');
}

export function signed(value: number, unit = '') {
  return (value > 0 ? '+' : '') + factoryValue(value, unit);
}

export function FactoryGroup({ title, children, className = '' }: {
  title: string;
  children: ReactNode;
  className?: string;
}) {
  return <fieldset className={'factory-group ' + className}>
    <legend>{title}</legend>
    <div className="factory-controls">{children}</div>
  </fieldset>;
}

export function SettingList({ entries }: { entries: ReadonlyArray<readonly [string, string]> }) {
  return <dl className="factory-readings">
    {entries.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
  </dl>;
}

export function SettingDisplay({ title, kind = 'Settings preview', children, readings, variant }: {
  title: string;
  kind?: string;
  children: ReactNode;
  readings?: ReadonlyArray<readonly [string, string]>;
  variant: string;
}) {
  return <figure className="factory-display" data-factory-display={variant} aria-label={title}>
    <figcaption><strong>{title}</strong><span>{kind}</span></figcaption>
    {children}
    <FactoryGraphicLanes/>
    {readings && <SettingList entries={readings}/>}
  </figure>;
}

export function SettingPlot({ children, label }: {children: ReactNode; label: string}) {
  return <svg viewBox="0 0 480 106" className="factory-plot" role="group" aria-label={label} preserveAspectRatio="none">
    {[16, 40, 64, 88].map(y => <line key={y} className="factory-rule" x1="0" x2="480" y1={y} y2={y}/>)}
    {[24, 96, 168, 240, 312, 384, 456].map(x => <line key={x} className="factory-rule" x1={x} x2={x} y1="0" y2="106"/>)}
    {children}
  </svg>;
}

export function Polyline({ y, className = 'factory-trace' }: { y: (t: number) => number; className?: string }) {
  const points = Array.from({length: 97}, (_, i) => {
    const t = i / 96;
    return (24 + t * 432).toFixed(1) + ',' + Math.max(4, Math.min(102, y(t))).toFixed(1);
  }).join(' ');
  return <polyline className={className} points={points}/>;
}

export function SettingBar({ label, value, fill }: {label: string; value: string; fill: number}) {
  return <div className="factory-value-bar">
    <span>{label}</span>
    <i aria-hidden="true"><b style={{ width: 100 * Math.max(0, Math.min(1, fill)) + '%' }}/></i>
    <output>{value}</output>
  </div>;
}

/** Engine telemetry is post-rack track output plus gain-reduction meter. */
export function FactoryPeaks({ trackId }: {trackId: string}) {
  const index = useDawStore(s => s.tracks.findIndex(track => track.id === trackId));
  const isMaster = useDawStore(s => s.tracks.find(track => track.id === trackId)?.kind === 'master');
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const elem = ref.current;
    if (!elem) return;
    const channels = [...elem.querySelectorAll<HTMLElement>('[data-peak-channel]')];
    const grEl = elem.querySelector<HTMLElement>('[data-gr-channel]');
    const update = (levels: number[], grDb: number) => {
      channels.forEach((channel, i) => {
        const db = levels[i];
        const value = Number.isFinite(db) ? Math.max(0, Math.min(1, (db + 60) / 60)) : 0;
        channel.style.setProperty('--fill', value * 100 + '%');
        const out = channel.querySelector('output');
        if (out) out.textContent = db > -90 ? factoryValue(db, 'dBFS') : '—';
      });
      if (grEl) {
        const absGr = Number.isFinite(grDb) ? Math.max(0, Math.abs(grDb)) : 0;
        const pct = Math.max(0, Math.min(100, (absGr / 18) * 100));
        grEl.style.setProperty('--fill', pct + '%');
        const out = grEl.querySelector('output');
        if (out) out.textContent = absGr > 0.05 ? `-${absGr.toFixed(1)} dB` : '0.0 dB';
      }
    };
    update([-Infinity, -Infinity], 0);
    let last = 0;
    return engineBridge.subscribe(frame => {
      const now = performance.now();
      if (now - last < 75) return;
      last = now;
      const track = frame.tracks[index];
      const gr = isMaster ? frame.masterGrDb : (track?.grDb ?? 0);
      update(track ? [track.peakL, track.peakR] : [-Infinity, -Infinity], gr);
    });
  }, [index, isMaster]);
  return <div ref={ref} className="factory-peaks" aria-label="Track output peaks and gain reduction">
    <span>I/O Meter</span>
    {['L', 'R'].map(channel => <div key={channel} data-peak-channel={channel}>
      <span>{channel}</span><i aria-hidden="true"/><output aria-label={channel + ' track peak'} aria-live="off">—</output>
    </div>)}
    <div data-gr-channel="GR">
      <span style={{ color: '#F2B15B' }}>GR</span><i className="factory-gr-bar" aria-hidden="true"/><output aria-label="Gain reduction" aria-live="off">0.0 dB</output>
    </div>
  </div>;
}
