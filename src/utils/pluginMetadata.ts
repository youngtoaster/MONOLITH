import { STOCK_PLUGIN_CATALOG } from '../data/defaultSession';
import type { PluginInstance, StockPluginKind } from '../types/daw';

export type PluginFamilyId = 'analysis' | 'dynamics' | 'spectrum' | 'space' | 'pitch' | 'tone' | 'image' | 'external';

export const FAMILY_ACCENT_COLOR: Record<PluginFamilyId, string> = {
  analysis: '#D5EE9A',
  dynamics: '#FFA788',
  spectrum: '#69CDDC',
  space: '#83DDEB',
  pitch: '#C9B2FF',
  tone: '#F2B15B',
  image: '#9DBFFF',
  external: '#E59A3C',
};

const KIND_FAMILY: Record<StockPluginKind, Exclude<PluginFamilyId, 'external'>> = {
  'bpm-counter': 'analysis',
  'click-synth': 'analysis',
  gain: 'dynamics',
  'glue-comp': 'dynamics',
  'multiband-comp': 'dynamics',
  'de-esser': 'dynamics',
  'clamp-limiter': 'dynamics',
  'level-comp': 'dynamics',
  'vox-level': 'dynamics',
  'noise-gate': 'dynamics',
  'prism-eq': 'spectrum',
  'sculpt-eq': 'spectrum',
  'linear-eq': 'spectrum',
  'horizon-reverb': 'space',
  'echocraft-delay': 'space',
  chorus: 'space',
  'twin-delay': 'space',
  'platinum-room': 'space',
  tremolo: 'space',
  'sample-delay': 'space',
  'pitch-shift': 'pitch',
  'vocal-tune': 'pitch',
  'voice-transform': 'pitch',
  warmth: 'tone',
  distortion: 'tone',
  overdrive: 'tone',
  'air-exciter': 'tone',
  pedalboard: 'tone',
  bitcrusher: 'tone',
  stereofield: 'image',
  'double-track': 'image',
};

export function pluginFamily(pluginOrKind: PluginInstance | StockPluginKind): PluginFamilyId {
  if (typeof pluginOrKind === 'string') {
    return KIND_FAMILY[pluginOrKind] ?? 'spectrum';
  }
  if (pluginOrKind.kind === 'external') return 'external';
  return KIND_FAMILY[pluginOrKind.kind] ?? 'spectrum';
}

export function pluginAccentColor(pluginOrKind: PluginInstance | StockPluginKind): string {
  return FAMILY_ACCENT_COLOR[pluginFamily(pluginOrKind)];
}

export function stockCategoryCounts(): Array<{ category: string; count: number }> {
  const counts = new Map<string, number>();
  for (const item of STOCK_PLUGIN_CATALOG) {
    counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
  }
  return Array.from(counts.entries()).map(([category, count]) => ({ category, count }));
}

export function clonePluginForInsert(
  plugin: PluginInstance,
  freshId: string,
): PluginInstance {
  return {
    ...plugin,
    id: freshId,
    params: { ...plugin.params },
    eqBands: plugin.eqBands ? plugin.eqBands.map((b) => ({ ...b })) : undefined,
    externalParams: plugin.externalParams ? { ...plugin.externalParams } : undefined,
  };
}
