import { studioEffects, isStudioEffect } from './studioEffects';
import type {
  AudioDeviceSettings,
  DiscoveredExternalPlugin,
  EqBand,
  PluginInstance,
  ReferenceTrackState,
  SourceBeatMetadata,
  StockPluginKind,
  TimelineRegion,
  Track,
} from '../types/daw';
import { generateDeterministicPeaks } from '../utils/dawMath';

export interface StockPluginCatalogEntry {
  kind: StockPluginKind;
  name: string;
  category: 'EQ' | 'Dynamics' | 'Tone' | 'Time & Space' | 'Imaging' | 'Mastering' | 'Pitch';
  summary: string;
}

export const STOCK_PLUGIN_CATALOG: StockPluginCatalogEntry[] = [
  ...Object.entries(studioEffects).map(([kind, spec]) => ({kind: kind as keyof typeof studioEffects,
    name: spec.name, category: spec.category, summary: spec.summary})),
  { kind:'prism-eq', name:'Prism EQ · REQ', category:'EQ', summary:'Six editable frequency bands with draggable nodes' },
  { kind: 'chorus',name:'Orbit Chorus',category:'Time & Space',summary:'Stereo modulated delay for vocal doubling and ensemble width' },
  { kind: 'pitch-shift', name: 'PitchShift · Pitch Shifter', category: 'Pitch', summary: 'Stereo transposition and fine detune' },
  { kind: 'gain', name: 'Gain', category: 'Dynamics', summary: 'Stereo gain trim in decibels' },
  { kind: 'sculpt-eq', name: 'Sculpt EQ · Channel EQ', category: 'EQ', summary: '8-band parametric & dynamic EQ with M/S routing and FFT' },
  { kind: 'linear-eq', name: 'LinearEQ', category: 'Mastering', summary: '8-band mastering EQ with ±3/6/12 dB display scales' },
  { kind: 'glue-comp', name: 'GlueComp · Compressor', category: 'Dynamics', summary: 'VCA / FET / Opto compressor with parallel mix & sidechain' },
  { kind: 'multiband-comp', name: 'MultiBand Comp', category: 'Mastering', summary: '4-band crossover mastering dynamics with per-band solo' },
  { kind: 'warmth', name: 'Warmth', category: 'Tone', summary: 'Analog tape/tube harmonic exciter with auto-gain' },
  { kind: 'de-esser', name: 'De-Esser', category: 'Dynamics', summary: 'Split-band / wideband sibilance control (2–12 kHz)' },
  { kind: 'horizon-reverb', name: 'Horizon Reverb', category: 'Time & Space', summary: 'Algorithmic Room, Plate & Hall stereo reverb' },
  { kind: 'echocraft-delay', name: 'EchoCraft Delay', category: 'Time & Space', summary: 'Tempo-synced Stereo, Ping-Pong & Tape delay' },
  { kind: 'stereofield', name: 'StereoField', category: 'Imaging', summary: 'Multi-band width imager & Bass Mono-Maker' },
  { kind: 'clamp-limiter', name: 'Clamp Limiter', category: 'Mastering', summary: 'Stereo sample-peak limiter with loudness target presets' },
  { kind: 'vocal-tune', name: 'VocalTune · Pitch Correction', category: 'Pitch', summary: 'Real-time pitch correction with scale lock and adjustable correction strength' },
];

export const TRACK_COLOR_PALETTE = [
  '#C9853B', // Warm Ochre
  '#3690A4', // Brushed Teal
  '#3E9272', // Studio Sage
  '#BC4B5B', // Dusty Crimson
  '#6372AD', // Slate Cobalt
  '#A9683D', // Burnished Copper
  '#6C7480', // Brushed Pewter
  '#8467A6', // Smoked Plum
];

