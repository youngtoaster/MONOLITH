export const studioEffects = {
  tremolo: {
    name: 'Pulse Tremolo', category: 'Time & Space', summary: 'Modulates level with independent stereo phase.',
    controls: [['Rate','rateHz',0.1,20,4,0.1,'Hz'],['Depth','depthPct',0,100,70,1,'%'],['Stereo phase','phaseDeg',0,180,0,1,'°']],
  },
  bitcrusher: {
    name: 'Grain Crusher', category: 'Tone', summary: 'Quantizes sample resolution and holds samples to reduce the playback bandwidth.',
    controls: [['Resolution','bits',1,24,8,1,'bit'],['Downsample','hold',1,64,4,1,'×'],['Mix','mixPct',0,100,100,1,'%']],
  },
  'sample-delay': {
    name: 'Sample Offset', category: 'Time & Space', summary: 'Delays left and right channels independently in whole samples.',
    controls: [['Left','leftSamples',0,8192,0,1,'smp'],['Right','rightSamples',0,8192,16,1,'smp']],
  },
} as const;

export function isStudioEffect(kind: string): kind is keyof typeof studioEffects {
  return Object.prototype.hasOwnProperty.call(studioEffects, kind);
}
