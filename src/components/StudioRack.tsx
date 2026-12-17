import { FactoryPlotHandle } from "./FactoryDirectControls";
import { useEffect, useState, type ReactNode } from 'react';
import { studioEffects } from '../data/studioEffects';
import { engineBridge } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';
import type { PluginInstance } from '../types/daw';
import { RotaryKnob } from './HardwareControls';
import {
  FactoryGroup, Polyline, SettingBar, SettingDisplay, SettingPlot, factoryValue, signed,
} from './FactoryPanel';

type Kind = keyof typeof studioEffects;
type Control = readonly [string, string, number, number, number, number, string];
type Read = (key: string) => number;

const rackGroups = {
  'bpm-counter': [],
  'voice-transform': [['Pitch + formant', 'semitones', 'formant'], ['Blend', 'mixPct']],
  'twin-delay': [['Left delay', 'lMs', 'lFeedback', 'lCross', 'lMix'], ['Right delay', 'rMs', 'rFeedback', 'rCross', 'rMix']],
  'platinum-room': [['Early reflections', 'preDelayMs', 'earlyPct'], ['Tail + image', 'decaySec', 'dampingHz', 'widthPct', 'mixPct']],
  'level-comp': [['Gain reduction', 'thresholdDb', 'ratio'], ['Detector timing', 'attackMs', 'releaseMs'], ['Gain + blend', 'makeupDb', 'mixPct']],
  'vox-level': [['Vocal strip', 'gateDb', 'thresholdDb', 'outputDb']],
  'noise-gate': [['Open + floor', 'thresholdDb', 'reductionDb', 'hysteresisDb'], ['Close envelope', 'attackMs', 'holdMs', 'releaseMs']],
  distortion: [['Clip input', 'driveDb', 'toneHz'], ['After clipping', 'outputDb', 'mixPct']],
  overdrive: [['Drive cell', 'driveDb', 'toneHz'], ['Output stage', 'outputDb', 'mixPct']],
  'air-exciter': [['Harmonic band', 'toneHz', 'driveDb'], ['Exciter blend', 'mixPct', 'outputDb']],
  'double-track': [['Voice timing', 'lMs', 'rMs'], ['Detune + spread', 'detune', 'widthPct', 'mixPct']],
  pedalboard: [['01 / Drive', 'driveDb', 'driveOn'], ['02 / Chorus', 'depthMs', 'chorusOn'], ['03 / Echo', 'echoMs', 'echoOn']],
  'click-synth': [['Voice', 'pitchHz', 'decayMs'], ['Grid + level', 'bar', 'accent', 'levelDb']],
  tremolo: [['Oscillator', 'rateHz', 'depthPct'], ['Stereo offset', 'phaseDeg']],
  bitcrusher: [['Quantize + hold', 'bits', 'hold'], ['Dry / reduced', 'mixPct']],
  'sample-delay': [['Left offset', 'leftSamples'], ['Right offset', 'rightSamples']],
} as const satisfies Record<Kind, ReadonlyArray<readonly [string, ...string[]]>>;

function TempoDisplay({ trackId, bypass }: {trackId: string; bypass: boolean}) {
  const index = useDawStore(s => s.tracks.findIndex(track => track.id === trackId));
  const [tempo, setTempo] = useState(0);
  const [factor, setFactor] = useState(1);
  const [reset, setReset] = useState(0);
  useEffect(() => {
    setTempo(0);
    if (bypass) return;
    let previous = -96, last = -1, position = -1;
    const intervals: number[] = [];
    return engineBridge.subscribe(frame => {
      const meter = frame.tracks[index];
      if (!frame.isPlaying || !meter) { last = -1; previous = -96; return; }
      const time = frame.playheadSeconds;
      if (time < position || time - position > 0.2) { last = -1; intervals.length = 0; }
      position = time;
      const level = Math.max(meter.peakL, meter.peakR);
      if (level > -55 && level - previous > 5 && time - last > 0.22) {
        if (last >= 0 && time - last < 1.5) {
          intervals.push(time - last);
          if (intervals.length > 12) intervals.shift();
          if (intervals.length >= 3) {
            const sorted = [...intervals].sort((a, b) => a - b);
            const median = sorted[Math.floor(sorted.length / 2)];
            const consistent = sorted.filter(v => Math.abs(v - median) < 0.09);
            if (consistent.length >= 3) setTempo(60 * consistent.length / consistent.reduce((a, b) => a + b, 0));
          }
        }
        last = time;
      }
      previous = level;
    });
  }, [index, reset, bypass]);
  return <div className="factory-stack">
    <SettingDisplay title="Tempo readout" kind="Track transient estimate" variant="tap-tempo">
      <output aria-label="Estimated track tempo" aria-live="off" className="factory-reading-hero">
        {tempo ? (tempo * factor).toFixed(1) : '— — —'} <small>BPM</small>
      </output>
      <p className="factory-comment">{bypass ? 'Bypassed' : tempo ? 'Last tempo estimate' : 'Play a steady beat to measure tempo.'}</p>
    <FactoryGroup title="Estimate multiplier">
      {[0.5, 1, 2].map(n => <button type="button" className="factory-key" key={n}
        aria-pressed={n === factor} onClick={() => setFactor(n)}>{n}×</button>)}
      <button type="button" className="factory-key" onClick={() => setReset(n => n + 1)}>Reset</button>
    </FactoryGroup>
    </SettingDisplay>
  </div>;
}

