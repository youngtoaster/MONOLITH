import React from 'react';
import { ArrowDownToLine, Ban, BellOff, Clock, Download, ExternalLink, RefreshCw, X } from 'lucide-react';
import brandEmblem from '../assets/brand/monolith-emblem.png';
import { useDawStore } from '../store/useDawStore';

export const UpdateModal: React.FC = () => {
  const open = useDawStore((s) => s.updateModalOpen);
  const info = useDawStore((s) => s.updateInfo);
  const updatingNow = useDawStore((s) => s.updatingNow);
  const progressPct = useDawStore((s) => s.updateProgressPct);
  const statusText = useDawStore((s) => s.updateStatusText);
  const updateError = useDawStore((s) => s.updateError);

  const installAvailableUpdate = useDawStore((s) => s.installAvailableUpdate);
  const deferUpdateLater = useDawStore((s) => s.deferUpdateLater);
  const ignoreUpdateForNow = useDawStore((s) => s.ignoreUpdateForNow);
  const neverAskForUpdatesAgain = useDawStore((s) => s.neverAskForUpdatesAgain);

  if (!open || !info) return null;

  const sizeMb =
    info.installer_size_bytes > 0
      ? `${(info.installer_size_bytes / (1024 * 1024)).toFixed(2)} MB`
      : 'Windows Installer';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="MONOLITH Software Update"
      className="fixed inset-0 z-[70] bg-black/78 backdrop-blur-sm flex items-center justify-center p-4"
    >
      <div className="w-full max-w-[540px] bg-[#131417] border border-[#2C303A] rounded-lg shadow-2xl overflow-hidden flex flex-col max-h-[88vh]">
        {/* Header */}
        <div className="h-13 px-5 bg-[#181A1F] border-b border-[#252830] flex items-center justify-between shrink-0">
          <div className="flex items-center gap-3">
            <img src={brandEmblem} alt="MONOLITH" className="w-7 h-7 object-contain" />
            <div>
              <div className="text-[12px] font-bold tracking-[0.08em] uppercase text-[#F1F2F4]">
                MONOLITH Update Available
              </div>
              <div className="text-[10px] font-mono text-[#8A909E]">
                Installed v{info.current_version} <span className="text-[#E59A3C]">→</span> Latest v{info.latest_version}
              </div>
            </div>
          </div>
          <button
            type="button"
            disabled={updatingNow}
            onClick={() => deferUpdateLater()}
            aria-label="Close update prompt"
            className="w-7 h-7 rounded flex items-center justify-center text-[#8B91A0] hover:text-[#F1F2F4] hover:bg-[#23262E] disabled:opacity-40"
          >
            <X size={15} />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto space-y-4 text-[12px]">
          <div className="px-3.5 py-2.5 rounded bg-[#0E1014] border border-[#252830] flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[12.5px] font-semibold text-[#F1F2F4] truncate">
                {info.release_name}
              </div>
              <div className="text-[10.5px] font-mono text-[#7E8594] truncate mt-0.5">
                {info.installer_name ?? `Monolith-Setup-${info.latest_version}.exe`} · {sizeMb}
              </div>
            </div>
            <a
              href={info.release_url}
              target="_blank"
              rel="noopener noreferrer"
              className="shrink-0 h-7 px-2.5 rounded bg-[#1D212A] hover:bg-[#272C38] border border-[#323746] text-[10.5px] text-[#69CDDC] flex items-center gap-1"
            >
              <span>Release Notes</span>
              <ExternalLink size={11} />
            </a>
          </div>

          {/* Release Changelog */}
          <div className="space-y-1.5">
            <div className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[#8B91A0]">
              What&apos;s New in v{info.latest_version}
            </div>
            <div className="hw-well rounded-[6px] border border-white/[0.06] p-3 max-h-44 overflow-y-auto whitespace-pre-wrap text-[11px] leading-relaxed text-[#D4D8E2] font-mono">
              {info.release_notes.trim() || 'Stability improvements, DSP fixes, and new studio features.'}
            </div>
          </div>

          {/* Live Download & Auto-Restart Progress */}
          {updatingNow && (
            <div className="space-y-2 p-3 rounded bg-[#0D1014] border border-[#38B2C4]/35">
              <div className="flex items-center justify-between text-[11px] font-mono">
                <span className="text-[#69CDDC] flex items-center gap-1.5">
                  <RefreshCw size={12} className="animate-spin" />
                  {statusText || 'Downloading installer...'}
                </span>
                <span className="text-[#F1F2F4] tabular-nums">{Math.round(progressPct)}%</span>
              </div>
              <div className="w-full h-2 rounded-full bg-[#181B22] overflow-hidden border border-white/[0.06]">
                <div
                  className="h-full bg-gradient-to-r from-[#38B2C4] to-[#E59A3C] transition-all duration-150"
                  style={{ width: `${Math.min(100, Math.max(2, progressPct))}%` }}
                />
              </div>
              <p className="text-[10px] text-[#8B91A0]">
                All Projects Folder `.mono` bundles, imported audio stems, templates, and AppData preferences remain intact during silent upgrade &amp; restart.
              </p>
            </div>
          )}

          {updateError && (
            <div className="px-3 py-2 rounded bg-[#D64550]/15 border border-[#D64550]/45 text-[11px] text-[#F47F88]">
              {updateError}
            </div>
          )}
        </div>

        {/* Footer Actions: Update Now, Later, Ignore For Now, Never Ask Again */}
        <div className="px-5 py-3.5 bg-[#101216] border-t border-[#252830] flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={updatingNow}
              onClick={() => void neverAskForUpdatesAgain()}
              title="Stop checking automatically on launch (you can still check manually in Settings)"
              className="h-8 px-2.5 rounded bg-[#1A1C22] hover:bg-[#242730] border border-white/[0.07] text-[10.5px] text-[#8C92A1] hover:text-[#F47F88] flex items-center gap-1 disabled:opacity-40 transition-colors"
            >
              <BellOff size={12} />
              <span>Never Ask Again</span>
            </button>
            <button
              type="button"
              disabled={updatingNow}
              onClick={() => void ignoreUpdateForNow()}
              title={`Skip v${info.latest_version} until a newer release is posted`}
              className="h-8 px-2.5 rounded bg-[#1A1C22] hover:bg-[#242730] border border-white/[0.07] text-[10.5px] text-[#9EA4B2] hover:text-white flex items-center gap-1 disabled:opacity-40 transition-colors"
            >
              <Ban size={12} />
              <span>Ignore For Now</span>
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={updatingNow}
              onClick={() => deferUpdateLater()}
              className="h-8 px-3 rounded bg-[#1E2129] hover:bg-[#272B35] border border-white/[0.08] text-[11px] text-[#D8DCE6] flex items-center gap-1.5 disabled:opacity-40 transition-colors"
            >
              <Clock size={12} />
              <span>Later</span>
            </button>
            <button
              type="button"
              disabled={updatingNow || !info.installer_url}
              onClick={() => void installAvailableUpdate()}
              className="h-8 px-4 rounded-[5px] bg-[#E59A3C] hover:bg-[#EEAA52] disabled:opacity-50 text-[#0C0C0E] text-[11px] font-bold flex items-center gap-1.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.28)] transition-colors"
            >
              {updatingNow ? <Download size={13} /> : <ArrowDownToLine size={13} />}
              <span>{updatingNow ? 'Updating & Restarting...' : 'Update Now & Restart'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
