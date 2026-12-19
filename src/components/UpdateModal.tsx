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
import { engineBridge, isAndroidTauriRuntime, isTauriRuntime } from '../engine/tauriBridge';
import { androidApkDownload } from '../engine/androidUpdates';
import { StudioModalShell } from './StudioModalShell';
import './studio-task-dialogs.css';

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

  const android = isAndroidTauriRuntime();
  const apkUrl = android ? androidApkDownload(info) : null;
  const sizeMb =
    info.installer_size_bytes > 0
      ? `${(info.installer_size_bytes / (1024 * 1024)).toFixed(2)} MB`
      : android ? 'Android APK' : 'Windows Installer';

  return (
    <StudioModalShell
      open={open}
      bodyClassName="studio-task-dialog-body"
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
          Installed v{info.current_version} <span className="studio-task-icon">→</span> Latest v
          {info.latest_version}
        </>
      }
      footer={
        <>
          <div className="studio-task-actions">
            <button
              type="button"
              disabled={updatingNow}
              onClick={() => void neverAskForUpdatesAgain()}
              title="Stop checking automatically on launch (you can still check manually in Settings)"
              className="studio-task-action studio-task-quiet"
            >
              <BellOff size={12} />
              <span>Never Ask Again</span>
            </button>
            <button
              type="button"
              disabled={updatingNow}
              onClick={() => void ignoreUpdateForNow()}
              title={`Skip v${info.latest_version} until a newer release is posted`}
              className="studio-task-action studio-task-quiet"
            >
              <Ban size={12} />
              <span>Ignore For Now</span>
            </button>
          </div>

          <div className="studio-task-actions">
            <button
              type="button"
              disabled={updatingNow}
              onClick={() => deferUpdateLater()}
              className="studio-task-action"
            >
              <Clock size={12} />
              <span>Later</span>
            </button>
            <button
              type="button"
              disabled={updatingNow || (android ? !apkUrl : !info.installer_url)}
              onClick={() => {
                if (!android) void installAvailableUpdate();
                else if (apkUrl) void engineBridge.openExternalUrl(apkUrl).catch(() =>
                  useDawStore.getState().showToast('Could not open the Android download in your browser.'));
              }}
              className="studio-task-action studio-task-primary"
            >
              {updatingNow ? <Download size={13} /> : <ArrowDownToLine size={13} />}
              <span>{android ? 'Download Android APK' : updatingNow ? 'Updating & Restarting...' : 'Update Now & Restart'}</span>
            </button>
          </div>
        </>
      }
    >
      <div className="studio-task-card studio-task-line">
        <div className="min-w-0">
          <div className="studio-task-heading">
            {info.release_name}
          </div>
          <div className="studio-task-muted studio-task-path">
            {info.installer_name ?? (android ? 'MONOLITH for Android' : `Monolith-Setup-${info.latest_version}.exe`)} · {sizeMb}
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
          className="studio-task-action"
        >
          <span>GitHub Release</span>
          <ExternalLink size={11} />
        </a>
      </div>

      {android && <p className="studio-task-muted">Save your project first, then install the APK from your browser downloads.</p>}

      {!android && updatingNow && (
        <div ref={feedback} className="studio-task-card studio-task-progress">
          <div className="studio-task-line studio-task-path">
            <span className="studio-task-line">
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
            className="studio-task-meter"
          >
            <div
              className="studio-task-meter-fill"
              style={{ width: `${Math.min(100, Math.max(2, progressPct))}%` }}
            />
          </div>
          <p className="studio-task-muted">
            MONOLITH will restart after the installer finishes.
          </p>
        </div>
      )}

      {updateError && (
        <div ref={feedback} role="alert" className="studio-task-notice">
          {updateError}
        </div>
      )}

      <div className="studio-task-card studio-task-field">
        <h3 className="studio-task-kicker">
          What’s new in v{info.latest_version}
        </h3>
        <div className="studio-task-notes">
          {info.release_notes.trim() ||
            'No release notes were supplied for this version.'}
        </div>
      </div>
    </StudioModalShell>
  );
};
