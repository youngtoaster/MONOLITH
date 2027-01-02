import { RiffWelcome } from './components/RiffWelcome';
import { createPortal } from 'react-dom';
import { useDetachedWorkspace } from './components/useDetachedWorkspace';
import { EDIT_RECOVERY_INTERVAL_MS } from './engine/editRecovery';
import { ProjectSaveNotice } from './components/ProjectSaveNotice';
import { StemImportBar } from './components/StemImportBar';
import { SessionAudioStatus } from './components/SessionAudioStatus';
import { MULTIPLAYER_ENABLED } from './utils/features';
import React, { useEffect, useState } from 'react';
import { PhoneStudioChrome, type PhoneStudioView } from './components/PhoneStudioChrome';
import { usePhoneLayout } from './components/usePhoneLayout';
import { ArrangeTimeline } from './components/ArrangeTimeline';
import { BottomDrawer } from './components/BottomDrawer';
import {
  AudioSettingsModal,
  ExportBounceModal,
  MonoBundleModal,
  PluginManagerModal,
} from './components/ExportAndSettingsModals';
import { InspectorPanel } from './components/InspectorPanel';
import { MultiplayerOverlay, MultiplayerPresenceBar } from './components/MultiplayerOverlay';
import { PluginWindowLayer } from './components/PluginWindowLayer';
import { ProjectCloseGuard } from './components/ProjectCloseGuard';
import { SplashScreen } from './components/SplashScreen';
import { TopControlBar } from './components/TopControlBar';
import { UpdateModal } from './components/UpdateModal';
import { WorkspaceSetupModal } from './components/WorkspaceSetupModal';
import { BandLabImportModal } from './components/BandLabImportModal';
import { FindBpmModal, YouTubeImportModal } from './components/YouTubeImportModal';
import { collabClient } from './engine/collabClient';
import { engineBridge } from './engine/tauriBridge';
import { useDawStore } from './store/useDawStore';
import { extractRoomCode } from './utils/collabProtocol';
import { applyThemeToDocument } from './utils/themes';

const modalSelector = 'dialog[open], [aria-modal="true"]';
const activationSelector = 'button, a[href], [role="menu"], [role="separator"][aria-label="Resize bottom editor drawer"]';