function makeDefaultEqBands(mastering = false): EqBand[] {
  if (mastering) {
    return [
      { id: 1, enabled: true, type: 'hp', freq: 26, gain: 0, q: 0.71, slope: 24, routing: 'Stereo', dynamicEnabled: false, dynamicRange: 0 },
      { id: 2, enabled: true, type: 'ls', freq: 72, gain: 0.8, q: 0.7, routing: 'Mid', dynamicEnabled: false, dynamicRange: 0 },
      { id: 3, enabled: true, type: 'bell', freq: 240, gain: -0.9, q: 1.6, routing: 'Stereo', dynamicEnabled: false, dynamicRange: 0 },
      { id: 4, enabled: false, type: 'bell', freq: 620, gain: 0, q: 1.2, routing: 'Stereo', dynamicEnabled: false, dynamicRange: 0 },
      { id: 5, enabled: true, type: 'bell', freq: 1850, gain: 0.6, q: 1.1, routing: 'Mid', dynamicEnabled: false, dynamicRange: 0 },
      { id: 6, enabled: true, type: 'bell', freq: 4400, gain: -0.5, q: 2.4, routing: 'Stereo', dynamicEnabled: false, dynamicRange: 0 },
      { id: 7, enabled: true, type: 'hs', freq: 11500, gain: 1.4, q: 0.65, routing: 'Side', dynamicEnabled: false, dynamicRange: 0 },
      { id: 8, enabled: false, type: 'lp', freq: 19800, gain: 0, q: 0.71, slope: 12, routing: 'Stereo', dynamicEnabled: false, dynamicRange: 0 },
    ];
  }
  return [
    { id: 1, enabled: true, type: 'hp', freq: 88, gain: 0, q: 0.71, slope: 18, routing: 'Stereo', dynamicEnabled: false, dynamicRange: 0 },
    { id: 2, enabled: true, type: 'bell', freq: 195, gain: -2.4, q: 2.1, routing: 'Stereo', dynamicEnabled: true, dynamicRange: -3.0 },
    { id: 3, enabled: true, type: 'bell', freq: 480, gain: -1.6, q: 1.8, routing: 'Mid', dynamicEnabled: false, dynamicRange: 0 },
    { id: 4, enabled: false, type: 'bell', freq: 1100, gain: 0, q: 1.4, routing: 'Stereo', dynamicEnabled: false, dynamicRange: 0 },
    { id: 5, enabled: true, type: 'bell', freq: 2900, gain: 2.1, q: 1.3, routing: 'Mid', dynamicEnabled: false, dynamicRange: 0 },
    { id: 6, enabled: true, type: 'bell', freq: 6200, gain: -1.8, q: 3.6, routing: 'Stereo', dynamicEnabled: true, dynamicRange: -4.0 },
    { id: 7, enabled: true, type: 'hs', freq: 10800, gain: 2.6, q: 0.75, routing: 'Side', dynamicEnabled: false, dynamicRange: 0 },
    { id: 8, enabled: false, type: 'lp', freq: 18500, gain: 0, q: 0.71, slope: 12, routing: 'Stereo', dynamicEnabled: false, dynamicRange: 0 },
  ];
}

