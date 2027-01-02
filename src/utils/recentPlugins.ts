import { STOCK_PLUGIN_CATALOG, type StockPluginCatalogEntry } from '../data/defaultSession';
import type { DiscoveredExternalPlugin, ExternalPluginFormat, StockPluginKind } from '../types/daw';

export const MAX_RECENT_PLUGINS = 6;
const RECENT_PLUGINS_STORAGE_KEY = 'monolith.recentPlugins.v1';

export type RecentPluginEntry =
  | {
      type: 'stock';
      kind: StockPluginKind;
      name: string;
      category: string;
      usedAt: number;
    }
  | {
      type: 'external';
      name: string;
      vendor: string;
      format: ExternalPluginFormat;
      uid?: string;
      path: string;
      category: string;
      usedAt: number;
    };

export type ResolvedRecentPlugin =
  | {
      key: string;
      type: 'stock';
      stock: StockPluginCatalogEntry;
      usedAt: number;
    }
  | {
      key: string;
      type: 'external';
      external: DiscoveredExternalPlugin;
      usedAt: number;
    };

export function recentPluginKey(
  entry: Pick<RecentPluginEntry, 'type'> &
    Partial<Pick<Extract<RecentPluginEntry, { type: 'stock' }>, 'kind'>> &
    Partial<Pick<Extract<RecentPluginEntry, { type: 'external' }>, 'format' | 'uid' | 'path' | 'name'>>,
): string {
  if (entry.type === 'stock') return `stock:${entry.kind ?? ''}`;
  const idPart = entry.uid?.trim() || entry.path?.trim() || entry.name?.trim() || '';
  return `ext:${entry.format ?? 'VST3'}:${idPart.toLowerCase()}`;
}

export function recordRecentPlugin(
  list: RecentPluginEntry[],
  item: Omit<Extract<RecentPluginEntry, { type: 'stock' }>, 'usedAt'> | Omit<Extract<RecentPluginEntry, { type: 'external' }>, 'usedAt'>,
  now = Date.now(),
): RecentPluginEntry[] {
  const entry = { ...item, usedAt: now } as RecentPluginEntry;
  const key = recentPluginKey(entry);
  const filtered = list.filter((existing) => recentPluginKey(existing) !== key);
  return [entry, ...filtered].slice(0, MAX_RECENT_PLUGINS);
}

export function loadRecentPlugins(): RecentPluginEntry[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(RECENT_PLUGINS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is RecentPluginEntry => {
        if (!item || typeof item !== 'object') return false;
        if (item.type === 'stock') return typeof item.kind === 'string' && typeof item.name === 'string';
        if (item.type === 'external') return typeof item.name === 'string' && typeof item.path === 'string';
        return false;
      })
      .slice(0, MAX_RECENT_PLUGINS);
  } catch {
    return [];
  }
}

export function saveRecentPlugins(list: RecentPluginEntry[]): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(RECENT_PLUGINS_STORAGE_KEY, JSON.stringify(list.slice(0, MAX_RECENT_PLUGINS)));
  } catch {
    // Ignore storage quota or sandbox errors cleanly
  }
}

export function resolveRecentPlugins(
  entries: RecentPluginEntry[],
  externalPlugins: DiscoveredExternalPlugin[],
): ResolvedRecentPlugin[] {
  const stockByKind = new Map(STOCK_PLUGIN_CATALOG.map((entry) => [entry.kind, entry]));
  const extByKey = new Map<string, DiscoveredExternalPlugin>();
  const extByName = new Map<string, DiscoveredExternalPlugin>();
  for (const ext of externalPlugins) {
    extByKey.set(
      recentPluginKey({ type: 'external', format: ext.format, uid: ext.uid, path: ext.path, name: ext.name }),
      ext,
    );
    extByName.set(`${ext.format}:${ext.vendor}:${ext.name}`.toLowerCase(), ext);
  }

  const out: ResolvedRecentPlugin[] = [];
  const seen = new Set<string>();
  for (const item of entries) {
    const key = recentPluginKey(item);
    if (seen.has(key)) continue;
    if (item.type === 'stock') {
      const stock = stockByKind.get(item.kind);
      if (stock) {
        seen.add(key);
        out.push({ key, type: 'stock', stock, usedAt: item.usedAt });
      }
    } else {
      const external =
        extByKey.get(key) ?? extByName.get(`${item.format}:${item.vendor}:${item.name}`.toLowerCase());
      if (external) {
        seen.add(key);
        out.push({ key, type: 'external', external, usedAt: item.usedAt });
      }
    }
    if (out.length >= MAX_RECENT_PLUGINS) break;
  }
  return out;
}
