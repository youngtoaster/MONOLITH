import { useDawStore } from "../store/useDawStore";
import { FactoryPlotHandle } from "./FactoryDirectControls";
import type { PluginInstance } from '../types/daw';
import { NOTE_NAMES, SCALE_INTERVALS, STREAMING_LUFS_PRESETS } from '../utils/dawMath';
import { Polyline, SettingBar, SettingDisplay, SettingPlot, factoryValue, signed } from './FactoryPanel';

export function LegacyFactoryPreview({ plugin, trackId }: { plugin: PluginInstance; trackId: string }) {
  const n = (key: string, fallback: number) => {
    const value = plugin.params[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  };
  const s = (key: string, fallback: string) => typeof plugin.params[key] === 'string' ? plugin.params[key] as string : fallback;
  const val = (key: string, fallback: number, unit = '') => factoryValue(n(key, fallback), unit);
  switch (plugin.kind) {
    case 'gain': {
      const db = Math.max(-96, Math.min(24, n('gainDb', 0)));
      const ratio = Math.pow(10, db / 20);
      return <SettingDisplay title="Stereo trim" kind="Gain setting · not a meter" variant="precision-trim" readings={[
        ['Amplitude ratio', (ratio < .01 ? ratio.toExponential(2) : factoryValue(ratio)) + '×'],
        ['Reference', db === 0 ? 'Unity gain' : db < 0 ? 'Attenuation' : 'Boost'],
      ]}>
        <output className="factory-reading-hero" aria-label="Configured gain">{signed(db)} <small>dB</small></output>
        <SettingBar label="Trim" value={signed(db, 'dB')} fill={(db + 96) / 120}/>
        <div className="factory-axis"><span>−96 dB</span><span>+24 dB</span></div>
      </SettingDisplay>;
    }
    case 'chorus': {
      const rate = n('rateHz', .6);
      const depth = n('depthMs', 3);
      return <SettingDisplay title="Modulated delay" kind="Motion setting preview" variant="orbit-modulation" readings={[
        ['Rate', val('rateHz', .6, 'Hz')], ['Depth', val('depthMs', 3, 'ms')], ['Blend', val('mixPct', 38, '%')],
      ]}>
        <SettingPlot label="Chorus modulation illustration over one quarter second">
          <path d="M24 53H456" className="factory-reference"/>
          <Polyline y={t => 53 - 38 * depth / 9 * Math.sin(t * rate * Math.PI / 2)}/>
          <Polyline className="factory-trace-alt" y={t => 53 - 38 * depth / 9 * Math.sin(t * rate * Math.PI / 2 + Math.PI * .45)}/>
          <FactoryPlotHandle controlKey="depthMs" x={245} y={53-38*depth/9} axis="y" span={-38}/>
        </SettingPlot>
        <div className="factory-axis"><span>0</span><span>250 ms</span></div>
      </SettingDisplay>;
    }
    case 'pitch-shift': {
      const coarse = n('semitones', 0);
      const fine = n('cents', 0);
      return <SettingDisplay title="Transposition ledger" kind="Pitch settings · no detector" variant="transpose-ledger" readings={[
        ['Coarse shift', signed(coarse, 'st')], ['Fine detune', signed(fine, 'ct')], ['Blend', val('mixPct', 100, '%')],
      ]}>
        <div className="factory-transpose" aria-hidden="true">
          {[-12, -9, -6, -3, 0, 3, 6, 9, 12].map(v =>
            <span key={v} data-active={Math.round(coarse / 3) * 3 === v}>{signed(v)}</span>)}
        </div>
        <div className="factory-axis"><span>Octave down</span><span>Unison</span><span>Octave up</span></div>
      </SettingDisplay>;
    }
    case 'multiband-comp': {
      const freqs = [140, 1100, 5200].map((fallback, index) => n('xover' + (index + 1) + 'Hz', fallback));
      const x = (freq: number) => 24 + 432 * Math.log(Math.max(20, Math.min(20000, freq)) / 20) / Math.log(1000);
      const boundaries = [24, ...freqs.map(x), 456];
      return <SettingDisplay title="Crossover split" kind="Band boundaries · configured" variant="four-band-split" readings={
        freqs.map((freq, i) => ['X' + (i + 1), factoryValue(freq, 'Hz')] as const)
      }>
        <SettingPlot label="Four bands divided at the three user-configured crossover frequencies">
          {boundaries.slice(0, -1).map((start, i) =>
            <g key={i}><rect x={start + 1} y="24" width={Math.max(1, boundaries[i + 1] - start - 2)} height="57" rx="3"
              className={i % 2 ? 'factory-node-alt' : 'factory-node'} opacity={plugin.params['b' + (i + 1) + 'Solo'] ? '.8' : '.23'}/>
              <text x={(start + boundaries[i + 1]) / 2} y="56" textAnchor="middle">{'B' + (i + 1)}</text>
            </g>)}
          {freqs.map((freq,i)=><FactoryPlotHandle key={i} controlKey={'xover'+(i+1)+'Hz'} x={x(freq)} y={52}
            decode={coord=>20 * 1000 ** ((coord-24)/432)}/>)}
        </SettingPlot>
        <div className="factory-axis"><span>20 Hz</span><span>20 kHz</span></div>
      </SettingDisplay>;
    }
    case 'clamp-limiter': {
      const target = STREAMING_LUFS_PRESETS.find(p => p.id === s('targetPreset', 'spotify'));
      const ceiling = n('ceilingDbtp', -1);
      return <SettingDisplay title="Mastering targets" kind="Configured · not measured loudness" variant="limiter-targets" readings={[
        ['Preset target', target ? factoryValue(target.targetLufs, 'LUFS') : '—'],
        ['Sample ceiling', factoryValue(ceiling, 'dBFS')],
        ['Input drive', signed(n('driveDb', 4.2), 'dB')],
      ]}>
        <SettingBar label="Ceiling" value={factoryValue(ceiling, 'dBFS')} fill={(ceiling + 2) / 1.9}/>
        <div className="factory-axis"><span>−2 dBFS</span><span>−0.1 dBFS</span></div>
        <p className="factory-comment">For measured LUFS and true peak, use the master meter.</p>
      </SettingDisplay>;
    }
    case 'stereofield':
      return <SettingDisplay title="Band width map" kind="Width settings · not a vectorscope" variant="band-width" readings={[
        ['Bass mono below', val('bassMonoHz', 125, 'Hz')], ['Haas delay', val('haasMs', .4, 'ms')], ['Phase safe', plugin.params.phaseSafe === false ? 'Off' : 'On'],
      ]}>
        <SettingBar label="Low width" value={val('lowWidthPct', 0, '%')} fill={n('lowWidthPct', 0) / 2e2}/>
        <SettingBar label="Mid width" value={val('midWidthPct', 106, '%')} fill={n('midWidthPct', 106) / 2e2}/>
        <SettingBar label="High width" value={val('highWidthPct', 124, '%')} fill={n('highWidthPct', 124) / 2e2}/>
        <div className="factory-axis"><span>Mono · 0%</span><span>Nominal · 100%</span><span>Wide · 200%</span></div>
      </SettingDisplay>;
    case 'vocal-tune': {
      const requestedRoot = NOTE_NAMES.indexOf(s('root', 'F') as (typeof NOTE_NAMES)[number]);
      const rootIdx = requestedRoot < 0 ? 5 : requestedRoot;
      const root = NOTE_NAMES[rootIdx];
      const requestedScale = s('scale', 'Minor');
      const scale = requestedScale === 'Chromatic' || Object.hasOwn(SCALE_INTERVALS, requestedScale) ? requestedScale : 'Minor';
      const intervals = scale === 'Chromatic' ? NOTE_NAMES.map((_,i)=>i) : SCALE_INTERVALS[scale];
      return <SettingDisplay title="Correction notes" kind="Scale targets · not detected pitch" variant="tune-target-scale" readings={[
        ['Root / scale', root + ' ' + scale], ['Retune', val('retuneSpeedMs', 14, 'ms')], ['Strength', val('amountPct', 100, '%')],
      ]}>
        <div className="factory-patch-matrix" aria-label="Permitted correction notes">
          {NOTE_NAMES.map((note, i) => {
            const active = intervals.includes((i + 12 - rootIdx) % 12);
            return <button type="button" key={note} aria-pressed={i === rootIdx} onClick={()=>useDawStore.getState().setPluginParam(trackId,plugin.id,'root',note)} className={i === rootIdx ? 'is-root' : active ? 'is-note' : undefined}
              aria-label={note + (i === rootIdx ? ', root' : active ? ', in scale' : ', out of scale')}>{note}</button>;
          })}
        </div>
      </SettingDisplay>;
    }
    case 'warmth':
      return <SettingDisplay title="Color stage" kind="Circuit and blend settings" variant="warmth-circuit" readings={[
        ['Circuit', s('circuit', 'Tape')], ['Bias', signed(n('bias', .12))], ['Auto gain', plugin.params.autoGain === false ? 'Off' : 'On'],
      ]}>
        <SettingBar label="Drive" value={val('drivePct', 28, '%')} fill={n('drivePct', 28) / 100}/>
        <SettingBar label="Harmonic mix" value={val('mixPct', 42, '%')} fill={n('mixPct', 42) / 100}/>
      </SettingDisplay>;
    case 'de-esser': {
      const freq = n('freqHz', 6850);
      const center = 24 + 432 * Math.log(freq / 2000) / Math.log(6);
      return <SettingDisplay title="Sibilance focus" kind="Detector tuning · not a spectrum" variant="sibilance-target" readings={[
        ['Center frequency', factoryValue(freq, 'Hz')], ['Threshold', val('thresholdDb', -24, 'dB')], ['Max attenuation', val('rangeDb', -7.5, 'dB')],
      ]}>
        <SettingPlot label="Selected detector frequency on a logarithmic axis between two and twelve kilohertz">
          <rect x={Math.max(24, center - 26)} width={Math.min(456, center + 26) - Math.max(24, center - 26)} y="12" height="78" fill="var(--signal)" opacity=".16"/>
          <path d={'M' + center + ' 7V99'} className="factory-trace"/>
          <FactoryPlotHandle controlKey="freqHz" x={center} y={53} decode={x=>2000*6**((x-24)/432)}/>
        </SettingPlot>
        <div className="factory-axis"><span>2 kHz</span><span>12 kHz</span></div>
      </SettingDisplay>;
    }
    case 'horizon-reverb': {
      const alg = s('algorithm', 'Plate');
      const decay = n('decaySec', 2.15);
      const start = n('preDelayMs', 24) / 1000;
      const span = Math.max(.25, start + decay);
      return <SettingDisplay title={alg + ' decay bed'} kind="Decay settings preview" variant="horizon-decay" readings={[
        ['Algorithm', alg], ['Pre-delay', val('preDelayMs', 24, 'ms')], ['Decay', val('decaySec', 2.15, 's')], ['Stereo width', val('widthPct', 118, '%')],
      ]}>
        <SettingPlot label="Illustrative reverb decay after the set pre-delay">
          <path d={'M' + (24 + 432 * start / span) + ' 8V96'} className="factory-reference"/>
          <Polyline y={t => t * span <= start ? 91 : 91 - 71 * Math.exp(-6.91 * (t * span - start) / decay)}/>
          <Polyline className="factory-trace-alt" y={t => t * span <= start ? 91 : 91 - 41 * Math.exp(-8.9 * (t * span - start) / decay)}/>
          <FactoryPlotHandle controlKey="preDelayMs" x={24+432*start/span} y={91} decode={x=>(x-24)*span*1000/432}/>
        </SettingPlot>
        <div className="factory-axis"><span>Dry input</span><span>{factoryValue(span, 's')}</span></div>
      </SettingDisplay>;
    }
    case 'echocraft-delay': {
      const clock = s('syncDiv', '1/8D');
      const style = s('style', 'Ping-Pong');
      const feedback = n('feedbackPct', 36) / 100;
      return <SettingDisplay title="Echo train" kind="Beat / time settings preview" variant="echo-clock" readings={[
        ['Clock', clock === 'Free' ? val('timeMs', 320, 'ms') : clock + ' note'],
        ['Style', style], ['Feedback', val('feedbackPct', 36, '%')],
      ]}>
        <SettingPlot label="Illustration of successive repeats and their configured feedback">
          <path d="M24 38H456 M24 78H456" className="factory-reference"/>
          {[0, 1, 2, 3, 4, 5].map(i => {
            const x = 24 + i * 86.4;
            const amplitude = 29 * feedback ** Math.max(0, i - 1);
            const y = style === 'Ping-Pong' && i % 2 ? 78 : 38;
            return <path key={i} className={y === 78 ? 'factory-trace-alt' : 'factory-trace'} d={'M' + x + ' ' + y + 'v-' + amplitude}/>;
          })}
          <FactoryPlotHandle controlKey="feedbackPct" x={196.8} y={38-29*feedback} axis="y" span={-29*.92}/>
        </SettingPlot>
        <div className="factory-axis"><span>Dry input</span><span>Repeat 5</span></div>
      </SettingDisplay>;
    }
    default:
      return null;
  }
}