export function createStockPlugin(kind: StockPluginKind, idOverride?: string): PluginInstance {
  const id = idOverride ?? `plg_${kind}_${crypto.randomUUID()}`;
  if (isStudioEffect(kind)) {
    const spec = studioEffects[kind];
    return { id, kind, name: spec.name, vendor: 'Monolith DSP', bypass: false, mode: 'Stereo',
      sidechainSourceId: null, params: Object.fromEntries(spec.controls.map(c => [c[1], c[4]])) };
  }
  switch (kind) {
    case 'prism-eq':
      return { ...createStockPlugin('sculpt-eq',id), kind, name:'Prism EQ · REQ',
        eqBands:makeDefaultEqBands().slice(1,7).map((band,index)=>({
          ...band,id:index+1,enabled:true,type:index===0?'ls':index===5?'hs':'bell',
          gain:0,q:1,routing:'Stereo',dynamicEnabled:false,dynamicRange:0,
        })) };
    case 'chorus':
      return {id,kind,name:'Orbit Chorus',vendor:'Monolith DSP',bypass:false,mode:'Stereo',sidechainSourceId:null,params:{rateHz:0.6,depthMs:3,mixPct:38}};
    case 'pitch-shift':
      return {id,kind,name:'PitchShift',vendor:'Monolith DSP',bypass:false,mode:'Stereo',sidechainSourceId:null,params:{semitones:0,cents:0,mixPct:100}};
    case 'gain':
      return { id, kind, name: 'Gain', vendor: 'Monolith DSP', bypass: false, mode: 'Stereo', sidechainSourceId: null, params: { gainDb: 0 } };
    case 'sculpt-eq':
      return {
        id,
        kind,
        name: 'Sculpt EQ',
        vendor: 'Monolith DSP',
        bypass: false,
        mode: 'Stereo',
        sidechainSourceId: null,
        params: { outputDb: 0, scaleDb: 18, analyzerEnabled: true, selectedBand: 2 },
        eqBands: makeDefaultEqBands(false),
      };
    case 'linear-eq':
      return {
        id,
        kind,
        name: 'LinearEQ',
        vendor: 'Monolith DSP',
        bypass: false,
        mode: 'MidSide',
        sidechainSourceId: null,
        params: { outputDb: 0, scaleDb: 6, phaseLatencySamples: 2048, selectedBand: 2 },
        eqBands: makeDefaultEqBands(true),
      };
    case 'glue-comp':
      return {
        id,
        kind,
        name: 'GlueComp',
        vendor: 'Monolith DSP',
        bypass: false,
        mode: 'Stereo',
        sidechainSourceId: null,
        params: {
          circuit: 'VCA',
          thresholdDb: -16,
          ratio: 3.5,
          attackMs: 12,
          releaseMs: 140,
          kneeDb: 3.5,
          mixPct: 85,
          makeupDb: 1.8,
          scHpfHz: 90,
        },
      };
    case 'multiband-comp':
      return {
        id,
        kind,
        name: 'MultiBand Comp',
        vendor: 'Monolith DSP',
        bypass: false,
        mode: 'Stereo',
        sidechainSourceId: null,
        params: {
          xover1Hz: 140,
          xover2Hz: 1100,
          xover3Hz: 5200,
          b1Thresh: -18, b1Ratio: 2.8, b1Gain: 0.8, b1Solo: false,
          b2Thresh: -16, b2Ratio: 2.2, b2Gain: 0.2, b2Solo: false,
          b3Thresh: -19, b3Ratio: 2.6, b3Gain: 0.5, b3Solo: false,
          b4Thresh: -21, b4Ratio: 3.0, b4Gain: 1.0, b4Solo: false,
        },
      };
    case 'warmth':
      return {
        id,
        kind,
        name: 'Warmth',
        vendor: 'Monolith DSP',
        bypass: false,
        mode: 'MidSide',
        sidechainSourceId: null,
        params: { circuit: 'Tape', drivePct: 28, bias: 0.12, harmonics: 'Even+Odd', mixPct: 42, autoGain: true },
      };
    case 'de-esser':
      return {
        id,
        kind,
        name: 'De-Esser',
        vendor: 'Monolith DSP',
        bypass: false,
        mode: 'Stereo',
        sidechainSourceId: null,
        params: { freqHz: 6850, thresholdDb: -24, rangeDb: -7.5, topology: 'Split-Band', listen: false },
      };
    case 'horizon-reverb':
      return {
        id,
        kind,
        name: 'Horizon Reverb',
        vendor: 'Monolith DSP',
        bypass: false,
        mode: 'Stereo',
        sidechainSourceId: null,
        params: { algorithm: 'Plate', preDelayMs: 24, decaySec: 2.15, dampingHz: 6400, widthPct: 118, mixPct: 100 },
      };
    case 'echocraft-delay':
      return {
        id,
        kind,
        name: 'EchoCraft Delay',
        vendor: 'Monolith DSP',
        bypass: false,
        mode: 'Stereo',
        sidechainSourceId: null,
        params: { style: 'Ping-Pong', syncDiv: '1/8D', feedbackPct: 36, highCutHz: 4800, lowCutHz: 240, mixPct: 32 },
      };
    case 'stereofield':
      return {
        id,
        kind,
        name: 'StereoField',
        vendor: 'Monolith DSP',
        bypass: false,
        mode: 'MidSide',
        sidechainSourceId: null,
        params: { lowWidthPct: 0, midWidthPct: 106, highWidthPct: 124, bassMonoHz: 125, haasMs: 0.4, phaseSafe: true },
      };
    case 'clamp-limiter':
      return {
        id,
        kind,
        name: 'Clamp Limiter',
        vendor: 'Monolith DSP',
        bypass: false,
        mode: 'Stereo',
        sidechainSourceId: null,
        params: { driveDb: 4.2, ceilingDbtp: -1.0, lookaheadMs: 1.5, releaseMs: 65, oversampling: '4x', targetPreset: 'spotify' },
      };
    case 'vocal-tune':
      return {
        id,
        kind,
        name: 'VocalTune',
        vendor: 'Monolith DSP',
        bypass: false,
        mode: 'Stereo',
        sidechainSourceId: null,
        params: { root: 'F', scale: 'Minor', retuneSpeedMs: 14, humanizePct: 32, amountPct: 100, mixPct: 100 },
      };
  }
}


