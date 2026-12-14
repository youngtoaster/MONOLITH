import { flWrapperNativeState, readFlWrapperPlugin } from './flFormat';
import { createStockPlugin, STOCK_PLUGIN_CATALOG } from '../data/defaultSession';
import type { DiscoveredExternalPlugin, LogicInsertSource, PluginInstance, Track } from '../types/daw';

const flKeys = new WeakMap<LogicInsertSource, string | null>();
function flPluginKey(source: LogicInsertSource) {
  if (!flKeys.has(source)) {
    const plugin = readFlWrapperPlugin(source.Raw);
    flKeys.set(source, plugin ? JSON.stringify(['FL Studio', plugin.format, plugin.uid]) : null);
  }
  return flKeys.get(source);
}

const normalized = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const logicEffects: Record<string, string> = {
  gain: 'gain', compressor: 'glue-comp', deesser: 'de-esser', deesser2: 'de-esser',
  channeleq: 'sculpt-eq', multipressor: 'multiband-comp', limiter: 'clamp-limiter',
  pitchcorrection: 'vocal-tune', pitchshifter: 'pitch-shift', chorus: 'chorus',
  stereodelay: 'echocraft-delay', tremolo: 'tremolo', bitcrusher: 'bitcrusher', sampledelay: 'sample-delay',
};
const remakeNames: Record<string, string> = {
  bpmcounter:'bpm-counter', vocaltrf:'voice-transform', vocaltransformer:'voice-transform',
  pshft:'pitch-shift', pitchshifter:'pitch-shift', stdelay:'twin-delay', stereodelay:'twin-delay',
  ptverb:'platinum-room', platinumverb:'platinum-room', noisegate:'noise-gate', pedalboard:'pedalboard',
  distortion:'distortion', pitchcor:'vocal-tune', pitchcorrection:'vocal-tune', smpledly:'sample-delay',
  sampledelay:'sample-delay', overdrive:'overdrive', klopfgeist:'click-synth',
  req:'prism-eq', renaissanceeq:'prism-eq', renaissanceequalizer:'prism-eq',
  rcomp:'level-comp', renaissancecompressor:'level-comp', renaissancevox:'vox-level', rvox:'vox-level',
  doubler:'double-track', aphexax:'air-exciter', aphexvintageauralexciter:'air-exciter', aphexauralexciter:'air-exciter',
};
function remakeTarget(name: string) {
  const key = normalized(name.replace(/^(?:(?:Apple|Logic Pro(?: X)?|Waves)\s*[:·-]?\s+)/i,'')
    .replace(/\s*\(?(?:mono[- /]stereo|dual mono|stereo|mono|m->s|m-s|\b[ms])\)?$/i,''))
    .replace(/^(req|renaissanceeq|renaissanceequalizer|doubler)[246](?:bands?)?$/, '$1');
  return Object.hasOwn(remakeNames,key) ? remakeNames[key] : undefined;
}
export function linkMissingRemakes(tracks: Track[]) {
  return tracks.map(track=>{
    let changed=false;
    const inserts=track.inserts.map(insert=>{
      const source=insert.logicSource;
      if (!source || !needsImportedPluginAssignment(insert)) return insert;
      const kind=remakeTarget(source.WavesName || '') ?? remakeTarget(source.Name);
      if (!kind) return insert;
      changed=true;
      return {...mapLogicInsert(source,'stock:'+kind,[]),mode:insert.mode,sidechainSourceId:insert.sidechainSourceId};
    });
    return changed ? {...track,inserts} : track;
  });
}

export function autoLogicTarget(fx: LogicInsertSource, library: DiscoveredExternalPlugin[]): string {
  const remake = remakeTarget(fx.WavesName || '') ?? remakeTarget(fx.Name);
  if (remake) return 'stock:' + remake;
  const stockName = normalized(fx.Name.replace(/^(?:Apple|Logic Pro(?: X)?)\s*[:·-]?\s+/i, '')
    .replace(/\s*\((?:stereo|mono|dual mono)\)$/i, ''));
  const stock = logicEffects[stockName];
  if (/^(?:EMAG|appl|apple|logic pro)$/i.test(fx.Manufacturer)) return stock ? 'stock:' + stock : '';
  const rawName = fx.Name.trim();
  const base = normalized(fx.WavesName || rawName.replace(/\s*(?:\([ms][^)]*\)|\b(?:mono[- /]stereo|mono|stereo))$/i, ''));
  const suffix = rawName.match(/\(([ms])(-?)/i);
  const spelledLayout = rawName.match(/\b(mono[- /]stereo|stereo|mono)$/i)?.[1];
  const layout = spelledLayout ? normalized(spelledLayout) : suffix ? suffix[2] ? 'monostereo' : suffix[1].toLowerCase() === 'm' ? 'mono' : 'stereo' : '';
  const waves = !!(fx.WavesState || fx.WavesName || /waves|kswv/i.test(fx.Manufacturer));
  const candidates = library.filter(p => {
    if (waves && !/waves/i.test(p.vendor)) return false;
    const name = normalized(p.name);
    return name === normalized(rawName) || (layout ? name === base + layout : [base, base+'mono', base+'stereo', base+'monostereo'].includes(name));
  });
  if (!layout && !/\b(?:mono|stereo)\s*$/i.test(rawName)) {
    const stereo = candidates.filter(p => /waves/i.test(p.vendor) && normalized(p.name) === base + 'stereo');
    if (stereo.length === 1 && (waves || candidates.every(p => /waves/i.test(p.vendor)))) return stereo[0].id;
  }
  if (candidates.length === 1) return candidates[0].id;
  if (!candidates.length && fx.Manufacturer === 'FL Studio' && !flPluginKey(fx) && stock) return 'stock:' + stock;
  return '';
}

