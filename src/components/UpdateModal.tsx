import React from 'react';
import {
  ArrowDownToLine,
  Ban,
  BellOff,
  Clock,
  Download,
  ExternalLink,
  RefreshCw,
} from 'lucide-react';
import brandEmblem from '../assets/brand/monolith-emblem.png';
import { useDawStore } from '../store/useDawStore';
import { engineBridge, isTauriRuntime } from '../engine/tauriBridge';
import { StudioModalShell } from './StudioModalShell';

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

  const feedback = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    if (open && (updatingNow || updateError)) {
      feedback.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [open, updatingNow, updateError]);

  if (!open || !info) return null;

  const sizeMb =
    info.installer_size_bytes > 0
      ? `${(info.installer_size_bytes / (1024 * 1024)).toFixed(2)} MB`
      : 'Windows Installer';

  return (
    <StudioModalShell
      open={open}
      onClose={deferUpdateLater}
      closeDisabled={updatingNow}
      maxWidthClass="max-w-[560px]"
      heightClass="max-h-[88vh]"
      zIndexClass="z-[70]"
      ariaLabel="MONOLITH Software Update"
      accent="cyan"
      icon={<img src={brandEmblem} alt="MONOLITH" className="w-5 h-5 object-contain" />}
      title="Update available"
      subtitle={
        <>
          Installed v{info.current_version} <span className="text-[#E59A3C]">→</span> Latest v
          {info.latest_version}
        </>
      }
      footer={
        <>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={updatingNow}
              onClick={() => void neverAskForUpdatesAgain()}
              title="Stop checking automatically on launch (you can still check manually in Settings)"
              className="h-8 px-2.5 rounded-[6px] hw-well border border-white/[0.08] text-[10.5px] text-[#9098AA] hover:text-[#F47F88] hover:border-[#D64550]/40 flex items-center gap-1.5 disabled:opacity-40 transition-colors"
            >
              <BellOff size={12} />
              <span>Never Ask Again</span>
            </button>
            <button
              type="button"
              disabled={updatingNow}
              onClick={() => void ignoreUpdateForNow()}
              title={`Skip v${info.latest_version} until a newer release is posted`}
              className="h-8 px-2.5 rounded-[6px] hw-well border border-white/[0.08] text-[10.5px] text-[#A2AAB8] hover:text-white flex items-center gap-1.5 disabled:opacity-40 transition-colors"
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
              className="h-8 px-3.5 rounded-[6px] hw-keycap border border-white/[0.09] text-[11px] font-medium text-[#E0E5EE] hover:text-white flex items-center gap-1.5 disabled:opacity-40"
            >
              <Clock size={12} />
              <span>Later</span>
            </button>
            <button
              type="button"
              disabled={updatingNow || !info.installer_url}
              onClick={() => void installAvailableUpdate()}
              className="h-8 px-4 rounded-[6px] bg-[#66cecf] hover:bg-[#8bdcdd] disabled:opacity-50 text-[#08090E] text-[11.5px] font-bold flex items-center gap-1.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.28)] transition-colors"
            >
              {updatingNow ? <Download size={13} /> : <ArrowDownToLine size={13} />}
              <span>{updatingNow ? 'Updating & Restarting...' : 'Update Now & Restart'}</span>
            </button>
          </div>
        </>
      }
    >
      <div className="p-3.5 rounded-[9px] hw-well border border-white/[0.08] flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[13px] font-semibold text-studio-ink truncate">
            {info.release_name}
          </div>
          <div className="text-[10.5px] font-mono text-[#8A92A3] truncate mt-0.5">
            {info.installer_name ?? `Monolith-Setup-${info.latest_version}.exe`} · {sizeMb}
          </div>
        </div>
        <a
          href={info.release_url}
          target="_blank"
          rel="noopener noreferrer"
          onClick={event => {
            if (!isTauriRuntime()) return;
            event.preventDefault();
            void engineBridge.openExternalUrl(info.release_url).catch(() =>
              useDawStore.getState().showToast('Could not open the release in your browser.'));
          }}
          className="shrink-0 h-8 px-3 rounded-[6px] hw-keycap border border-white/[0.09] text-[10.5px] font-semibold text-[#69CDDC] hover:text-white flex items-center gap-1.5"
        >
          <span>GitHub Release</span>
          <ExternalLink size={11} />
        </a>
      </div>

      {updatingNow && (
        <div ref={feedback} className="space-y-2 p-3.5 rounded-[8px] hw-well border border-[#38B2C4]/40">
          <div className="flex items-center justify-between text-[11px] font-mono">
            <span className="text-[#69CDDC] flex items-center gap-1.5">
              <RefreshCw size={12} className="animate-spin" />
              {statusText || 'Downloading installer...'}
            </span>
            <span className="text-studio-ink tabular-nums">{Math.round(progressPct)}%</span>
          </div>
          <div
            role="progressbar"
            aria-label="Software update progress"
            aria-valuenow={Math.round(progressPct)}
            aria-valuetext={`${Math.round(progressPct)}% · ${statusText || 'Downloading installer…'}`}
            className="w-full h-2 rounded-full bg-[#151820] overflow-hidden border border-white/[0.07]"
          >
            <div
              className="h-full bg-gradient-to-r from-[#38B2C4] to-[#E59A3C] transition-all duration-150"
              style={{ width: `${Math.min(100, Math.max(2, progressPct))}%` }}
            />
          </div>
          <p className="text-[10.5px] text-[#9098AA]">
            MONOLITH will restart after the installer finishes.
          </p>
        </div>
      )}

      {updateError && (
        <div ref={feedback} role="alert" className="px-3.5 py-2.5 rounded-[7px] bg-[#D64550]/15 border border-[#D64550]/45 text-[11.5px] text-[#FCA5A5]">
          {updateError}
        </div>
      )}

      <div className="space-y-1.5">
        <div className="text-[10px] font-bold uppercase tracking-[0.09em] text-[#8E96A8]">
          What’s new in v{info.latest_version}
        </div>
        <div className="hw-well rounded-[8px] border border-white/[0.07] p-3.5 max-h-48 overflow-y-auto whitespace-pre-wrap text-[11px] leading-relaxed text-[#D8DDE6] font-mono">
          {info.release_notes.trim() ||
            'No release notes were supplied for this version.'}
        </div>
      </div>
    </StudioModalShell>
  );
};