export interface SynthPatchInfo {
  kind: import('../types/daw').SynthPatch;
  label: string;
  category: string;
}

export const SYNTH_PATCH_CATALOG: SynthPatchInfo[] = [
  { kind: 'analog-pad', label: 'Analog Pad', category: 'Poly Synth' },
  { kind: 'sub-808', label: 'Sub 808 Bass', category: 'Bass / 808' },
  { kind: 'glass-keys', label: 'Glass Keys', category: 'FM Keys' },
  { kind: 'poly-pluck', label: 'Poly Pluck', category: 'Synth Pluck' },
  { kind: 'studio-kit', label: 'Studio Drum Kit', category: 'Drums' },
];

export const DEFAULT_SOURCE_BEATS: SourceBeatMetadata[] = [];

export const DEFAULT_REFERENCE_TRACK: ReferenceTrackState = {
  loaded: false,
  name: '',
  filePath: '',
  integratedLufs: -14.0,
  mixIntegratedLufs: -14.0,
  autoLoudnessMatch: true,
  activeB: false,
  gainOffsetDb: 0,
};

export const DEFAULT_AUDIO_SETTINGS: AudioDeviceSettings = {
  driver: 'WASAPI',
  outputDevice: '',
  inputDevice: 'Default System Input',
  availableOutputs: [],
  availableInputs: [],
  streamActive: false,
  sampleRate: 48000,
  bitDepth: 24,
  bufferSize: 256,
  directMonitoring: true,
  punchInEnabled: false,
  midiInputs: [],
};

export const DEFAULT_EXTERNAL_PLUGINS: DiscoveredExternalPlugin[] = [];

