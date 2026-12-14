export const studioEffects = {
  'bpm-counter': {
    name: 'Pulse · BPM Counter', category: 'Mastering', summary: 'Measure tempo from audio transients.',
    controls: [
    ],
  },
  'voice-transform': {
    name: 'Contour · Vocal Transformer', category: 'Pitch', summary: 'Transpose the voice and shift its resonant color.',
    controls: [
      ["Pitch", "semitones", -12, 12, 0, 1, "st"],
      ["Formant", "formant", -12, 12, 2, 0.1, "st"],
      ["Mix", "mixPct", 0, 100, 100, 1, "%"],
    ],
  },
  'twin-delay': {
    name: 'Twin · Stereo Delay', category: 'Time & Space', summary: 'Set independent repeats and send echoes across the stereo field.',
    controls: [
      ["Time L", "lMs", 1, 2000, 250, 1, "ms"],
      ["Feedback L", "lFeedback", 0, 95, 32, 1, "%"],
      ["Crossfeed L", "lCross", 0, 95, 10, 1, "%"],
      ["Mix L", "lMix", 0, 100, 30, 1, "%"],
      ["Time R", "rMs", 1, 2000, 375, 1, "ms"],
      ["Feedback R", "rFeedback", 0, 95, 32, 1, "%"],
      ["Crossfeed R", "rCross", 0, 95, 10, 1, "%"],
      ["Mix R", "rMix", 0, 100, 30, 1, "%"],
    ],
  },
  'platinum-room': {
    name: 'Atrium · PlatinumVerb', category: 'Time & Space', summary: 'Balance early room reflections against the diffuse tail.',
    controls: [
      ["Pre-delay", "preDelayMs", 0, 150, 18, 1, "ms"],
      ["Reflections", "earlyPct", 0, 100, 28, 1, "%"],
      ["Decay", "decaySec", 0.2, 10, 2.2, 0.05, "s"],
      ["Damping", "dampingHz", 800, 16000, 6000, 100, "Hz"],
      ["Width", "widthPct", 0, 180, 110, 1, "%"],
      ["Mix", "mixPct", 0, 100, 32, 1, "%"],
    ],
  },
  'level-comp': {
    name: 'Level · RComp', category: 'Dynamics', summary: 'Stereo-linked compressor with variable attack and recovery.',
    controls: [
      ["Threshold", "thresholdDb", -48, 0, -18, 1, "dB"],
      ["Ratio", "ratio", 1, 20, 3, 0.1, ":1"],
      ["Attack", "attackMs", 0.1, 100, 3, 0.1, "ms"],
      ["Release", "releaseMs", 5, 1000, 120, 5, "ms"],
      ["Makeup", "makeupDb", -12, 24, 3, 0.5, "dB"],
      ["Mix", "mixPct", 0, 100, 100, 1, "%"],
    ],
  },
  'vox-level': {
    name: 'Vox Level · Renaissance Vox', category: 'Dynamics', summary: 'Gate quiet passages and level the vocal with automatic makeup.',
    controls: [
      ["Gate", "gateDb", -90, 0, -60, 1, "dB"],
      ["Compression", "thresholdDb", -36, 0, -12, 0.5, "dB"],
      ["Output", "outputDb", -36, 12, 0, 0.5, "dB"],
    ],
  },
  'noise-gate': {
    name: 'Latch · Noise Gate', category: 'Dynamics', summary: 'Set the opening threshold and shape the closing envelope.',
    controls: [
      ["Threshold", "thresholdDb", -80, 0, -45, 1, "dB"],
      ["Reduction", "reductionDb", -96, 0, -80, 1, "dB"],
      ["Attack", "attackMs", 0.1, 100, 3, 0.1, "ms"],
      ["Hold", "holdMs", 0, 500, 50, 1, "ms"],
      ["Release", "releaseMs", 5, 1000, 120, 5, "ms"],
      ["Hysteresis", "hysteresisDb", 0, 24, 4, 0.5, "dB"],
    ],
  },
  'distortion': {
    name: 'Edge · Distortion', category: 'Tone', summary: 'Shape clipped harmonics with a low-pass tone filter.',
    controls: [
      ["Drive", "driveDb", 0, 36, 12, 0.5, "dB"],
      ["Tone", "toneHz", 100, 18000, 5500, 50, "Hz"],
      ["Output", "outputDb", -36, 12, 0, 0.5, "dB"],
      ["Mix", "mixPct", 0, 100, 100, 1, "%"],
    ],
  },
  'overdrive': {
    name: 'Ember · Overdrive', category: 'Tone', summary: 'Shape clipped harmonics with a low-pass tone filter.',
    controls: [
      ["Drive", "driveDb", 0, 36, 12, 0.5, "dB"],
      ["Tone", "toneHz", 100, 18000, 5500, 50, "Hz"],
      ["Output", "outputDb", -36, 12, 0, 0.5, "dB"],
      ["Mix", "mixPct", 0, 100, 100, 1, "%"],
    ],
  },
  'air-exciter': {
    name: 'Air · Aphex AX', category: 'Tone', summary: 'Blend upper harmonics with the direct signal.',
    controls: [
      ["Tune", "toneHz", 800, 12000, 3200, 50, "Hz"],
      ["Drive", "driveDb", 0, 36, 12, 0.5, "dB"],
      ["AX mix", "mixPct", 0, 100, 25, 1, "%"],
      ["Output", "outputDb", -36, 12, 0, 0.5, "dB"],
    ],
  },
  'double-track': {
    name: 'Mirror · Doubler', category: 'Imaging', summary: 'Layer two delayed voices with opposing detune.',
    controls: [
      ["Delay L", "lMs", 1, 90, 14, 0.5, "ms"],
      ["Delay R", "rMs", 1, 90, 22, 0.5, "ms"],
      ["Detune", "detune", 0, 50, 8, 0.5, "ct"],
      ["Width", "widthPct", 0, 100, 95, 1, "%"],
      ["Mix", "mixPct", 0, 100, 40, 1, "%"],
    ],
  },
  'pedalboard': {
    name: 'Rail · Pedalboard', category: 'Tone', summary: 'Switch the drive, chorus and echo pedals independently.',
    controls: [
      ["Drive", "driveOn", 0, 1, 1, 1, ""],
      ["Drive", "driveDb", 0, 36, 12, 0.5, "dB"],
      ["Chorus", "chorusOn", 0, 1, 1, 1, ""],
      ["Depth", "depthMs", 0, 8, 3, 0.1, "ms"],
      ["Echo", "echoOn", 0, 1, 1, 1, ""],
      ["Time", "echoMs", 30, 900, 340, 1, "ms"],
    ],
  },
  'click-synth': {
    name: 'Tick · Klopfgeist', category: 'Tone', summary: 'A transport-synced click with an accented downbeat.',
    controls: [
      ["Pitch", "pitchHz", 200, 4000, 1100, 10, "Hz"],
      ["Decay", "decayMs", 5, 250, 35, 1, "ms"],
      ["Accent", "accent", 0, 12, 5, 0.5, "dB"],
      ["Beats / bar", "bar", 1, 16, 4, 1, ""],
      ["Level", "levelDb", -60, -6, -24, 1, "dB"],
    ],
  },
  tremolo: {
    name: 'Pulse Tremolo', category: 'Time & Space', summary: 'Modulates level with independent stereo phase.',
    controls: [['Rate','rateHz',0.1,20,4,0.1,'Hz'],['Depth','depthPct',0,100,70,1,'%'],['Stereo phase','phaseDeg',0,180,0,1,'°']],
  },
  bitcrusher: {
    name: 'Grain Crusher', category: 'Tone', summary: 'Quantizes sample resolution and holds samples to reduce the playback bandwidth.',
    controls: [['Resolution','bits',1,24,8,1,'bit'],['Downsample','hold',1,64,4,1,'×'],['Mix','mixPct',0,100,100,1,'%']],
  },
  'sample-delay': {
    name: 'Sample Offset · Sample Delay', category: 'Time & Space', summary: 'Delays left and right channels independently in whole samples.',
    controls: [['Left','leftSamples',0,8192,0,1,'smp'],['Right','rightSamples',0,8192,16,1,'smp']],
  },
} as const;

export function isStudioEffect(kind: string): kind is keyof typeof studioEffects {
  return Object.prototype.hasOwnProperty.call(studioEffects, kind);
}