function OffsetLanes({ left, right, bound, keys }: {left: number; right: number; bound: number; keys: readonly [string,string]}) {
  return <SettingPlot label="Left and right delay positions relative to the undelayed input">
    <path d="M24 33H456 M24 75H456 M24 9V98" className="factory-reference"/>
    {[[left, 33], [right, 75]].map(([delay, y], i) => {
      const x = 24 + 432 * delay / Math.max(1, bound);
      return <g key={i}>
        <path d={'M24 ' + y + 'H' + x + 'm0 -12v24'} className={i ? 'factory-trace-alt' : 'factory-trace'}/>
        <FactoryPlotHandle controlKey={keys[i]} x={x} y={y} decode={coord => (coord-24)/432*bound}/>
      </g>;
    })}
    <text x="6" y="37">L</text><text x="6" y="79">R</text>
  </SettingPlot>;
}

function RackPreview({ kind, value, update }: {kind: Exclude<Kind, 'bpm-counter'>; value: Read; update:(key:string, value:number)=>void}) {
  const reading = (label: string, key: string, unit = '') => [label, factoryValue(value(key), unit)] as const;
  const mix = () => reading('Blend', 'mixPct', '%');
  switch (kind) {
    case 'voice-transform':
      return <SettingDisplay title="Voice contour" variant="voice-contour" readings={[
        ['Pitch', signed(value('semitones'), 'st')], ['Formant', signed(value('formant'), 'st')], mix(),
      ]}>
        <SettingPlot label="Pitch and formant offsets on separate lanes centered at zero">
          <path d="M24 35H456 M24 72H456 M240 9V98" className="factory-reference"/>
          <path d={'M240 35H' + (240 + 18 * value('semitones'))} className="factory-trace"/>
          <path d={'M240 72H' + (240 + 18 * value('formant'))} className="factory-trace-alt"/>
          <FactoryPlotHandle controlKey="semitones" x={240 + 18 * value('semitones')} y={35}/>
          <FactoryPlotHandle controlKey="formant" x={240 + 18 * value('formant')} y={72}/>
        </SettingPlot>
        <div className="factory-axis"><span>−12 st</span><span>Unshifted</span><span>+12 st</span></div>
      </SettingDisplay>;
    case 'twin-delay': {
      const window = Math.max(100, Math.ceil(Math.max(value('lMs'), value('rMs')) / 100) * 100);
      return <SettingDisplay title="Stereo tap layout" kind="First repeats · configured" variant="twin-taps" readings={[
        reading('Left tap', 'lMs', 'ms'), reading('Right tap', 'rMs', 'ms'),
        ['Crossfeed L / R', factoryValue(value('lCross'), '%') + ' / ' + factoryValue(value('rCross'), '%')],
      ]}>
        <OffsetLanes left={value('lMs')} right={value('rMs')} bound={window} keys={['lMs','rMs']}/>
        <div className="factory-axis"><span>Dry input</span><span>{factoryValue(window, 'ms')}</span></div>
      </SettingDisplay>;
    }
    case 'platinum-room': {
      const start = value('preDelayMs') / 1000;
      const decay = value('decaySec');
      const domain = Math.max(0.25, start + decay);
      const x0 = start / domain;
      return <SettingDisplay title="Reflection chamber" kind="Decay settings preview" variant="atrium-tail" readings={[
        reading('Pre-delay', 'preDelayMs', 'ms'), reading('Tail decay', 'decaySec', 's'), reading('Early level', 'earlyPct', '%'),
      ]}>
        <SettingPlot label="Illustration of early reflections followed by a decreasing reverb tail">
          <path d="M24 89H456" className="factory-reference"/>
          {[0, .02, .048, .076].map((d, i) => {
            const x = 24 + (x0 + d / domain) * 432;
            return <path key={d} d={'M' + x + ' 89v-' + (34 * value('earlyPct') / 100 * (1 - i * .19))} className="factory-trace-alt"/>;
          })}
          <Polyline y={t => t < x0 ? 89 : 89 - 57 * Math.exp(-6.91 * (t * domain - start) / decay)}/>
          <FactoryPlotHandle controlKey="preDelayMs" x={24+x0*432} y={91} decode={x=>(x-24)*domain*1000/432}/>
        </SettingPlot>
        <div className="factory-axis"><span>Input</span><span>{factoryValue(domain, 's')}</span></div>
      </SettingDisplay>;
    }
    case 'level-comp': {
      const threshold = value('thresholdDb');
      return <SettingDisplay title="Compression transfer" kind="Static settings preview" variant="level-transfer" readings={[
        reading('Threshold', 'thresholdDb', 'dB'), reading('Ratio', 'ratio', ':1'), reading('Makeup', 'makeupDb', 'dB'),
      ]}>
        <SettingPlot label="Illustrative output level versus input level with the set threshold and ratio">
          <path d="M24 92L456 10" className="factory-reference"/>
          <path d={'M' + (24 + (threshold + 60) / 60 * 432) + ' 6V100'} className="factory-reference"/>
          <Polyline y={t => {
            const input = 60 * t - 60;
            const compression = Math.max(0, input - threshold) * (1 - 1 / value('ratio'));
            return 92 - 82 * (t + (value('makeupDb') - compression) * value('mixPct') / 6000);
          }}/>
          <FactoryPlotHandle controlKey="thresholdDb" x={24+(threshold+60)/60*432} y={15} decode={x=>(x-24)*60/432-60}/>
        </SettingPlot>
        <div className="factory-axis"><span>Input −60 dB</span><span>0 dB</span></div>
      </SettingDisplay>;
    }
    case 'vox-level':
      return <SettingDisplay title="Vocal leveling strip" kind="Set points · not a signal meter" variant="vox-strip">
        <SettingBar label="Gate" value={factoryValue(value('gateDb'), 'dB')} fill={(90 + value('gateDb')) / 90}/>
        <SettingBar label="Compression" value={factoryValue(value('thresholdDb'), 'dB')} fill={-value('thresholdDb') / 36}/>
        <SettingBar label="Output" value={signed(value('outputDb'), 'dB')} fill={(36 + value('outputDb')) / 48}/>
      </SettingDisplay>;
    case 'noise-gate': {
      const span = value('attackMs') + value('holdMs') + value('releaseMs');
      const open = 24 + 432 * value('attackMs') / span;
      const release = 24 + 432 * (value('attackMs') + value('holdMs')) / span;
      return <SettingDisplay title="Gate envelope" kind="Timing settings preview" variant="gate-envelope" readings={[
        reading('Attack', 'attackMs', 'ms'), reading('Hold', 'holdMs', 'ms'), reading('Release', 'releaseMs', 'ms'),
      ]}>
        <SettingPlot label="Gate envelope illustration, with attack, hold, and release">
          <path d={'M24 89L' + open + ' 20H' + release + 'L456 89Z'} fill="var(--signal)" opacity=".12"/>
          <path d={'M24 89L' + open + ' 20H' + release + 'L456 89'} className="factory-trace"/>
          <path d={'M' + open + ' 20V94 M' + release + ' 20V94'} className="factory-reference"/>
          <path d={`M${open} 20V9 M${release} 20V65`} className="factory-trace-alt" aria-hidden="true"/>
          <FactoryPlotHandle controlKey="attackMs" x={open} y={12} decode={x=>(x-24)*span/432}/>
          <FactoryPlotHandle controlKey="holdMs" x={release} y={65} decode={x=>(x-open)*span/432}/>
        </SettingPlot>
      </SettingDisplay>;
    }
    case 'distortion':
    case 'overdrive': {
      const isHard = kind === 'distortion';
      const drive = 10 ** (value('driveDb') / 20);
      return <SettingDisplay title={isHard ? 'Hard clip transfer' : 'Soft drive transfer'} kind="Shaper illustration" variant={isHard ? 'hard-clip' : 'soft-drive'} readings={[
        reading('Drive', 'driveDb', 'dB'), reading('Tone low-pass', 'toneHz', 'Hz'), mix(),
      ]}>
        <SettingPlot label={isHard ? 'Illustration of hard clipping versus the linear input' : 'Illustration of rounded soft clipping versus the linear input'}>
          <path d="M24 94L456 12" className="factory-reference"/>
          <Polyline y={t => {
            const x = 2 * t - 1;
            const shaped = isHard ? Math.max(-1, Math.min(1, x * drive)) : Math.tanh(x * drive + .15) - Math.tanh(.15);
            return 53 - 41 * (x + (shaped - x) * value('mixPct') / 100);
          }}/>
          <FactoryPlotHandle controlKey="driveDb" x={240+216/drive} y={12} decode={x=>-20*Math.log10(Math.max(.015,(x-240)/216))}/>
        </SettingPlot>
        <div className="factory-axis"><span>Negative input</span><span>Positive input</span></div>
      </SettingDisplay>;
    }
    case 'air-exciter': {
      const pivot = Math.log(value('toneHz') / 800) / Math.log(12000 / 800);
      return <SettingDisplay title="Air band focus" kind="Tuning settings preview" variant="air-focus" readings={[
        reading('Tune frequency', 'toneHz', 'Hz'), reading('Drive', 'driveDb', 'dB'), reading('AX mix', 'mixPct', '%'),
      ]}>
        <SettingPlot label="Position of the harmonic exciter tune frequency on a logarithmic ruler">
          <rect x={24 + 432 * pivot} width={432 * (1 - pivot)} y="12" height="82" fill="var(--signal)" opacity=".12"/>
          <path d={'M' + (24 + 432 * pivot) + ' 8V98'} className="factory-trace"/>
          <path d="M24 74H456" className="factory-reference"/>
          <FactoryPlotHandle controlKey="toneHz" x={24+pivot*432} y={53} decode={x=>800*15**((x-24)/432)}/>
        </SettingPlot>
        <div className="factory-axis"><span>800 Hz</span><span>12 kHz</span></div>
      </SettingDisplay>;
    }
    case 'double-track':
      return <SettingDisplay title="Double-track voices" kind="Voice settings · relative to dry" variant="double-voices" readings={[
        reading('Left voice', 'lMs', 'ms'), reading('Right voice', 'rMs', 'ms'),
        ['Spread / detune', factoryValue(value('widthPct'), '%') + ' / ±' + factoryValue(value('detune'), 'ct')],
      ]}>
        <OffsetLanes left={value('lMs')} right={value('rMs')} bound={90} keys={['lMs','rMs']}/>
        <div className="factory-axis"><span>Dry voice</span><span>90 ms</span></div>
      </SettingDisplay>;
    case 'pedalboard':
      return <SettingDisplay title="Stomp chain" kind="Signal order · configured" variant="stomp-chain" readings={[
        ['01 Drive', value('driveOn') ? 'Engaged' : 'Off'],
        ['02 Chorus', value('chorusOn') ? 'Engaged' : 'Off'],
        ['03 Echo', value('echoOn') ? 'Engaged' : 'Off'],
      ]}>
        <div className="factory-axis" aria-label="Pedal signal chain">
          {(['Drive','Chorus','Echo'] as const).map(pedal=>{
            const key=pedal.toLowerCase()+'On';
            return <button key={pedal} type="button" className="factory-key" aria-label={pedal+' stage'}
              aria-pressed={!!value(key)} onClick={()=>update(key,value(key)?0:1)}>{pedal}</button>;
          })}
        </div>
      </SettingDisplay>;
    case 'click-synth':
      return <SettingDisplay title="Bar accent grid" kind="Transport click pattern" variant="clock-click" readings={[
        reading('Click pitch', 'pitchHz', 'Hz'), reading('First beat accent', 'accent', 'dB'), reading('Decay', 'decayMs', 'ms'),
      ]}>
        <div className="factory-pulses" aria-label="Beat one is accented">
          {Array.from({length: Math.max(1, Math.min(16, value('bar')))}, (_, n) => <span key={n}>{n + 1}</span>)}
        </div>
      </SettingDisplay>;
    case 'tremolo':
      return <SettingDisplay title="Stereo modulation" kind="One-cycle setting preview" variant="tremolo-phase" readings={[
        reading('Rate', 'rateHz', 'Hz'), reading('Depth', 'depthPct', '%'), reading('R offset', 'phaseDeg', '°'),
      ]}>
        <SettingPlot label="Left and right modulation phase over a single cycle">
          <path d="M24 51H456" className="factory-reference"/>
          <Polyline className="factory-trace-alt" y={t => 51 - 35 * value('depthPct') / 100 * Math.sin(Math.PI * (2*t + value('phaseDeg') / 180))}/>
          <Polyline y={t => 51 - 35 * value('depthPct') / 100 * Math.sin(Math.PI * 2 * t)}/>
          <FactoryPlotHandle controlKey="depthPct" x={132} y={51-35*value('depthPct')/100} axis="y" span={-35}/>
        </SettingPlot>
        <div className="factory-axis"><span>0</span><span>{factoryValue(1000 / value('rateHz'), 'ms / cycle')}</span></div>
      </SettingDisplay>;
    case 'bitcrusher':
      return <SettingDisplay title="Sample-hold staircase" kind="Quantization illustration · not live" variant="grain-staircase" readings={[
        reading('Resolution', 'bits', 'bit'), reading('Hold', 'hold', 'samples'), mix(),
      ]}>
        <SettingPlot label="Illustrative continuous wave and a lower-resolution sample-hold staircase">
          <Polyline className="factory-reference" y={t => 53 - 34 * Math.sin(t * 2 * Math.PI)}/>
          <Polyline y={t => {
            const steps = Math.max(4, 48 / Math.sqrt(value('hold')));
            const levels = Math.min(128, 2 ** Math.max(1, Math.round(value('bits'))));
            const wave = Math.sin(Math.floor(t * steps) / steps * 2 * Math.PI);
            return 53 - 34 * Math.round(wave * levels / 2) / (levels / 2);
          }}/>
        </SettingPlot>
      </SettingDisplay>;
    case 'sample-delay': {
      const window = Math.max(16, Math.ceil(Math.max(value('leftSamples'), value('rightSamples')) / 16) * 16);
      return <SettingDisplay title="Sample offset ruler" kind="Delay settings · whole samples" variant="sample-ruler" readings={[
        reading('L delay', 'leftSamples', 'smp'), reading('R delay', 'rightSamples', 'smp'),
        ['R − L', signed(value('rightSamples') - value('leftSamples'), 'smp')],
      ]}>
        <OffsetLanes left={value('leftSamples')} right={value('rightSamples')} bound={window} keys={['leftSamples','rightSamples']}/>
        <div className="factory-axis"><span>Sample 0</span><span>{factoryValue(window, 'samples')}</span></div>
      </SettingDisplay>;
    }
  }
}