export function createInitialTracks(): Track[] {
  return [
    {
      id: 'trk_drums',
      index: 0,
      name: 'Studio Drum Kit',
      kind: 'midi',
      color: '#C9853B',
      inputSource: 'All MIDI Inputs',
      outputBusId: 'master',
      trimDb: 0,
      faderDb: -1.5,
      pan: 0,
      mute: false,
      solo: false,
      soloSafe: false,
      recordArm: true,
      inputMonitor: false,
      phaseInvert: false,
      groupId: null,
      synthPatch: 'studio-kit',
      automationMode: 'Read',
      automationLanes: [],
      showAutomation: false,
      inserts: [createStockPlugin('sculpt-eq', 'plg_dk_eq'), createStockPlugin('glue-comp', 'plg_dk_comp')],
      sends: [],
      heightPx: 86,
    },
    {
      id: 'trk_808',
      index: 1,
      name: 'Sub 808 Bass',
      kind: 'midi',
      color: '#BC4B5B',
      inputSource: 'All MIDI Inputs',
      outputBusId: 'master',
      trimDb: 0,
      faderDb: -3.5,
      pan: 0,
      mute: false,
      solo: false,
      soloSafe: false,
      recordArm: false,
      inputMonitor: false,
      phaseInvert: false,
      groupId: null,
      synthPatch: 'sub-808',
      automationMode: 'Read',
      automationLanes: [],
      showAutomation: false,
      inserts: [createStockPlugin('warmth', 'plg_sub_warmth')],
      sends: [],
      heightPx: 86,
    },
    {
      id: 'trk_pad',
      index: 2,
      name: 'Analog Pad — Fm',
      kind: 'midi',
      color: '#6372AD',
      inputSource: 'All MIDI Inputs',
      outputBusId: 'master',
      trimDb: 0,
      faderDb: -7.5,
      pan: 0,
      mute: false,
      solo: false,
      soloSafe: false,
      recordArm: false,
      inputMonitor: false,
      phaseInvert: false,
      groupId: null,
      synthPatch: 'analog-pad',
      automationMode: 'Read',
      automationLanes: [],
      showAutomation: false,
      inserts: [createStockPlugin('sculpt-eq', 'plg_pad_eq')],
      sends: [{ id: 'snd_pad_fx', targetBusId: 'aux_fx', levelDb: -10, preFader: false, enabled: true }],
      heightPx: 86,
    },
    {
      id: 'trk_vox',
      index: 3,
      name: 'Lead Vocal',
      kind: 'audio',
      color: '#38B2C4',
      inputSource: 'System Mic In (1-2)',
      outputBusId: 'master',
      trimDb: 0,
      faderDb: 0,
      pan: 0,
      mute: false,
      solo: false,
      soloSafe: false,
      recordArm: false,
      inputMonitor: false,
      phaseInvert: false,
      groupId: null,
      synthPatch: 'analog-pad',
      automationMode: 'Read',
      automationLanes: [
        {
          param: 'volume',
          visible: true,
          points: [
            { id: 'ap_v1', beat: 0, value: 0.72 },
            { id: 'ap_v2', beat: 16, value: 0.72 },
          ],
        },
      ],
      showAutomation: false,
      inserts: [
        createStockPlugin('sculpt-eq', 'plg_vox_eq'),
        createStockPlugin('de-esser', 'plg_vox_deess'),
        createStockPlugin('glue-comp', 'plg_vox_comp'),
      ],
      sends: [{ id: 'snd_vox_fx', targetBusId: 'aux_fx', levelDb: -12, preFader: false, enabled: true }],
      heightPx: 92,
    },
    {
      id: 'aux_fx',
      index: 4,
      name: 'FX Space Bus',
      kind: 'aux',
      color: '#8093B5',
      inputSource: 'Bus 1-2',
      outputBusId: 'master',
      trimDb: 0,
      faderDb: -4.0,
      pan: 0,
      mute: false,
      solo: false,
      soloSafe: true,
      recordArm: false,
      inputMonitor: false,
      phaseInvert: false,
      groupId: null,
      synthPatch: 'analog-pad',
      automationMode: 'Off',
      automationLanes: [],
      showAutomation: false,
      inserts: [
        createStockPlugin('horizon-reverb', 'plg_fx_verb'),
        createStockPlugin('echocraft-delay', 'plg_fx_delay'),
      ],
      sends: [],
      heightPx: 72,
    },
    {
      id: 'master',
      index: 5,
      name: 'Stereo Out',
      kind: 'master',
      color: '#E59A3C',
      inputSource: 'Mix Sum',
      outputBusId: 'hw_out',
      trimDb: 0,
      faderDb: 0,
      pan: 0,
      mute: false,
      solo: false,
      soloSafe: true,
      recordArm: false,
      inputMonitor: false,
      phaseInvert: false,
      groupId: null,
      synthPatch: 'analog-pad',
      automationMode: 'Read',
      automationLanes: [],
      showAutomation: false,
      inserts: [
        createStockPlugin('linear-eq', 'plg_m_lineq'),
        createStockPlugin('multiband-comp', 'plg_m_mb'),
        createStockPlugin('warmth', 'plg_m_warmth'),
        createStockPlugin('stereofield', 'plg_m_stereo'),
        createStockPlugin('clamp-limiter', 'plg_m_limiter'),
      ],
      sends: [],
      heightPx: 72,
    },
  ];
}

