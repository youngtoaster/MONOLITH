import { SessionAudioStatus } from './components/SessionAudioStatus';
import { MULTIPLAYER_ENABLED } from './utils/features';
import React, { useEffect } from 'react';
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
import { FindBpmModal, YouTubeImportModal } from './components/YouTubeImportModal';
import { collabClient } from './engine/collabClient';
import { engineBridge } from './engine/tauriBridge';
import { useDawStore } from './store/useDawStore';
import { extractRoomCode } from './utils/collabProtocol';
import { applyThemeToDocument } from './utils/themes';

export function App() {
  const inspectorOpen = useDawStore((s) => s.inspectorOpen);
  useEffect(() => {
    const compact = window.matchMedia('(max-width: 920px)');
    const fitInspector = () => useDawStore.getState().setInspectorOpen(!compact.matches);
    if (compact.matches) fitInspector();
    if (window.matchMedia('(max-width: 920px), (max-height: 620px)').matches) {
      useDawStore.getState().setDrawerOpen(false);
    }
    compact.addEventListener('change', fitInspector);
    return () => compact.removeEventListener('change', fitInspector);
  }, []);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const isRecording = useDawStore((s) => s.isRecording);
  const themeMode = useDawStore((s) => s.themeMode);
  const studioTheme = useDawStore((s) => s.studioTheme);
  const toastMessage = useDawStore((s) => s.toastMessage);
  const clearToast = useDawStore((s) => s.clearToast);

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

  // Studio keyboard shortcuts (Ctrl/Cmd+Z: Undo, Ctrl/Cmd+Shift+Z / Ctrl+Y: Redo, Space: Play/Pause, Enter: Rewind, C: Loop, K: Metronome, R: Record, Esc: Close overlays)
  useEffect(() => {
    const onTransportKey = (event: KeyboardEvent) => {
      if ((event.code !== 'Space' && event.key !== ' ') || event.isComposing ||
          event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable ||
          target.closest('textarea, input:not([type=range]):not([type=button]):not([type=checkbox]):not([type=radio]), [role=textbox]'))) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) useDawStore.getState().togglePlay();
    };
    const releasePointerFocus = (event: MouseEvent) => {
      if (event.detail === 0 || !(event.target instanceof Element)) return;
      const control = event.target.closest<HTMLElement>('button, input[type=range], [role=slider], [role=tab]');
      if (!control || control.hasAttribute('aria-haspopup') || control !== document.activeElement || control.closest('dialog, [aria-modal=true], [role=menu]')) return;
      const timeline = document.querySelector<HTMLElement>('.studio-arrange');
      if (timeline?.getClientRects().length) timeline.focus({ preventScroll: true });
      else control.blur();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector('dialog[open]') || (useDawStore.getState().saveModalOpen && e.key === 'Escape')) return;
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
        st.setWorkspaceModalOpen(true, 'hub');
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'i') {
        e.preventDefault();
        void st.importLocalAudioToTrack();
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
        if (st.updateModalOpen && !st.updatingNow) {
          st.deferUpdateLater();

        } else if (st.workspaceModalOpen && st.workspace?.projects_root) {
          st.setWorkspaceModalOpen(false);
        } else if (st.youtubeModalOpen) st.setYoutubeModalOpen(false);
        else if (st.exportModalOpen) st.setExportModalOpen(false);
        else if (st.audioSettingsModalOpen) st.setAudioSettingsModalOpen(false);
        else if (st.pluginManagerModalOpen) st.setPluginManagerModalOpen(false);
        else if (st.bundleModalOpen) st.setBundleModalOpen(false);
        else if (st.bpmModal.open) st.closeBpmModal();
        else if (st.openPluginWindows.length > 0) {
          st.closePluginWindow(st.openPluginWindows[st.openPluginWindows.length - 1].pluginId);
        }
        return;
      }

      if (isFormEl) return;

      if (e.key === 'Enter') {
        e.preventDefault();
        useDawStore.getState().rewind();
      } else if (e.key.toLowerCase() === 'c' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        useDawStore.getState().toggleLoop();
      } else if (e.key.toLowerCase() === 'k' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        useDawStore.getState().toggleMetronome();
      } else if ((e.key === 'r' || e.key === 'R') && !e.metaKey && !e.ctrlKey) {
        useDawStore.getState().toggleRecord();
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
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keydown', onTransportKey, true);
      document.removeEventListener('click', releasePointerFocus);
    };
  }, []);

  return (
    <div
      data-transport-state={isRecording ? 'recording' : isPlaying ? 'playing' : 'stopped'}
      className="monolith-shell h-dvh w-full overflow-hidden bg-[#0C0C0E] text-[#F1F2F4]"
    >
      {/* 1. Top Control Bar & Hardware LCD Display */}
      <div className="studio-console">
      <TopControlBar />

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
      <BottomDrawer />
      </div>

      {/* Floating Native DSP Plugin Suite & 3rd-Party VST3/CLAP Windows */}
      <PluginWindowLayer />

      {/* Real-Time Multiplayer Live Cursors & Presence Dock */}
      {MULTIPLAYER_ENABLED && <MultiplayerOverlay />}

      {/* Modals */}
      <WorkspaceSetupModal />
      <ProjectCloseGuard />
      <YouTubeImportModal />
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
        </div>
      )}
    </div>
  );
}

export default App;