export function mapLogicInsert(fx: LogicInsertSource, target: string, library: DiscoveredExternalPlugin[]): PluginInstance {
  const id = crypto.randomUUID();
  const stock = STOCK_PLUGIN_CATALOG.find(s => 'stock:' + s.kind === target);
  if (stock) {
    const insert = createStockPlugin(stock.kind, id);
    const gainRestored = stock.kind === 'gain' && Number.isFinite(fx.GainDb);
    if (gainRestored) insert.params.gainDb = fx.GainDb!;
    return { ...insert, logicSource: fx, logicRecall: gainRestored ? 'restored' : 'review' };
  }
  const p = library.find(item => item.id === target);
  return { id, kind: 'external', name: p?.name ?? fx.Name, vendor: p?.vendor ?? fx.Manufacturer,
    externalUid: p?.uid, externalPath: p?.path, externalFormat: p?.format, sandboxed: true,
    bypass: !p, mode: 'Stereo', sidechainSourceId: null, params: { mixPct: 100, outputDb: 0 },
    logicSource: fx, logicRecall: target === 'skip' ? 'skipped' : p ? 'review' : 'unmatched' };
}

export function importedPluginKey(source: LogicInsertSource) {
  // Component codes are case-sensitive. Waves shells can also share a component code.
  const name = (value?: string) => (value ?? '').trim().toLowerCase();
  const fl = source.Manufacturer === 'FL Studio';
  const nativeKey = fl ? flPluginKey(source) : null;
  if (nativeKey) return nativeKey;
  return JSON.stringify([source.Manufacturer, fl ? name(source.Subtype) : source.Subtype, name(source.Role),
    name(source.Name), name(source.WavesName)]);
}

export function needsImportedPluginAssignment(insert: PluginInstance) {
  if (insert.logicRecall === 'skipped') return false;
  if (insert.logicRecall === 'unmatched') return true;
  return insert.kind === 'external' && (!insert.externalPath || !insert.externalFormat);
}

function isExternalTarget(insert: PluginInstance, plugin: DiscoveredExternalPlugin) {
  return insert.kind === 'external' && insert.externalUid === plugin.uid
    && insert.externalPath === plugin.path && insert.externalFormat === plugin.format;
}

export function replaceLogicAssignments(tracks: Track[], source: LogicInsertSource,
  target: string, library: DiscoveredExternalPlugin[]) {
  const key = importedPluginKey(source);
  const plugin = library.find(item => item.id === target);
  return tracks.map(track => {
    const inserts = track.inserts.map(insert => {
      const original = insert.logicSource;
      if (!original || importedPluginKey(original) !== key) return insert;
      if (target === 'skip' && insert.logicRecall === 'skipped') return insert;
      if (plugin && isExternalTarget(insert, plugin) && insert.logicRecall !== 'unmatched') return insert;
      if (target === 'stock:' + insert.kind || (target === 'missing' && insert.logicRecall === 'unmatched')) return insert;
      const replacement = mapLogicInsert(original, target, library);
      // The old ID belongs to a different hosted instance. Retain per-slot controls
      // while keeping native state and parameter IDs tied to their original plug-in.
      return {
        ...replacement,
        bypass: replacement.bypass || (insert.logicRecall !== 'skipped' && !needsImportedPluginAssignment(insert) && insert.bypass),
        mode: insert.mode,
        sidechainSourceId: insert.sidechainSourceId,
        params: {
          ...replacement.params,
          ...(insert.params.mixPct === undefined ? {} : { mixPct: insert.params.mixPct }),
          ...(insert.params.outputDb === undefined ? {} : { outputDb: insert.params.outputDb }),
        },
      };
    });
    return inserts.some((insert, index) => insert !== track.inserts[index]) ? { ...track, inserts } : track;
  });
}

export async function restoreImportedPluginPresets(tracks: Track[], original: Track[], importing: boolean,
  convert: (insert: PluginInstance, preset: string, nativeState: boolean) => Promise<string | null>,
  report?: (completed: number, total: number, name: string) => void) {
  const total = tracks.reduce((sum, track) => sum + track.inserts.length, 0);
  let completed = 0;
  const existing = new Set(original.flatMap(track => track.inserts));
  const result: Track[] = [];
  for (const track of tracks) {
    const inserts: PluginInstance[] = [];
    for (const insert of track.inserts) {
      report?.(completed++, total, insert.name);
      const source = insert.logicSource;
      let state: string | null = null;
      if (source && insert.logicRecall === 'review' && (importing || !existing.has(insert))) {
        const waves = insert.externalFormat === 'VST3' && /waves/i.test(insert.vendor) ? source.WavesState : undefined;
        const fl = source.Manufacturer === 'FL Studio' && insert.externalFormat && insert.externalUid
          ? flWrapperNativeState(readFlWrapperPlugin(source.Raw), insert.externalFormat, insert.externalUid) : null;
        const preset = waves || fl;
        if (preset) state = await convert(insert, preset, !waves).catch(() => null);
      }
      inserts.push(state ? { ...insert, stateChunkB64: state, logicRecall: 'restored' } : insert);
    }
    result.push(inserts.some((insert, index) => insert !== track.inserts[index]) ? { ...track, inserts } : track);
  }
  return result;
}