export function App() {
  // StudioModalShell overlays are not native dialogs. Keep the timeline from
  // acting on keys (including Delete and Enter) while focus moves to the modal.
  const modalOpen = useDawStore(s => s.workspaceModalOpen || s.saveModalOpen ||
    s.youtubeModalOpen || s.bandLabModalOpen || s.bpmModal.open || s.exportModalOpen || s.audioSettingsModalOpen ||
    s.pluginManagerModalOpen || s.bundleModalOpen || (s.updateModalOpen && !!s.updateInfo));
  const inspectorOpen = useDawStore((s) => s.inspectorOpen);
  const phoneLayout = usePhoneLayout();
  const phoneStudio = phoneLayout !== 'desktop';
  const [phoneView, setPhoneView] = useState<PhoneStudioView>('tracks');
  useEffect(() => {
    const compact = window.matchMedia('(max-width: 920px)');
    const fitInspector = () => useDawStore.getState().setInspectorOpen(!compact.matches);
    if (phoneStudio) {
      // PhoneStudioChrome owns panel visibility so fold/unfold does not fight
      // the parent effect after the child has already opened the mixer pane.
      return;
    }
    if (window.matchMedia('(pointer: coarse)').matches) {
      // The touch workspace starts uncluttered. Folding, rotating or docking
      // must not reopen panels the user closed or change their active editor.
      const studio = useDawStore.getState();
      studio.setInspectorOpen(false);
      studio.setDrawerOpen(false);
      return;
    }
    if (compact.matches) fitInspector();
    if (window.matchMedia('(max-width: 920px), (max-height: 620px)').matches) {
      useDawStore.getState().setDrawerOpen(false);
    }
    compact.addEventListener('change', fitInspector);
    return () => compact.removeEventListener('change', fitInspector);
  }, [phoneStudio]);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const isRecording = useDawStore((s) => s.isRecording);
  const themeMode = useDawStore((s) => s.themeMode);
  const studioTheme = useDawStore((s) => s.studioTheme);
  const toastMessage = useDawStore(s => s.toastMessage !== s.projectSaveError ? s.toastMessage : null);
  const toastAction = useDawStore(s => s.toastAction);
  const clearToast = useDawStore((s) => s.clearToast);

  const { container, dock, detachedWindow, opening, detach, redock } = useDetachedWorkspace(phase =>
    useDawStore.getState().showToast(`The editor window could not open. Your editors are still docked. (${phase})`));
  useEffect(() => {
    const syncModal = () => {
      const blocked = modalOpen || !!(detachedWindow && document.querySelector(modalSelector));
      if (blocked && !container.inert && detachedWindow) window.focus();
      container.inert = blocked;
    };
    syncModal();
    if (!detachedWindow) return;
    // Native dirty-close guards can open their dialog directly, without a
    // store update. Keep the other window from editing behind that prompt.
    const observer = new MutationObserver(syncModal);
    observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open', 'aria-modal'] });
    return () => observer.disconnect();
  }, [container, modalOpen, detachedWindow]);

  useEffect(() => {
    applyThemeToDocument(themeMode, studioTheme);
  }, [themeMode, studioTheme]);

  useEffect(() => {
    void useDawStore.getState().bootstrapApp();
    // Auto-join multiplayer session if opened via ?session=CODE invite link
    if (MULTIPLAYER_ENABLED && typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const rawSession = params.get('session') ?? params.get('room');
      const validCode = rawSession ? extractRoomCode(rawSession) : null;
      if (validCode) {
        const guestName = params.get('name') || 'Guest Producer';
        void useDawStore.getState().joinMultiplayerSession(validCode, guestName).catch(() => {
          // Surface invalid/expired session cleanly inside Studio Settings
          useDawStore.getState().setAudioSettingsModalOpen(true);
        });
      }
    }
    return () => {
      engineBridge.stop();
      collabClient.leaveSession();
    };
  }, []);

  const editRecoveryEnabled = useDawStore(s => s.editRecoveryEnabled);
  useEffect(() => {
    if (!editRecoveryEnabled) return;
    const timer = window.setInterval(() => {
      void useDawStore.getState().captureEditRecovery();
    }, EDIT_RECOVERY_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [editRecoveryEnabled]);

  // Studio keyboard shortcuts (Ctrl/Cmd+Z: Undo, Ctrl/Cmd+Shift+Z / Ctrl+Y: Redo, Space: Play/Pause, Enter: Rewind, C: Loop, K: Metronome, R: Record, Esc: Close overlays)
  useEffect(() => {
    const onTransportKey = (event: KeyboardEvent) => {
      if ((event.code !== 'Space' && event.key !== ' ') || event.isComposing ||
          event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      if (event.defaultPrevented || document.querySelector(modalSelector)) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest && (target.isContentEditable ||
          target.closest('textarea, select, input:not([type=range]), [role=textbox], [data-factory-editor]') ||
          target.closest(activationSelector))) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) useDawStore.getState().togglePlay();
    };
    const releasePointerFocus = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (event.detail === 0 || !target?.closest) return;
      const control = target.closest<HTMLElement>('button, input[type=range], [role=slider], [role=tab]');
      if (!control || control.hasAttribute('aria-haspopup') || control !== control.ownerDocument.activeElement || control.closest('dialog, [aria-modal=true], [role=menu], [data-factory-editor]')) return;
      // Return pointer clicks to their own editor. A selected piano note
      // must not turn into a whole-clip deletion after clicking Quantize.
      const scope = control.closest<HTMLElement>('[data-shortcut-scope]') ??
        control.ownerDocument.querySelector<HTMLElement>('.studio-arrange');
      if (scope?.getClientRects().length) scope.focus({ preventScroll: true });
      else control.blur();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (document.querySelector(modalSelector)) {
        // Leave Escape and control activation to the dialog. Never open a second
        // file picker or replace a partially entered Save As name.
        if ((e.ctrlKey || e.metaKey) && ['s', 'o', 'i'].includes(e.key.toLowerCase())) e.preventDefault();
        return;
      }
      const target = e.target as HTMLElement | null;
      const isFormEl =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      const st = useDawStore.getState();
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (e.repeat) return;
        if (e.shiftKey) {
          st.openSaveModal('save-as');
        } else if (e.altKey) {
          st.openSaveModal('save-copy');
        } else {
          void st.requestSaveProject();
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        if (!e.repeat) st.setWorkspaceModalOpen(true, 'hub');
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'i') {
        e.preventDefault();
        if (!e.repeat) void st.importLocalAudioToTrack();
        return;
      }
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        e.key.toLowerCase() === 'z' &&
        !isFormEl
      ) {
        e.preventDefault();
        if (e.shiftKey) {
          st.redo();
        } else {
          st.undo();
        }
        return;
      }
      if (
        e.ctrlKey &&
        !e.metaKey &&
        !e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === 'y' &&
        !isFormEl
      ) {
        e.preventDefault();
        st.redo();
        return;
      }

      if (e.key === 'Escape') {
        if (st.openPluginWindows.length > 0) {
          st.closePluginWindow(st.openPluginWindows[st.openPluginWindows.length - 1].pluginId);
        }
        return;
      }

      if (isFormEl || target?.closest('[data-factory-editor]')) return;

      if (e.key === 'Enter') {
        if (target?.closest(activationSelector)) {
          if (e.repeat) e.preventDefault();
          return;
        }
        e.preventDefault();
        if (!e.repeat) st.rewind();
      } else if (e.key.toLowerCase() === 'c' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        if (!e.repeat) st.toggleLoop();
      } else if (e.key.toLowerCase() === 'k' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        if (!e.repeat) st.toggleMetronome();
      } else if (e.key.toLowerCase() === 'r' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        if (!e.repeat) st.toggleRecord();
      } else if (e.key.toLowerCase() === 'm' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        if (!e.repeat && st.selectedTrackId) {
          e.preventDefault();
          st.toggleTrackMuteLinked(st.selectedTrackId);
        }
      } else if (e.key.toLowerCase() === 's' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        if (!e.repeat && st.selectedTrackId) {
          e.preventDefault();
          st.toggleTrackSolo(st.selectedTrackId);
        }
      } else if ((e.key === ',' || e.key === '.') && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        const delta = (e.key === '.' ? 1 : -1) * Math.max(1, st.timeSigNum);
        const cur = engineBridge.getLatestFrame().playheadBeats;
        st.seekToBeat(Math.max(0, Math.min(st.totalBars * st.timeSigNum, cur + delta)));
      } else if ((e.key === 'd' || e.key === 'D') && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey) {
        if (st.selectedRegionIds.length > 0 || st.selectedRegionId) {
          e.preventDefault();
          if (!e.repeat) st.duplicateSelectedRegions();
        }
      } else if ((e.key === 't' || e.key === 'T') && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        const st = useDawStore.getState();
        if (st.selectedRegionId) {
          st.splitRegionAtBeat(st.selectedRegionId, engineBridge.getLatestFrame().playheadBeats);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keydown', onTransportKey, true);
    document.addEventListener('click', releasePointerFocus);
    detachedWindow?.addEventListener('keydown', onKeyDown);
    detachedWindow?.addEventListener('keydown', onTransportKey, true);
    detachedWindow?.document.addEventListener('click', releasePointerFocus);
    const childDocument = detachedWindow?.document;
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keydown', onTransportKey, true);
      document.removeEventListener('click', releasePointerFocus);
      detachedWindow?.removeEventListener('keydown', onKeyDown);
      detachedWindow?.removeEventListener('keydown', onTransportKey, true);
      childDocument?.removeEventListener('click', releasePointerFocus);
    };
  }, [detachedWindow]);

  return (
    <div
      data-transport-state={isRecording ? 'recording' : isPlaying ? 'playing' : 'stopped'}
      data-phone-layout={phoneStudio ? phoneLayout : undefined}
      data-phone-view={phoneStudio ? phoneView : undefined}
      className="monolith-shell h-dvh w-full overflow-hidden bg-[#0C0C0E] text-[#F1F2F4]"
    >
      {/* 1. Top Control Bar & Hardware LCD Display */}
      <div className="studio-console" inert={modalOpen}>
      <TopControlBar riff={<RiffWelcome blocked={modalOpen} playing={isPlaying} />} />
      <ProjectSaveNotice />
      <StemImportBar />

      {/* 1b. Active Live Multiplayer Session Ribbon (in-flow, zero panel overlap) */}
      {MULTIPLAYER_ENABLED && <MultiplayerPresenceBar />}

      {/* 2 & 3. Main Horizontal Workspace: Left Contextual Inspector + Central Arrange Timeline */}
      <main className="studio-workspace flex-1 min-h-0 flex overflow-hidden">
        {inspectorOpen && <InspectorPanel />}
        <button type="button" aria-label={inspectorOpen ? 'Collapse inspector' : 'Expand inspector'}
          aria-expanded={inspectorOpen} title={inspectorOpen ? 'Collapse inspector' : 'Expand inspector'}
          onClick={() => useDawStore.getState().setInspectorOpen(!inspectorOpen)}
          className="inspector-handle shrink-0 w-3 flex items-center justify-center bg-[#161a20] hover:bg-[#28333d] text-[#a7bac3]">
          <span className="inspector-grip">{inspectorOpen ? '‹' : '›'}</span>
        </button>
        <ArrangeTimeline />
      </main>

      {/* 4. Bottom Dockable Multi-Editor Drawer (The Desk / Waveform / KeyMatrix / Master Rack) */}
      <div ref={dock} style={{ display: 'contents' }} />
      {detachedWindow && <div className="studio-editor-tabs studio-panel-bar flex h-[38px] shrink-0 items-center gap-3 px-3">
        <button type="button" onClick={() => detachedWindow.focus()}>Focus editor window</button>
        <button type="button" onClick={redock}>Dock editors</button>
      </div>}
      {createPortal(<BottomDrawer detached={!!detachedWindow} openingWindow={opening}
        onWindowToggle={detachedWindow ? redock : detach} />, container)}
      </div>

      {phoneStudio && (
        <PhoneStudioChrome layout={phoneLayout} view={phoneView} onView={setPhoneView} />
      )}

      {/* Floating Native DSP Plugin Suite & 3rd-Party VST3/CLAP Windows */}
      <PluginWindowLayer />

      {/* Real-Time Multiplayer Live Cursors & Presence Dock */}
      {MULTIPLAYER_ENABLED && <MultiplayerOverlay />}

      {/* Modals */}
      <WorkspaceSetupModal />
      <ProjectCloseGuard />
      <YouTubeImportModal />
      <BandLabImportModal />
      <FindBpmModal />
      <ExportBounceModal />
      <AudioSettingsModal />
      <PluginManagerModal />
      <MonoBundleModal />
      <UpdateModal />
      <SplashScreen />
      <SessionAudioStatus />

      {/* Transient Studio Feedback Banner */}
      {toastMessage && (
        <div
          role="status"
          aria-live="polite"
          onClick={clearToast}
          className="fixed bottom-10 right-4 bg-[#191B20]/95 backdrop-blur-md border border-white/[0.12] text-[#F1F2F4] text-[11px] font-medium px-3.5 py-2 rounded-[6px] shadow-[0_14px_36px_rgba(0,0,0,0.72)] z-50 cursor-pointer flex items-center gap-2"
        >
          <span className="w-1.5 h-1.5 rounded-full bg-[#E59A3C] shrink-0" aria-hidden="true" />
          <span>{toastMessage}</span>
          {toastAction && (
            <button type="button" disabled={modalOpen} className="shrink-0 rounded border border-[#69CDDC]/60 px-2 py-1 text-[#69CDDC] hover:bg-[#38B2C4]/10 disabled:opacity-50"
              onClick={event => { event.stopPropagation(); clearToast(); toastAction.run(); }}>
              {toastAction.label}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export default App;
