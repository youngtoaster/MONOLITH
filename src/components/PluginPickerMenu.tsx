import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Clock, FolderSearch, Plug, Search, Sliders, X } from 'lucide-react';
import { STOCK_PLUGIN_CATALOG } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import { FAMILY_ACCENT_COLOR, pluginAccentColor } from '../utils/pluginMetadata';
import { resolveRecentPlugins } from '../utils/recentPlugins';
import { FACTORY_PANELS } from './FactoryPanel';

type CategoryFilter =
  | 'All'
  | 'EQ'
  | 'Dynamics'
  | 'Tone'
  | 'Time & Space'
  | 'Pitch'
  | 'Imaging'
  | 'Mastering'
  | '3rd-Party';

const CATEGORIES: CategoryFilter[] = [
  'All',
  'EQ',
  'Dynamics',
  'Tone',
  'Time & Space',
  'Pitch',
  'Imaging',
  'Mastering',
  '3rd-Party',
];

export interface PluginPickerMenuProps {
  trackId: string;
  anchorRect: { left: number; top: number; bottom: number; right?: number } | null;
  onClose: () => void;
}

export function clampPluginMenuPosition(anchor: { left: number; top: number; bottom: number }) {
  const width = Math.min(392, window.innerWidth - 16);
  const maxHeight = 440;
  const left = Math.max(8, Math.min(anchor.left, window.innerWidth - width - 8));
  const preferBelow = anchor.bottom + 6;
  const top =
    preferBelow + maxHeight <= window.innerHeight - 8
      ? preferBelow
      : Math.max(8, anchor.top - maxHeight - 6);
  return { left, top, width };
}