export function createEmptyStudioTracks(): Track[] {
  return [
    {
      id: 'trk_aud_1',
      index: 0,
      name: 'Audio 1',
      kind: 'audio',
      color: '#C9853B',
      inputSource: 'Audio input',
      outputBusId: 'master',
      trimDb: 0,
      faderDb: 0,
      pan: 0,
      mute: false,
      solo: false,
      soloSafe: false,
      recordArm: true,
      inputMonitor: false,
      phaseInvert: false,
      groupId: null,
      synthPatch: 'analog-pad',
      automationMode: 'Read',
      automationLanes: [],
      showAutomation: false,
      inserts: [createStockPlugin('sculpt-eq', 'plg_aud_eq')],
      sends: [],
      heightPx: 88,
    },
    {
      id: 'trk_midi_1',
      index: 1,
      name: 'Glass Keys',
      kind: 'midi',
      color: '#3690A4',
      inputSource: 'All MIDI Inputs',
      outputBusId: 'master',
      trimDb: 0,
      faderDb: -4,
      pan: 0,
      mute: false,
      solo: false,
      soloSafe: false,
      recordArm: false,
      inputMonitor: false,
      phaseInvert: false,
      groupId: null,
      synthPatch: 'glass-keys',
      automationMode: 'Read',
      automationLanes: [],
      showAutomation: false,
      inserts: [],
      sends: [],
      heightPx: 88,
    },
    {
      id: 'master',
      index: 2,
      name: 'Stereo Out',
      kind: 'master',
      color: '#E59A3C',
      inputSource: 'Mix Sum',
      outputBusId: 'hw_out',
      trimDb: 0,
      faderDb: 0,
      pan: 0,
      mute: false,
      solo: false,
      soloSafe: true,
      recordArm: false,
      inputMonitor: false,
      phaseInvert: false,
      groupId: null,
      synthPatch: 'analog-pad',
      automationMode: 'Read',
      automationLanes: [],
      showAutomation: false,
      inserts: [
        createStockPlugin('linear-eq', 'plg_m_lineq'),
        createStockPlugin('multiband-comp', 'plg_m_mb'),
        createStockPlugin('warmth', 'plg_m_warmth'),
        createStockPlugin('stereofield', 'plg_m_stereo'),
        createStockPlugin('clamp-limiter', 'plg_m_limiter'),
      ],
      sends: [],
      heightPx: 72,
    },
  ];
}

