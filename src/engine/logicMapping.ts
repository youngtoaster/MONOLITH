import { createStockPlugin, STOCK_PLUGIN_CATALOG } from '../data/defaultSession';
import type { DiscoveredExternalPlugin, LogicInsertSource, PluginInstance } from '../types/daw';

const normalized = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
export function autoLogicTarget(fx: LogicInsertSource, library: DiscoveredExternalPlugin[]): string {
  if (fx.Manufacturer.toUpperCase() === 'EMAG') return fx.Name === 'Gain' ? 'stock:gain' : '';
  const rawName = fx.Name.trim();
  const base = normalized(fx.WavesName || rawName.replace(/\s*\([ms].*$/i, ''));
  const suffix = rawName.match(/\(([ms])(-?)/i);
  const layout = suffix ? suffix[2] ? 'monostereo' : suffix[1].toLowerCase() === 'm' ? 'mono' : 'stereo' : '';
  const candidates = library.filter(p => {
    if (fx.WavesState && !/waves/i.test(p.vendor)) return false;
    const name = normalized(p.name);
    return name === normalized(rawName) || (layout ? name === base + layout : [base, base+'mono', base+'stereo', base+'monostereo'].includes(name));
  });
  return candidates.length === 1 ? candidates[0].id : '';
}

export function mapLogicInsert(fx: LogicInsertSource, target: string, library: DiscoveredExternalPlugin[]): PluginInstance {
  const id = crypto.randomUUID();
  const stock = STOCK_PLUGIN_CATALOG.find(s => 'stock:' + s.kind === target);
  if (stock) {
    const insert = createStockPlugin(stock.kind, id);
    if (stock.kind === 'gain' && Number.isFinite(fx.GainDb)) insert.params.gainDb = fx.GainDb!;
    return { ...insert, logicSource: fx, logicRecall: 'review' };
  }
  const p = library.find(item => item.id === target);
  return { id, kind: 'external', name: p?.name ?? fx.Name, vendor: p?.vendor ?? fx.Manufacturer,
    externalUid: p?.uid, externalPath: p?.path, externalFormat: p?.format, sandboxed: true,
    bypass: !p, mode: 'Stereo', sidechainSourceId: null, params: { mixPct: 100, outputDb: 0 },
    logicSource: fx, logicRecall: p ? 'review' : 'unmatched' };
}

export function sameLogicPlugin(a: LogicInsertSource, b: LogicInsertSource) {
  // Component codes are case-sensitive. Waves shells can also share a component code.
  return a.Manufacturer === b.Manufacturer && a.Subtype === b.Subtype
    && a.Role === b.Role && a.Name.trim().toLowerCase() === b.Name.trim().toLowerCase()
    && (a.WavesName || '').trim().toLowerCase() === (b.WavesName || '').trim().toLowerCase();
}

export function replaceLogicAssignments(tracks: import('../types/daw').Track[], source: LogicInsertSource,
  target: string, library: DiscoveredExternalPlugin[]) {
  return tracks.map(track => ({ ...track, inserts: track.inserts.map(insert => {
    const original = insert.logicSource;
    if (!original || !sameLogicPlugin(original, source)) return insert;
    const plugin = library.find(p => p.id === target);
    if (plugin && insert.externalUid === plugin.uid && insert.externalPath === plugin.path &&
        insert.externalFormat === plugin.format && insert.logicRecall === 'restored') return insert;
    return mapLogicInsert(original, target, library);
  }) }));
}