export function StudioRack({ kind, trackId, plugin }: {kind: Kind; trackId: string; plugin: PluginInstance}) {
  const set = useDawStore(s => s.setPluginParam);
  if (kind === 'bpm-counter') return <TempoDisplay trackId={trackId} bypass={plugin.bypass}/>;
  const spec = studioEffects[kind];
  const controls: readonly Control[] = spec.controls;
  const byKey = new Map(controls.map(control => [control[1], control]));
  const value = (key: string) => {
    const initial = byKey.get(key)?.[4] ?? 0;
    const stored = Number(plugin.params[key] ?? initial);
    return Number.isFinite(stored) ? stored : initial;
  };
  const render = ([label, key, min, max, initial, step, unit]: Control) => {
    const current = value(key);
    const update = (next: number) => set(trackId, plugin.id, key, next);
    const display = factoryValue(current, unit);
    if (key.endsWith('On')) return <button key={key} type="button" className="factory-key"
      aria-label={label + ' pedal'} aria-pressed={!!current} onClick={() => update(current ? 0 : 1)}>{current ? 'Engaged' : 'Off'}</button>;
    if (kind === 'vox-level' || (kind === 'noise-gate' && ['thresholdDb','reductionDb'].includes(key))) {
      return <label key={key} className="factory-fader">
        <span>{label}</span>
        <input aria-label={label} aria-valuetext={display} type="range" min={min} max={max} step={step} value={current}
          onChange={e => update(Number(e.target.value))}/>
        <output aria-hidden="true">{display}</output>
      </label>;
    }
    return <RotaryKnob key={key} label={label} size={kind === 'voice-transform' ? 55 : 45}
      min={min} max={max} step={step} bipolar={min < 0} accent={key === 'mixPct' ? 'amber' : 'cyan'}
      value={current} defaultValue={initial} displayValue={display} onChange={update}/>;
  };
  const group = ([title, ...keys]: readonly [string, ...string[]]) => {
    const nodes: ReactNode[] = keys.map(key => {
      const control = byKey.get(key);
      return control ? render(control) : null;
    });
    return <FactoryGroup key={title} className={kind === 'pedalboard' ? 'factory-pedal' : ''} title={title}>{nodes}</FactoryGroup>;
  };
  return <section className="factory-stack">
    <RackPreview kind={kind} value={value} update={(key,next)=>set(trackId,plugin.id,key,next)}/>
    <div className={kind === 'vox-level' ? 'factory-stack' : 'factory-grid'}>{rackGroups[kind].map(group)}</div>
    <p className="factory-comment">{spec.summary}</p>
  </section>;
}
