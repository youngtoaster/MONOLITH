import type { StockPluginKind } from '../types/daw';

export interface PhoneFxPreset {
  id: string;
  name: string;
  summary: string;
  accent: string;
  kinds: StockPluginKind[];
}

/** One-tap chains built from MONOLITH stock processors. */
export const PHONE_FX_PRESETS: PhoneFxPreset[] = [
  {
    id: 'warm-vocal',
    name: 'Warmth',
    summary: 'Tape warmth, de-essing, and gentle compression for a vocal that sits in the mix.',
    accent: '#e59a3c',
    kinds: ['warmth', 'de-esser', 'glue-comp'],
  },
  {
    id: 'tune',
    name: 'VocalTune',
    summary: 'Snaps the vocal toward the song key with MONOLITH pitch correction.',
    accent: '#69cddc',
    kinds: ['vocal-tune'],
  },
  {
    id: 'space',
    name: 'Horizon Reverb',
    summary: 'Places the track in a stereo room with Horizon Reverb.',
    accent: '#8b9cff',
    kinds: ['horizon-reverb'],
  },
  {
    id: 'echo',
    name: 'EchoCraft Delay',
    summary: 'Adds tempo-aware repeats with EchoCraft Delay.',
    accent: '#52d19a',
    kinds: ['echocraft-delay'],
  },
  {
    id: 'clean-mix',
    name: 'Clean and loud',
    summary: 'Shapes tone, controls peaks, and keeps the mix under a limiter.',
    accent: '#f2b15b',
    kinds: ['sculpt-eq', 'glue-comp', 'clamp-limiter'],
  },
];

export function phoneFxPreset(id: string): PhoneFxPreset | undefined {
  return PHONE_FX_PRESETS.find(preset => preset.id === id);
}