export const PluginPickerMenu: React.FC<PluginPickerMenuProps> = ({
  trackId,
  anchorRect,
  onClose,
}) => {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<CategoryFilter>('All');

  const tracks = useDawStore((s) => s.tracks);
  const externalPlugins = useDawStore((s) => s.externalPlugins);
  const recentEntries = useDawStore((s) => s.recentPlugins);
  const addStockPlugin = useDawStore((s) => s.addStockPlugin);
  const addExternalPlugin = useDawStore((s) => s.addExternalPlugin);
  const clearRecentPlugins = useDawStore((s) => s.clearRecentPlugins);
  const setPluginManagerModalOpen = useDawStore((s) => s.setPluginManagerModalOpen);

  const track = tracks.find((t) => t.id === trackId);
  const trimmedQuery = query.trim().toLowerCase();

  useEffect(() => {
    if (!anchorRect) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current?.contains(e.target as Node)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [anchorRect, onClose]);

  const recentResolved = useMemo(() => {
    const items = resolveRecentPlugins(recentEntries, externalPlugins);
    return items.filter((item) => {
      if (category === '3rd-Party' && item.type !== 'external') return false;
      if (
        category !== 'All' &&
        category !== '3rd-Party' &&
        item.type === 'stock' &&
        item.stock.category !== category
      ) {
        return false;
      }
      if (!trimmedQuery) return true;
      if (item.type === 'stock') {
        return (
          item.stock.name.toLowerCase().includes(trimmedQuery) ||
          item.stock.category.toLowerCase().includes(trimmedQuery) ||
          item.stock.summary.toLowerCase().includes(trimmedQuery)
        );
      }
      return (
        item.external.name.toLowerCase().includes(trimmedQuery) ||
        item.external.vendor.toLowerCase().includes(trimmedQuery) ||
        item.external.format.toLowerCase().includes(trimmedQuery)
      );
    });
  }, [recentEntries, externalPlugins, category, trimmedQuery]);

  const filteredStock = useMemo(() => {
    if (category === '3rd-Party') return [];
    return STOCK_PLUGIN_CATALOG.filter((item) => {
      if (category !== 'All' && item.category !== category) return false;
      if (!trimmedQuery) return true;
      return (
        item.name.toLowerCase().includes(trimmedQuery) ||
        item.category.toLowerCase().includes(trimmedQuery) ||
        item.summary.toLowerCase().includes(trimmedQuery)
      );
    });
  }, [category, trimmedQuery]);

  const filteredExternal = useMemo(() => {
    if (category !== 'All' && category !== '3rd-Party') return [];
    return externalPlugins.filter((pl) => {
      if (!trimmedQuery) return true;
      return (
        pl.name.toLowerCase().includes(trimmedQuery) ||
        pl.vendor.toLowerCase().includes(trimmedQuery) ||
        pl.category.toLowerCase().includes(trimmedQuery) ||
        pl.format.toLowerCase().includes(trimmedQuery)
      );
    });
  }, [externalPlugins, category, trimmedQuery]);

  if (!anchorRect || typeof document === 'undefined') return null;

  const pos = clampPluginMenuPosition(anchorRect);

  const pickFirstMatch = () => {
    if (recentResolved.length > 0 && trimmedQuery) {
      const first = recentResolved[0];
      if (first.type === 'stock') addStockPlugin(trackId, first.stock.kind);
      else addExternalPlugin(trackId, first.external);
      onClose();
      return;
    }
    if (filteredStock.length > 0) {
      addStockPlugin(trackId, filteredStock[0].kind);
      onClose();
      return;
    }
    if (filteredExternal.length > 0) {
      addExternalPlugin(trackId, filteredExternal[0]);
      onClose();
    }
  };

  return createPortal(
    <div
      ref={menuRef}
      role="dialog"
      aria-label={`Insert plug-in on ${track?.name ?? 'Track'}`}
      style={{ left: pos.left, top: pos.top, width: pos.width }}
      onClick={(e) => e.stopPropagation()}
      className="fixed z-50 flex flex-col max-h-[440px] rounded-[8px] border border-white/[0.12] bg-[#13171E] shadow-[0_22px_54px_rgba(0,0,0,0.82)] overflow-hidden text-studio-ink"
    >
      {/* Header & Target Badge */}
      <div className="px-3 py-2 bg-[#181D26] border-b border-white/[0.07] flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className="w-2 h-2 rounded-full shrink-0"
            style={{ backgroundColor: track?.color ?? '#38B2C4' }}
          />
          <span className="text-[11px] font-semibold truncate">
            Insert on {track?.name ?? 'Track'}
          </span>
          <span className="font-mono text-[9px] text-studio-muted px-1.5 py-0.5 rounded bg-black/30 border border-white/[0.06] shrink-0">
            Slot {(track?.inserts.length ?? 0) + 1}
          </span>
        </div>
        <button
          type="button"
          aria-label="Close plug-in picker"
          onClick={onClose}
          className="w-5 h-5 flex items-center justify-center rounded text-studio-muted hover:text-white hover:bg-white/[0.08] transition-colors"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Search & Category Pills */}
      <div className="p-2 bg-[#151A22] border-b border-white/[0.06] flex flex-col gap-1.5">
        <label className="relative flex items-center">
          <Search className="w-3.5 h-3.5 text-studio-muted absolute left-2.5 pointer-events-none" />
          <input
            type="text"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                pickFirstMatch();
              }
            }}
            placeholder="Search EQ, Comp, Reverb, Waves, VST3…"
            className="hw-well w-full h-7 pl-8 pr-2 rounded-[5px] border border-white/[0.08] text-[11px] text-white placeholder:text-[#666C7A] outline-none focus:border-[#38B2C4]/60"
          />
        </label>
        <div className="flex items-center gap-1 overflow-x-auto pb-0.5">
          {CATEGORIES.map((cat) => (
            <button
              key={cat}
              type="button"
              aria-pressed={category === cat}
              onClick={() => setCategory(cat)}
              className={`px-2 py-0.5 rounded-[4px] text-[9.5px] font-medium whitespace-nowrap transition-colors shrink-0 ${
                category === cat
                  ? 'bg-[#38B2C4]/22 text-[#7ADCE9] ring-1 ring-inset ring-[#38B2C4]/45'
                  : 'bg-white/[0.04] text-studio-muted hover:text-white hover:bg-white/[0.08]'
              }`}
            >
              {cat}
            </button>
          ))}
        </div>
      </div>

      {/* Scrollable Sections: Recently Used (Last 6) -> All Plug-ins */}
      <div className="flex-1 min-h-0 overflow-y-auto px-2 py-2 flex flex-col gap-3">
        {recentResolved.length > 0 && (
          <section aria-label="Recently used plug-ins" data-testid="recent-plugins-section">
            <div className="flex items-center justify-between px-1 mb-1.5">
              <div className="flex items-center gap-1.5 text-[10px] font-semibold text-[#F2B15B]">
                <Clock className="w-3 h-3" />
                <span>Recently used ({recentResolved.length})</span>
              </div>
              <button
                type="button"
                onClick={clearRecentPlugins}
                className="text-[9px] text-studio-muted hover:text-white transition-colors"
              >
                Clear
              </button>
            </div>
            <div className="grid grid-cols-2 gap-1">
              {recentResolved.slice(0, 6).map((item) => {
                if (item.type === 'stock') {
                  const accent = pluginAccentColor(item.stock.kind);
                  return (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => {
                        addStockPlugin(trackId, item.stock.kind);
                        onClose();
                      }}
                      title={item.stock.summary}
                      className="flex items-center gap-2 px-2 py-1.5 rounded-[5px] bg-[#1A2029] hover:bg-[#222A36] border border-white/[0.07] text-left transition-colors min-w-0"
                    >
                      <span
                        className="w-1.5 h-4 rounded-full shrink-0"
                        style={{ backgroundColor: accent }}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="text-[10.5px] font-medium text-white truncate">
                          {item.stock.name}
                        </div>
                        <div className="text-[8.5px] text-studio-muted truncate">
                          {item.stock.category}
                        </div>
                      </div>
                    </button>
                  );
                }
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => {
                      addExternalPlugin(trackId, item.external);
                      onClose();
                    }}
                    title={`${item.external.vendor} · ${item.external.format}`}
                    className="flex items-center gap-2 px-2 py-1.5 rounded-[5px] bg-[#1F1C26] hover:bg-[#2A2535] border border-[#E59A3C]/25 text-left transition-colors min-w-0"
                  >
                    <span
                      className="w-1.5 h-4 rounded-full shrink-0"
                      style={{ backgroundColor: FAMILY_ACCENT_COLOR.external }}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="text-[10.5px] font-medium text-white truncate">
                        {item.external.name}
                      </div>
                      <div className="text-[8.5px] text-[#F2B15B] truncate">
                        {item.external.format} · {item.external.vendor}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* All Plug-ins Section */}
        <section aria-label="All plug-ins" className="flex flex-col gap-2">
          {filteredStock.length > 0 && (
            <div className="flex flex-col gap-0.5">
              <div className="px-1 pb-0.5 flex items-center justify-between text-[10px] font-semibold text-studio-muted">
                <span>All Monolith DSP ({filteredStock.length})</span>
              </div>
              {filteredStock.map((item) => {
                const accent = pluginAccentColor(item.kind);
                const model = FACTORY_PANELS[item.kind]?.[0] ?? 'DSP';
                return (
                  <button
                    key={item.kind}
                    type="button"
                    onClick={() => {
                      addStockPlugin(trackId, item.kind);
                      onClose();
                    }}
                    title={item.summary}
                    className="w-full px-2 py-1.5 rounded-[5px] hover:bg-white/[0.06] flex items-center justify-between gap-2 text-left transition-colors"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className="w-1.5 h-3.5 rounded-full shrink-0"
                        style={{ backgroundColor: accent }}
                      />
                      <span className="font-mono text-[8.5px] text-studio-muted shrink-0 w-9">
                        {model}
                      </span>
                      <div className="min-w-0">
                        <div className="text-[11px] font-medium text-white truncate">
                          {item.name}
                        </div>
                        <div className="text-[9px] text-[#7D8595] truncate">
                          {item.summary}
                        </div>
                      </div>
                    </div>
                    <span className="text-[9px] px-1.5 py-0.5 rounded bg-white/[0.04] text-studio-muted shrink-0">
                      {item.category}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {(category === 'All' || category === '3rd-Party') && (
            <div className="flex flex-col gap-0.5 pt-1 border-t border-white/[0.06]">
              <div className="px-1 py-0.5 flex items-center justify-between">
                <span className="text-[10px] font-semibold text-[#F2B15B]">
                  3rd-Party VST3 / CLAP ({filteredExternal.length})
                </span>
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    setPluginManagerModalOpen(true, trackId);
                  }}
                  className="text-[9.5px] text-[#7ADCE9] hover:underline"
                >
                  Scan / Manage…
                </button>
              </div>
              {filteredExternal.length === 0 ? (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    setPluginManagerModalOpen(true, trackId);
                  }}
                  className="w-full px-2.5 py-2 rounded-[5px] border border-dashed border-white/[0.12] hover:border-[#38B2C4]/50 text-left text-[10.5px] text-[#7ADCE9] flex items-center gap-2 transition-colors"
                >
                  <FolderSearch className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    {externalPlugins.length === 0
                      ? 'Scan system folders for Waves, VST3 & CLAP plug-ins…'
                      : 'No scanned 3rd-party plug-ins match this search'}
                  </span>
                </button>
              ) : (
                filteredExternal.map((pl) => (
                  <button
                    key={pl.id}
                    type="button"
                    onClick={() => {
                      addExternalPlugin(trackId, pl);
                      onClose();
                    }}
                    className="w-full px-2 py-1.5 rounded-[5px] hover:bg-white/[0.06] flex items-center justify-between gap-2 text-left transition-colors"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <Plug className="w-3 h-3 text-[#E59A3C] shrink-0" />
                      <div className="min-w-0">
                        <div className="text-[11px] font-medium text-white truncate">
                          {pl.name}
                        </div>
                        <div className="text-[9px] text-studio-muted truncate">
                          {pl.vendor} · {pl.category}
                        </div>
                      </div>
                    </div>
                    <span className="font-mono text-[8.5px] px-1.5 py-0.5 rounded bg-[#E59A3C]/16 text-[#F2B15B] shrink-0">
                      {pl.format}
                    </span>
                  </button>
                ))
              )}
            </div>
          )}

          {filteredStock.length === 0 && filteredExternal.length === 0 && recentResolved.length === 0 && (
            <div className="py-6 text-center text-[11px] text-studio-muted">
              No plug-ins match “{query}”.
            </div>
          )}
        </section>
      </div>

      {/* Footer Quick Link */}
      <div className="px-3 py-1.5 bg-[#10141A] border-t border-white/[0.06] flex items-center justify-between text-[9.5px] text-studio-muted">
        <span>Enter adds top match</span>
        <button
          type="button"
          onClick={() => {
            onClose();
            setPluginManagerModalOpen(true, trackId);
          }}
          className="inline-flex items-center gap-1 text-[#7ADCE9] hover:text-white transition-colors"
        >
          <Sliders className="w-3 h-3" />
          <span>Full Plug-in Library</span>
        </button>
      </div>
    </div>,
    document.body,
  );
};
