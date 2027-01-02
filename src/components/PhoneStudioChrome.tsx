import { RecordingControls } from './RecordingControls';
import React, { useEffect, useState } from 'react';
import {
  AudioLines,
  Circle,
  Download,
  Drum,
  FolderOpen,
  Mic,
  Music2,
  Pause,
  Piano,
  Play,
  Plus,
  Redo2,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Square,
  Undo2,
  Upload,
  Waves,
  X,
  Zap,
} from 'lucide-react';
import { useDawStore } from '../store/useDawStore';
import { PHONE_FX_PRESETS } from '../utils/phoneFx';
import type { PhoneLayoutMode } from '../utils/phoneLayout';
import type { TrackKind } from '../types/daw';

export type PhoneStudioView = 'tracks' | 'mix' | 'fx';

const HINT_KEY = 'monolith.phone.hint.dismissed';

export function PhoneStudioChrome({
  layout,
  view,
  onView,
}: {
  layout: Exclude<PhoneLayoutMode, 'desktop'>;
  view: PhoneStudioView;
  onView: (view: PhoneStudioView) => void;
}) {
  const isPlaying = useDawStore(s => s.isPlaying);
  const isRecording = useDawStore(s => s.isRecording);
  const metronomeEnabled = useDawStore(s => s.metronomeEnabled);
  const selectedTrackId = useDawStore(s => s.selectedTrackId);
  const tracks = useDawStore(s => s.tracks);
  const canUndo = useDawStore(s => s.canUndo);
  const canRedo = useDawStore(s => s.canRedo);
  const [sheet, setSheet] = useState<'add' | 'fx' | 'more' | null>(null);
  const [hint, setHint] = useState(() => {
    try { return localStorage.getItem(HINT_KEY) !== '1'; } catch { return true; }
  });
  const selected = tracks.find(track => track.id === selectedTrackId);

  useEffect(() => {
    const studio = useDawStore.getState();
    if (layout === 'inner') {
      studio.setDrawerOpen(true);
      studio.setInspectorOpen(view === 'fx');
      return;
    }
    if (view === 'tracks') {
      studio.setDrawerOpen(false);
      studio.setInspectorOpen(false);
    } else if (view === 'mix') {
      studio.setInspectorOpen(false);
      studio.setDrawerOpen(true);
    } else {
      studio.setDrawerOpen(false);
      studio.setInspectorOpen(true);
    }
  }, [layout, view]);

  useEffect(() => {
    if (!sheet) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSheet(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sheet]);

  const dismissHint = () => {
    setHint(false);
    try { localStorage.setItem(HINT_KEY, '1'); } catch { /* private mode */ }
  };

  const addTrack = (kind: Exclude<TrackKind, 'master'>, vocal = false) => {
    const studio = useDawStore.getState();
    if (vocal) {
      studio.prepareRecordingTrack();
      studio.setInspectorOpen(false);
    } else studio.addTrack(kind);
    setSheet(null);
    onView('tracks');
  };

  const applyPreset = (id: string) => {
    const preset = PHONE_FX_PRESETS.find(item => item.id === id);
    const trackId = useDawStore.getState().selectedTrackId;
    if (!preset || !trackId) return;
    useDawStore.getState().addStockPluginChain(trackId, preset.kinds);
    setSheet(null);
    onView('fx');
  };

  return (
    <>
      {hint && (
        <div className="phone-hint" role="status">
          <p>Tap <strong>Add</strong> to record a vocal, import a beat, or start an instrument. Play stays at the bottom.</p>
          <button type="button" aria-label="Dismiss studio tip" onClick={dismissHint}><X size={18} /></button>
        </div>
      )}

      <div className="phone-dock" data-phone-dock={layout}>
        <div className="phone-transport" role="group" aria-label="Playback">
          <button type="button" aria-label="Undo" disabled={!canUndo} onClick={() => useDawStore.getState().undo()}>
            <Undo2 size={18} />
            <span>Undo</span>
          </button>
          <button type="button" aria-label="Stop" onClick={() => useDawStore.getState().stop()}>
            <Square size={18} fill="currentColor" />
            <span>Stop</span>
          </button>
          <button
            type="button"
            className="phone-play"
            aria-label={isPlaying ? 'Pause' : 'Play'}
            aria-pressed={isPlaying}
            onClick={() => useDawStore.getState().togglePlay()}
          >
            {isPlaying ? <Pause size={22} fill="currentColor" /> : <Play size={22} fill="currentColor" />}
            <span>{isPlaying ? 'Pause' : 'Play'}</span>
          </button>
          <button
            type="button"
            className={isRecording ? 'is-recording' : ''}
            aria-label={isRecording ? 'Stop Recording' : 'Record'}
            aria-pressed={isRecording}
            onClick={() => useDawStore.getState().toggleRecord()}
          >
            <Circle size={16} fill="currentColor" />
            <span>{isRecording ? 'Stop' : 'Record'}</span>
          </button>
          <button
            type="button"
            className={metronomeEnabled ? 'is-click' : ''}
            aria-label="Metronome Click"
            aria-pressed={metronomeEnabled}
            onClick={() => useDawStore.getState().toggleMetronome()}
          >
            <Music2 size={18} />
            <span>Click</span>
          </button>
          <button type="button" aria-label="Redo" disabled={!canRedo} onClick={() => useDawStore.getState().redo()}>
            <Redo2 size={18} />
            <span>Redo</span>
          </button>
        </div>

        <nav className="phone-nav" aria-label="Studio sections">
          <button type="button" aria-current={view === 'tracks' ? 'page' : undefined} onClick={() => { setSheet(null); onView('tracks'); }}>
            <Waves size={18} />
            <span>Tracks</span>
          </button>
          <button type="button" aria-current={view === 'mix' ? 'page' : undefined} onClick={() => { setSheet(null); useDawStore.getState().setActiveEditorTab('desk'); onView('mix'); }}>
            <SlidersHorizontal size={18} />
            <span>Mix</span>
          </button>
          <button type="button" className="phone-add" aria-label="Add to song" aria-expanded={sheet === 'add'} onClick={() => setSheet(sheet === 'add' ? null : 'add')}>
            <Plus size={22} />
            <span>Add</span>
          </button>
          <button type="button" aria-current={view === 'fx' ? 'page' : undefined} onClick={() => { setSheet('fx'); onView(view === 'mix' ? 'mix' : 'tracks'); }}>
            <Zap size={18} />
            <span>FX</span>
          </button>
          <button type="button" aria-expanded={sheet === 'more'} onClick={() => setSheet(sheet === 'more' ? null : 'more')}>
            <AudioLines size={18} />
            <span>More</span>
          </button>
        </nav>
      </div>

      {sheet && (
        <div className="phone-sheet-backdrop" onClick={() => setSheet(null)}>
          <div
            className="phone-sheet"
            role="dialog"
            aria-modal="true"
            aria-label={sheet === 'add' ? 'Add to this song' : sheet === 'fx' ? 'Track effects' : 'More studio tools'}
            onClick={event => event.stopPropagation()}
          >
            <header>
              <div>
                <p className="phone-sheet-kicker">MONOLITH</p>
                <h2>{sheet === 'add' ? 'Add to this song' : sheet === 'fx' ? 'Effects' : 'More'}</h2>
              </div>
              <button type="button" aria-label="Close sheet" onClick={() => setSheet(null)}><X size={18} /></button>
            </header>

            {sheet === 'add' && (
              <div className="phone-sheet-grid">
                <button type="button" onClick={() => addTrack('audio', true)}>
                  <Mic size={20} />
                  <strong>Vocals</strong>
                  <span>Arm a vocal track and record.</span>
                </button>
                <button type="button" onClick={() => { setSheet(null); void useDawStore.getState().importLocalAudioToTrack(); }}>
                  <Upload size={20} />
                  <strong>Beat or audio</strong>
                  <span>Import a WAV, MP3, or other audio file.</span>
                </button>
                <button type="button" onClick={() => addTrack('midi')}>
                  <Piano size={20} />
                  <strong>MIDI / instrument</strong>
                  <span>Add keys, bass, or drums for the piano roll.</span>
                </button>
                <button type="button" onClick={() => { setSheet(null); useDawStore.getState().setBandLabModalOpen(true); }}>
                  <FolderOpen size={20} />
                  <strong>BandLab stems</strong>
                  <span>Import BandLab tracks into this session.</span>
                </button>
              </div>
            )}

            {sheet === 'fx' && (
              <div className="phone-fx-list">
                <p className="phone-sheet-lead">
                  {selected ? `One tap adds a chain to ${selected.name}.` : 'Select a track, then tap a sound.'}
                </p>
                {PHONE_FX_PRESETS.map(preset => (
                  <button
                    key={preset.id}
                    type="button"
                    disabled={!selected}
                    style={{ ['--fx-accent' as string]: preset.accent }}
                    onClick={() => applyPreset(preset.id)}
                  >
                    <i aria-hidden="true" />
                    <strong>{preset.name}</strong>
                    <span>{preset.summary}</span>
                  </button>
                ))}
                <button type="button" className="phone-sheet-secondary" onClick={() => { setSheet(null); onView('fx'); }}>
                  <Sparkles size={16} />
                  Open full effect controls
                </button>
              </div>
            )}

            {sheet === 'more' && (
              <div className="phone-more-list">
                <div className="phone-recording-options"><RecordingControls phone /></div>
                <button type="button" onClick={() => { setSheet(null); useDawStore.getState().setWorkspaceModalOpen(true, 'hub'); }}>
                  <FolderOpen size={18} /><span>Studio home</span>
                </button>
                <button type="button" onClick={() => { setSheet(null); void useDawStore.getState().requestSaveProject(); }}>
                  <Download size={18} /><span>Save project</span>
                </button>
                <button type="button" onClick={() => { setSheet(null); useDawStore.getState().setExportModalOpen(true); }}>
                  <Download size={18} /><span>Save song</span>
                </button>
                <button type="button" onClick={() => { setSheet(null); useDawStore.getState().setActiveEditorTab('keymatrix'); onView('mix'); }}>
                  <Piano size={18} /><span>Piano roll</span>
                </button>
                <button type="button" onClick={() => { setSheet(null); useDawStore.getState().setActiveEditorTab('drums'); onView('mix'); }}>
                  <Drum size={18} /><span>Drum grid</span>
                </button>
                <button type="button" onClick={() => { setSheet(null); useDawStore.getState().setActiveEditorTab('loops'); onView('mix'); }}>
                  <Waves size={18} /><span>Loops</span>
                </button>
                <button type="button" onClick={() => { setSheet(null); useDawStore.getState().setActiveEditorTab('lyrics'); onView('mix'); }}>
                  <AudioLines size={18} /><span>Lyrics</span>
                </button>
                <button type="button" onClick={() => { setSheet(null); useDawStore.getState().toggleMetronome(); }}>
                  <Music2 size={18} /><span>{metronomeEnabled ? 'Click on' : 'Click off'}</span>
                </button>
                <button type="button" onClick={() => { setSheet(null); useDawStore.getState().setAudioSettingsModalOpen(true); }}>
                  <Settings size={18} /><span>Studio settings</span>
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