export function createInitialRegions(): TimelineRegion[] {
  const mkDrums = (prefix: string) => [
    { id: `${prefix}_k1`, pitch: 36, startBeat: 0, durationBeats: 0.25, velocity: 112 },
    { id: `${prefix}_h1`, pitch: 42, startBeat: 0, durationBeats: 0.2, velocity: 84 },
    { id: `${prefix}_h2`, pitch: 42, startBeat: 0.5, durationBeats: 0.2, velocity: 68 },
    { id: `${prefix}_h3`, pitch: 42, startBeat: 1.0, durationBeats: 0.2, velocity: 82 },
    { id: `${prefix}_h4`, pitch: 42, startBeat: 1.5, durationBeats: 0.2, velocity: 72 },
    { id: `${prefix}_s1`, pitch: 38, startBeat: 2.0, durationBeats: 0.3, velocity: 108 },
    { id: `${prefix}_c1`, pitch: 39, startBeat: 2.0, durationBeats: 0.25, velocity: 88 },
    { id: `${prefix}_h5`, pitch: 42, startBeat: 2.0, durationBeats: 0.2, velocity: 86 },
    { id: `${prefix}_h6`, pitch: 42, startBeat: 2.5, durationBeats: 0.2, velocity: 70 },
    { id: `${prefix}_k2`, pitch: 36, startBeat: 3.0, durationBeats: 0.25, velocity: 100 },
    { id: `${prefix}_h7`, pitch: 42, startBeat: 3.0, durationBeats: 0.2, velocity: 84 },
    { id: `${prefix}_k3`, pitch: 36, startBeat: 3.5, durationBeats: 0.25, velocity: 96 },
    { id: `${prefix}_h8`, pitch: 42, startBeat: 3.5, durationBeats: 0.2, velocity: 74 },
    { id: `${prefix}_h9`, pitch: 42, startBeat: 4.0, durationBeats: 0.2, velocity: 86 },
    { id: `${prefix}_h10`, pitch: 42, startBeat: 4.5, durationBeats: 0.2, velocity: 68 },
    { id: `${prefix}_k4`, pitch: 36, startBeat: 5.0, durationBeats: 0.25, velocity: 106 },
    { id: `${prefix}_h11`, pitch: 42, startBeat: 5.0, durationBeats: 0.2, velocity: 84 },
    { id: `${prefix}_oh1`, pitch: 46, startBeat: 5.5, durationBeats: 0.45, velocity: 80 },
    { id: `${prefix}_s2`, pitch: 38, startBeat: 6.0, durationBeats: 0.3, velocity: 112 },
    { id: `${prefix}_c2`, pitch: 39, startBeat: 6.0, durationBeats: 0.25, velocity: 92 },
    { id: `${prefix}_h12`, pitch: 42, startBeat: 6.5, durationBeats: 0.2, velocity: 72 },
    { id: `${prefix}_h13`, pitch: 42, startBeat: 7.0, durationBeats: 0.2, velocity: 86 },
    { id: `${prefix}_h14`, pitch: 42, startBeat: 7.5, durationBeats: 0.15, velocity: 78 },
    { id: `${prefix}_h15`, pitch: 42, startBeat: 7.75, durationBeats: 0.15, velocity: 64 },
  ];

  return [
    {
      id: 'reg_drums_1',
      trackId: 'trk_drums',
      name: 'Main Groove (A)',
      kind: 'midi',
      startBeat: 0,
      durationBeats: 8,
      offsetBeats: 0,
      clipGainDb: 0,
      fadeInBeats: 0,
      fadeOutBeats: 0,
      fadeInCurve: 0,
      fadeOutCurve: 0,
      crossfadeOutBeats: 0,
      color: '#C9853B',
      muted: false,
      midiNotes: mkDrums('d1'),
    },
    {
      id: 'reg_drums_2',
      trackId: 'trk_drums',
      name: 'Main Groove (B)',
      kind: 'midi',
      startBeat: 8,
      durationBeats: 8,
      offsetBeats: 0,
      clipGainDb: 0,
      fadeInBeats: 0,
      fadeOutBeats: 0,
      fadeInCurve: 0,
      fadeOutCurve: 0,
      crossfadeOutBeats: 0,
      color: '#C9853B',
      muted: false,
      midiNotes: mkDrums('d2'),
    },
    {
      id: 'reg_808_1',
      trackId: 'trk_808',
      name: 'Sub 808 — Fm',
      kind: 'midi',
      startBeat: 0,
      durationBeats: 16,
      offsetBeats: 0,
      clipGainDb: 0,
      fadeInBeats: 0,
      fadeOutBeats: 0,
      fadeInCurve: 0,
      fadeOutCurve: 0,
      crossfadeOutBeats: 0,
      color: '#BC4B5B',
      muted: false,
      midiNotes: [
        { id: 'b1', pitch: 41, startBeat: 0, durationBeats: 2.5, velocity: 112 },
        { id: 'b2', pitch: 41, startBeat: 3.0, durationBeats: 0.9, velocity: 102 },
        { id: 'b3', pitch: 37, startBeat: 4.0, durationBeats: 3.5, velocity: 108 },
        { id: 'b4', pitch: 39, startBeat: 8.0, durationBeats: 2.75, velocity: 108 },
        { id: 'b5', pitch: 39, startBeat: 11.0, durationBeats: 0.9, velocity: 98 },
        { id: 'b6', pitch: 36, startBeat: 12.0, durationBeats: 3.5, velocity: 106 },
      ],
    },
    {
      id: 'reg_pad_1',
      trackId: 'trk_pad',
      name: 'Fm7 Chord Bed',
      kind: 'midi',
      startBeat: 0,
      durationBeats: 16,
      offsetBeats: 0,
      clipGainDb: 0,
      fadeInBeats: 0,
      fadeOutBeats: 0,
      fadeInCurve: 0,
      fadeOutCurve: 0,
      crossfadeOutBeats: 0,
      color: '#6372AD',
      muted: false,
      midiNotes: [
        { id: 'p1', pitch: 53, startBeat: 0, durationBeats: 3.8, velocity: 82 },
        { id: 'p2', pitch: 60, startBeat: 0, durationBeats: 3.8, velocity: 78 },
        { id: 'p3', pitch: 63, startBeat: 0, durationBeats: 3.8, velocity: 76 },
        { id: 'p4', pitch: 49, startBeat: 4, durationBeats: 3.8, velocity: 80 },
        { id: 'p5', pitch: 56, startBeat: 4, durationBeats: 3.8, velocity: 76 },
        { id: 'p6', pitch: 60, startBeat: 4, durationBeats: 3.8, velocity: 74 },
        { id: 'p7', pitch: 51, startBeat: 8, durationBeats: 3.8, velocity: 80 },
        { id: 'p8', pitch: 58, startBeat: 8, durationBeats: 3.8, velocity: 76 },
        { id: 'p9', pitch: 63, startBeat: 8, durationBeats: 3.8, velocity: 74 },
        { id: 'p10', pitch: 48, startBeat: 12, durationBeats: 3.8, velocity: 78 },
        { id: 'p11', pitch: 55, startBeat: 12, durationBeats: 3.8, velocity: 74 },
        { id: 'p12', pitch: 63, startBeat: 12, durationBeats: 3.8, velocity: 72 },
      ],
    },
  ];
}
