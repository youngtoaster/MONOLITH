import type { StockPluginKind } from '../types/daw';

export interface PhoneFxPreset {
  id: string;
  name: string;
  summary: string;
  kinds: StockPluginKind[];
}

/** One-tap chains built from MONOLITH stock processors. */
export const PHONE_FX_PRESETS: PhoneFxPreset[] = [
  {
    id: 'warm-vocal',
    name: 'Warm vocal',
    summary: 'Adds tape warmth, tames harsh S sounds, then gently compresses.',
    kinds: ['warmth', 'de-esser', 'glue-comp'],
  },
  {
    id: 'tune',
    name: 'VocalTune',
    summary: 'Snaps the vocal toward the song key with MONOLITH pitch correction.',
    kinds: ['vocal-tune'],
  },
  {
    id: 'space',
    name: 'Horizon space',
    summary: 'Places the track in a stereo room with Horizon Reverb.',
    kinds: ['horizon-reverb'],
  },
  {
    id: 'echo',
    name: 'EchoCraft delay',
    summary: 'Adds tempo-aware repeats with EchoCraft Delay.',
    kinds: ['echocraft-delay'],
  },
  {
    id: 'clean-mix',
    name: 'Clean and loud',
    summary: 'Shapes tone, controls peaks, and keeps the mix under a limiter.',
    kinds: ['sculpt-eq', 'glue-comp', 'clamp-limiter'],
  },
];

export function phoneFxPreset(id: string): PhoneFxPreset | undefined {
  return PHONE_FX_PRESETS.find(preset => preset.id === id);
}
