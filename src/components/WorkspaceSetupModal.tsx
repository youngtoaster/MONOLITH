import { projectImportFormats } from '../engine/projectImportFormats';
import { invoke } from '@tauri-apps/api/core';
import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  Drum,
  FolderOpen,
  HardDrive,
  Layers,
  Megaphone,
  Mic,
  Music2,
  Pin,
  Plus,
  Search,
  Trash2,
} from 'lucide-react';
import brandEmblem from '../assets/brand/monolith-emblem.png';
import brandLockup from '../assets/brand/monolith-lockup.png';
import brandWordmark from '../assets/brand/monolith-wordmark.png';
import { engineBridge, isTauriRuntime, type RestartBackup } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';
import { canMoveWorkspaceItem, workspacePath as normalizePath } from '../engine/workspaceRemoval';
import type { WorkspaceBundleSummary } from '../types/daw';
import { WorkspaceTrashPanel } from './WorkspaceTrashPanel';
import { EditRecoveryPanel } from './EditRecoveryPanel';
import { StudioModalShell } from './StudioModalShell';
import { StudioNews } from './StudioNews';
import { usePhoneViewport } from './usePhoneLayout';
import './studio-home.css';
import './song-starters.css';

type HubFilter = 'projects' | 'templates' | 'recovery' | 'trash';
type HubSort = 'recent' | 'name' | 'bpm';

function formatSavedStamp(raw: string): string {
  if (!raw) return 'Local .mono bundle';
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return raw;
  return new Date(parsed).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export const WorkspaceSetupModal: React.FC = () => {
  const open = useDawStore((s) => s.workspaceModalOpen);
  const mode = useDawStore((s) => s.workspaceModalMode);
  const setOpen = useDawStore((s) => s.setWorkspaceModalOpen);
  const workspace = useDawStore((s) => s.workspace);
  const launchError = useDawStore((s) => s.launchOpenError);
  const projectTitle = useDawStore((s) => s.projectTitle);
  const recoveryError = useDawStore(s => s.editRecoveryError);
  const currentBundleDir = useDawStore((s) => s.currentBundleDir);

  const initializeProjectsFolder = useDawStore((s) => s.initializeProjectsFolder);
  const createProjectFromTemplate = useDawStore((s) => s.createProjectFromTemplate);
  const openProjectPath = useDawStore(s => s.openProjectPath);
  const saveCurrentProject = useDawStore((s) => s.saveCurrentProject);
  const openSaveModal = useDawStore((s) => s.openSaveModal);
  const saveProjectAsTemplate = useDawStore((s) => s.saveProjectAsTemplate);
  const moveWorkspaceBundle = useDawStore((s) => s.moveWorkspaceBundle);
  const showToast = useDawStore((s) => s.showToast);
  const clearToast = useDawStore((s) => s.clearToast);

  const [folderInput, setFolderInput] = useState('');
  const [installTemplates, setInstallTemplates] = useState(true);
  const [selectedTemplateDir, setSelectedTemplateDir] = useState<string | null>(null);
  const [newProjectName, setNewProjectName] = useState('Untitled Session');
  const [templateSaveName, setTemplateSaveName] = useState('');
  const libraryRef = React.useRef<HTMLDivElement>(null);
  const newsRef = React.useRef<HTMLDivElement>(null);
  const jumpTo = (target: HTMLDivElement | null) => {
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'start' });
  };
  const { layout: phoneLayout } = usePhoneViewport();
  const phoneStudio = phoneLayout !== 'desktop';
  const [filter, setFilter] = useState<HubFilter>('projects');
  const [cardView, setCardView] = useState(() => {
    try { return localStorage.getItem('monolith.libraryLayout') === 'cards'; } catch { return false; }
  });
  const changeLayout = () => {
    setCardView(!cardView);
    try { localStorage.setItem('monolith.libraryLayout', cardView ? 'list' : 'cards'); } catch { /* Session-only preference. */ }
  };
  const [pins, setPins] = useState<Set<string>>(() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem('monolith.libraryPins') ?? '[]');
      if (Array.isArray(saved)) return new Set(saved.filter(path => typeof path === 'string'));
    } catch { /* A missing or unreadable preference should never block startup. */ }
    return new Set<string>();
  });
  const togglePin = (path: string) => {
    const next = new Set(pins);
    if (!next.delete(path)) next.add(path);
    setPins(next);
    setConfirmTrash(null);
    try { localStorage.setItem('monolith.libraryPins', JSON.stringify([...next])); }
    catch { showToast('Pins will only be remembered for this session.'); }
  };
  const [sortBy, setSortBy] = useState<HubSort>('recent');
  const [searchQuery, setSearchQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [fileOperation, setFileOperation] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [moveNotice, setMoveNotice] = useState<{ message: string; moved: boolean } | null>(null);
  const changeTab = (tab: HubFilter) => {
    setMoveNotice(null);
    setErrorMsg(null);
    setFilter(tab);
  };
  const [confirmTrash, setConfirmTrash] = useState<WorkspaceBundleSummary | null>(null);
  const confirmation = React.useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!confirmTrash) return;
    confirmation.current?.scrollIntoView({ block: 'nearest' });
  }, [confirmTrash]);

  useEffect(() => {
    setConfirmTrash(null);
  }, [open, mode, currentBundleDir, workspace, filter, searchQuery, sortBy, cardView]);

  useEffect(() => {
    if (!open || !workspace) return;
    setFolderInput(workspace.projects_root ?? workspace.suggested_default);
    setErrorMsg(null);
  }, [open, workspace]);

  const nameRef = React.useRef<HTMLInputElement>(null);
  const [recovery, setRecovery] = useState<RestartBackup | null>(null);
  const restartRevision = useDawStore(s => s.restartRevision);
  useEffect(() => {
    if (!open) return;
    let active = true;
    setFilter('projects');
    setMoveNotice(null);
    setSearchQuery('');
    setSelectedTemplateDir(null);
    setNewProjectName('Untitled Session');
    setRecovery(null);
    if (isTauriRuntime()) {
      void engineBridge.loadRecoverySession().then(value => {
        if (active && value?.revision !== restartRevision) setRecovery(value);
      }).catch(err => {
        if (active) setErrorMsg(err instanceof Error ? err.message : String(err));
      });
    }
    return () => { active = false; };
  }, [open, currentBundleDir, restartRevision]);
  const projects = workspace?.projects ?? [];
  const templates = workspace?.templates ?? [];

  const filteredItems = useMemo(() => {
    if (filter === 'recovery' || filter === 'trash') return [];
    const q = searchQuery.trim().toLowerCase();
    const list: WorkspaceBundleSummary[] =
      filter === 'projects' ? [...projects] : [...templates];

    const matching = q
      ? list.filter((item) => {
          const hay = `${item.title} ${item.name} ${item.key_root} ${item.key_scale} ${item.bpm}`.toLowerCase();
          return hay.includes(q);
        })
      : list;

    matching.sort((a, b) => {
      const priority = Number(pins.has(normalizePath(b.bundle_dir))) - Number(pins.has(normalizePath(a.bundle_dir)));
      if (priority) return priority;
      if (sortBy === 'name') return a.title.localeCompare(b.title);
      if (sortBy === 'bpm') return b.bpm - a.bpm;
      const ta = Date.parse(a.saved_at) || 0;
      const tb = Date.parse(b.saved_at) || 0;
      if (tb !== ta) return tb - ta;
      return a.is_template === b.is_template ? 0 : a.is_template ? 1 : -1;
    });
    return matching;
  }, [projects, templates, filter, sortBy, searchQuery, pins]);

  if (!open) return null;

  const isSetupView = mode === 'setup' || !workspace?.projects_root;

  const handleBrowseFolder = async () => {
    const chosen = await engineBridge.pickFolder(
      'Select Monolith Projects Folder',
      folderInput || workspace?.suggested_default,
    );
    if (chosen) {
      setFolderInput(chosen);
      setErrorMsg(null);
    }
  };

  const handleInitFolder = async () => {
    const clean = folderInput.trim();
    if (!clean) {
      setErrorMsg('Please select or type a folder path.');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      await initializeProjectsFolder(clean, installTemplates);
      if (!useDawStore.getState().currentBundleDir) setOpen(true, 'hub');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const restoreRestartBackup = async () => {
    if (busy || !recovery) return;
    setBusy(true);
    setErrorMsg(null);
    setFileOperation('Checking the unsaved session…');
    try {
      await useDawStore.getState().openProjectFile(recovery);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setFileOperation(null);
      setBusy(false);
    }
  };

  const startStarter = async (kind: 'vocal' | 'beat' | 'bandlab' | 'empty') => {
    const name = newProjectName.trim() || 'Untitled Session';
    const title = kind === 'vocal' ? 'Vocal + Beat Session' : kind === 'beat' ? 'Beat & 808 Lab' : kind === 'empty' ? 'Empty Studio' : null;
    const template = title ? templates.find(item => item.title === title)?.bundle_dir ?? null : null;
    if (title && !template) {
      setErrorMsg('That starter template is not installed. Create an empty project, or set up the Projects Folder again with starter templates.');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    setFileOperation('Creating project…');
    try {
      await createProjectFromTemplate(template, name);
      if (useDawStore.getState().workspaceModalOpen) return;
      if (kind === 'bandlab') useDawStore.getState().setBandLabModalOpen(true);
      if (kind === 'vocal') {
        const studio = useDawStore.getState();
        const vocal = studio.tracks.find(track => track.kind === 'audio' && /vocal/i.test(track.name));
        if (vocal) {
          studio.selectTrack(vocal.id);
          studio.updateTrack(vocal.id, { recordArm: true });
        }
      }
      if (kind === 'beat') useDawStore.getState().setActiveEditorTab('drums');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setFileOperation(null);
      setBusy(false);
    }
  };

  const handleCreateProject = async () => {
    const name = newProjectName.trim();
    if (!name) {
      setErrorMsg('Enter a project name before creating.');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    setFileOperation(selectedTemplateDir ? 'Copying template into a new project…' : 'Creating project…');
    try {
      await createProjectFromTemplate(selectedTemplateDir, name);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setFileOperation(null);
      setBusy(false);
    }
  };

  const openPath = async (path: string) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      if (currentBundleDir && normalizePath(currentBundleDir) === normalizePath(path)) setOpen(false);
      else await openProjectPath(path);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleBrowseAnyBundle = async (folder = false) => {
    const picked = folder ? await engineBridge.pickMonoBundle(workspace?.projects_root ?? undefined) : await engineBridge.pickProjectFile();
    if (!picked) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const packagedLogic = /\.logicx[\\/]*$/i.test(picked);
      const browseFolder = folder && !packagedLogic && !/\.mono[\\/]*$/i.test(picked);
      let format: boolean | 'fl' = false;
      if (browseFolder && !await invoke<boolean>('workspace_has_project_markers', { path: picked })) {
        const [logic,fl] = await Promise.all([
          invoke<string[]>('list_logic_projects',{path:picked}).catch(()=>[]),
          invoke<string[]>('fl_files',{path:picked,media:false}),
        ]);
        if (fl.length && logic.length) {
          const { chooseLogicProject } = await import('../engine/chooseLogicProject');
          const formats = ['fl', 'logic'] as const;
          const choice = await chooseLogicProject(
            [...formats],
            'Choose project format',
            formats.map(format => projectImportFormats[format].name),
            formats.map(format => projectImportFormats[format].icon),
          );
          if (!choice) return;
          format = choice==='fl' ? 'fl' : true;
        } else if (fl.length) format = 'fl';
        else if (logic.length) format = true;
      }
      // No matches is not a Logic import. The native project opener checks
      // the selected directory before asking about the current document.
      if (folder && !format && !packagedLogic) await useDawStore.getState().openProjectFile(picked);
      else await useDawStore.getState().openProjectPath(picked, format);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveAsTemplate = async () => {
    const name = (templateSaveName || `${projectTitle} Template`).trim();
    setBusy(true);
    setErrorMsg(null);
    setFileOperation('Saving template and its audio…');
    try {
      await saveProjectAsTemplate(name);
      setTemplateSaveName('');
      setSearchQuery('');
      changeTab('templates');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setFileOperation(null);
      setBusy(false);
    }
  };

  const removeConfirmed = async (item: WorkspaceBundleSummary) => {
    if (busy || confirmTrash !== item) return;
    setConfirmTrash(null);
    setErrorMsg(null);
    setBusy(true);
    setMoveNotice(null);
    setFileOperation('Moving “' + item.title + '” to Trash…');
    try {
      await moveWorkspaceBundle(item.bundle_dir, item, 'trash');
      setMoveNotice({ message: 'Moved “' + item.title + '” to Trash.', moved: true });
      if (selectedTemplateDir === item.bundle_dir) setSelectedTemplateDir(null);
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
      setFileOperation(null);
    }
  };

  const restoreItem = async (item: WorkspaceBundleSummary) => {
    setBusy(true);
    setFileOperation('Restoring “' + item.title + '”…');
    try {
      await moveWorkspaceBundle(item.bundle_dir, item, 'restore');
      setSearchQuery('');
      setFilter(item.is_template ? 'templates' : 'projects');
      setMoveNotice({ message: 'Restored “' + item.title + '” to ' + (item.is_template ? 'Templates.' : 'Projects.'), moved: false });
    } finally {
      setBusy(false);
      setFileOperation(null);
    }
  };

  // A scratch session may have been started with Skip Setup. Restoring
  // its restart backup must not depend on a configured Projects folder.
  const restartAction = recovery && (
    <button type="button" className="restore-session" disabled={busy} onClick={() => void restoreRestartBackup()}>
      Restore unsaved session <ArrowRight size={14}/>
    </button>
  );

  const lastPath = workspace?.last_opened_bundle;
  const lastTitle = projects.find(p => lastPath && normalizePath(p.bundle_dir) === normalizePath(lastPath))?.title
    ?? lastPath?.split(/[\\/]/).filter(Boolean).pop()?.replace(/\.mono$/i, '') ?? '';

  const setupActions = (
    <div className="setup-actions flex items-center justify-between pt-2">
      {workspace?.projects_root ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => setOpen(true, 'hub')}
          className="h-9 px-4 rounded-[8px] bg-studio-surface border border-studio-line text-[12px] font-medium text-studio-ink hover:bg-studio-raised transition-colors"
        >
          Back to Projects Hub
        </button>
      ) : (
        <div />
      )}
      <button
        type="button"
        onClick={handleInitFolder}
        disabled={busy}
        className="h-10 px-5 rounded-[8px] bg-[var(--mono-accent)] hover:bg-[var(--mono-accent-hover)] text-[#091115] text-[12.5px] font-semibold flex items-center gap-2 disabled:opacity-50 transition-colors"
      >
        <span>{busy ? 'Initializing Vault…' : 'Initialize Projects Folder'}</span>
        <ArrowRight size={15} />
      </button>
    </div>
  );

  return (
    <StudioModalShell
      open={open}
      focusOnOpen
      onClose={
        workspace?.projects_root
          ? () => setOpen(false)
          : () => {
              setOpen(false);
              showToast('Working in scratch session — set Projects Folder anytime via Projects');
            }
      }
      closeDisabled={busy}
      ariaLabel={isSetupView ? 'MONOLITH Workspace Setup' : 'MONOLITH Projects & Templates'}
      maxWidthClass={isSetupView ? 'max-w-[780px]' : 'max-w-[1320px]'}
      heightClass={isSetupView ? 'max-h-[90vh]' : 'h-[min(91dvh,860px)]'}
      accent={isSetupView ? 'amber' : 'cyan'}
      icon={<img src={brandEmblem} alt="" className="w-5 h-5 object-contain" />}
      title={
        <span className="flex items-center gap-2.5">
          <img src={brandWordmark} alt="MONOLITH" className="h-3 w-auto object-contain" />
          <span className="h-3.5 w-px bg-studio-line" />
          <span className="text-studio-muted font-medium">
            {isSetupView ? 'Projects Folder Setup' : 'Studio Home'}
          </span>
        </span>
      }
      subtitle={
        isSetupView
          ? 'Configure local offline project storage (.mono self-contained bundles)'
          : undefined
      }
      footer={isSetupView && phoneStudio ? setupActions : undefined}
      headerRight={
        !isSetupView ? (
          <div className="flex gap-2 library-file-actions">
            <button
              type="button"
              disabled={busy || !isTauriRuntime()}
              onClick={() => void handleBrowseAnyBundle(true)}
              className="h-8 px-3 rounded-[8px] bg-studio-base border border-studio-line hover:border-[var(--mono-accent)]/55 text-[11.5px] font-medium text-studio-ink transition-colors disabled:opacity-40"
            >
              Open folder…
            </button>
            <button
              type="button"
              onClick={() => void handleBrowseAnyBundle()}
              disabled={!isTauriRuntime() || busy}
              className="h-8 px-3 rounded-[8px] bg-studio-base border border-studio-line hover:border-[var(--mono-accent)]/55 text-[11.5px] font-medium text-studio-ink flex items-center gap-1.5 transition-colors disabled:opacity-40"
            >
              <FolderOpen size={13} className="text-[var(--mono-accent)]" />
              <span>Open file…</span>
            </button>
          </div>
        ) : !workspace?.projects_root ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setOpen(false);
              showToast('Working in scratch session — set Projects Folder anytime via Projects');
            }}
            className="h-8 px-3 rounded-[8px] bg-studio-base border border-studio-line text-[11.5px] font-medium text-studio-muted hover:text-studio-ink transition-colors"
          >
            Skip Setup
          </button>
        ) : null
      }
      bodyClassName={
        isSetupView
          ? 'p-6 overflow-y-auto space-y-5 text-[12px]'
          : 'flex-1 min-h-0 flex flex-col overflow-hidden text-[12px]'
      }
    >
      {fileOperation && (
        <div role="status" className="mx-6 mt-3 text-[12px] text-studio-muted shrink-0">{fileOperation}</div>
      )}
      {(errorMsg || launchError) && (
        <div role="alert" className="mx-6 mt-4 px-3.5 py-2.5 rounded-[7px] bg-[#D64550]/12 border border-[#D64550]/40 text-[#FCA5A5] text-[11.5px] shrink-0">
          {errorMsg || launchError}
        </div>
      )}

      {isSetupView ? (
        <div className="setup-stack space-y-4">
          {restartAction}
          {/* Welcome Hero Console */}
          <div className="setup-hero p-5 rounded-[12px] bg-studio-surface border border-studio-line flex flex-col sm:flex-row items-center gap-5">
            <img
              src={brandLockup}
              alt="MONOLITH Studio"
              className="setup-hero-mark h-24 w-auto rounded-[10px] object-contain shrink-0"
            />
            <div className="min-w-0 text-center sm:text-left">
              <div className="text-[11px] font-mono font-medium text-[var(--mono-accent)] mb-1">
                Offline-First Production Vault
              </div>
              <h2 className="text-[16px] font-semibold text-studio-ink leading-snug">
                Choose where MONOLITH stores your projects, templates, and audio stems
              </h2>
              <p className="setup-hero-copy mt-1.5 text-[12px] text-studio-muted leading-relaxed">
                Every session lives inside its own portable{' '}
                <code className="font-mono text-[var(--mono-accent)] bg-studio-base border border-studio-line px-1.5 py-0.5 rounded-[5px]">
                  .mono
                </code>{' '}
                bundle directory containing 24-bit WAV takes, peak caches, MIDI scenes, and snapshots.
              </p>
            </div>
          </div>

          {/* Root Picker & Directory Breakdown */}
          <div className="p-4 sm:p-5 rounded-[12px] bg-studio-surface border border-studio-line space-y-3">
            <label className="block text-[12px] font-semibold text-studio-ink">
              Projects Root Directory
            </label>
            <div className="setup-path-row flex items-center gap-2.5">
              <div className="flex-1 h-10 px-3.5 rounded-[8px] bg-studio-base border border-studio-line focus-within:border-[var(--mono-accent)] flex items-center gap-2.5 transition-colors">
                <HardDrive size={14} className="text-[var(--mono-accent)] shrink-0" />
                <input
                  type="text"
                  value={folderInput}
                  onChange={(e) => setFolderInput(e.target.value)}
                  placeholder="C:\Users\...\Documents\Monolith Projects"
                  className="flex-1 bg-transparent text-[12px] font-mono text-studio-ink focus:outline-none"
                />
              </div>
              <button
                type="button"
                onClick={handleBrowseFolder}
                disabled={busy || !isTauriRuntime()}
                className="h-10 px-4 rounded-[8px] bg-studio-raised border border-studio-line hover:border-[var(--mono-accent)]/55 text-[12px] font-semibold text-studio-ink flex items-center gap-2 disabled:opacity-40 shrink-0 transition-colors"
              >
                <FolderOpen size={14} className="text-[var(--mono-accent)]" />
                <span>Browse…</span>
              </button>
            </div>

            <div className="setup-dirs grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-1 text-[11px] font-mono">
              {[
                { dir: 'Projects/', desc: 'Saved .mono sessions', color: 'text-[#E59A3C]' },
                { dir: 'Templates/', desc: 'Starter racks & chains', color: 'text-[#38B2C4]' },
                { dir: 'Bounces/', desc: 'WAV / FLAC / MP3', color: 'text-[#45C486]' },
                { dir: 'Library/', desc: 'Local sample vault', color: 'text-studio-ink' },
              ].map((cell) => (
                <div
                  key={cell.dir}
                  className="px-3 py-2.5 rounded-[8px] bg-studio-base border border-studio-line"
                >
                  <div className={`font-semibold ${cell.color}`}>{cell.dir}</div>
                  <div className="text-[10.5px] font-sans text-studio-muted mt-0.5">{cell.desc}</div>
                </div>
              ))}
            </div>
          </div>

          <label className="setup-templates flex items-start justify-between gap-4 p-4 sm:p-5 rounded-[12px] bg-studio-surface border border-studio-line cursor-pointer hover:border-[var(--mono-accent)]/55 transition-colors">
            <div>
              <div className="text-[13px] font-semibold text-studio-ink">
                Install 4 Offline Starter Templates
              </div>
              <div className="setup-templates-copy text-[12px] text-studio-muted mt-1 leading-relaxed">
                Provisions Empty Studio, Vocal + Beat Trap (with synthesized 142 BPM 24-bit WAV beat),
                Beat &amp; 808 Lab (MIDI instruments), and Mastering Suite ready for immediate offline use.
              </div>
            </div>
            <input
              type="checkbox"
              checked={installTemplates}
              onChange={(e) => setInstallTemplates(e.target.checked)}
              className="studio-preferences-check mt-0.5"
            />
          </label>

          {!phoneStudio && setupActions}
          <StudioNews busy={busy} />
        </div>
      ) : (
        <div className="studio-home">
          <nav className="home-jump" aria-label="Jump to section">
            <button onClick={() => jumpTo(libraryRef.current)}><FolderOpen size={15}/>My studio</button>
            <button onClick={() => jumpTo(newsRef.current)}><Megaphone size={15}/>Announcements</button>
          </nav>
          <div className="home-columns">
            <div className="session-library" ref={libraryRef} tabIndex={-1}>
              <div className="home-heading"><h2>My studio</h2>
                <span>{projects.length} {projects.length === 1 ? 'project' : 'projects'} · {templates.length} {templates.length === 1 ? 'template' : 'templates'}</span>
              </div>
              <div className="home-starters" aria-label="Start a song">
                <button type="button" disabled={busy} onClick={() => void startStarter('vocal')}>
                  <Mic size={18} aria-hidden="true" />
                  <strong>Sing over a beat</strong>
                  <span>Drop in a beat, then record your vocal. Nothing leaves this device.</span>
                </button>
                <button type="button" disabled={busy} onClick={() => void startStarter('beat')}>
                  <Drum size={18} aria-hidden="true" />
                  <strong>Make a beat</strong>
                  <span>Drums, bass, and keys are ready. Tap pads on the drum grid.</span>
                </button>
                <button type="button" disabled={busy} onClick={() => void startStarter('bandlab')}>
                  <FolderOpen size={18} aria-hidden="true" />
                  <strong>Bring BandLab stems</strong>
                  <span>Import the BandLab tracks you already made and keep working offline.</span>
                </button>
                <button type="button" disabled={busy} onClick={() => void startStarter('empty')}>
                  <Music2 size={18} aria-hidden="true" />
                  <strong>Empty studio</strong>
                  <span>A blank session with one audio track and one instrument.</span>
                </button>
              </div>
              <div className="session-launch">
                <section className="resume-session">
                  <span aria-hidden="true" className="home-disc" />
                  <div className="resume-content">
                    <span className="library-caption">{lastPath ? 'Last opened' : 'Your workspace'}</span>
                    <h2 title={lastTitle}>{lastPath ? lastTitle : 'Start a session'}</h2>
                    {!lastPath && <button type="button" disabled={busy} onClick={() => {nameRef.current?.focus(); nameRef.current?.select();}}>
                      Name your project <ArrowRight size={15}/></button>}
                    {lastPath && <button type="button" disabled={busy} onClick={() => void openPath(lastPath)}>
                      Resume project <ArrowRight size={15}/></button>}
                  </div>
                </section>
                <form className="create-session" onSubmit={e => { e.preventDefault(); void handleCreateProject(); }}>
                  <h2>New project</h2>
                  <label>Name<input ref={nameRef} value={newProjectName} placeholder="Project name" required
                    onChange={e => setNewProjectName(e.target.value)}/></label>
                  <div className="create-session-bottom">
                    <label>Start from<select value={selectedTemplateDir ?? ''} onChange={e => setSelectedTemplateDir(e.target.value || null)}>
                      <option value="">Empty session</option>
                      {templates.map(t => <option key={t.bundle_dir} value={t.bundle_dir}>{t.title}</option>)}
                    </select></label>
                    <button className="library-primary" disabled={busy || !newProjectName.trim()}><Plus size={15}/>Create project</button>
                  </div>
                </form>
              </div>
              {restartAction}

              <section aria-label="Saved sessions">
                <div className="library-tools">
                  <div className="library-tabs">{(['projects','templates'] as const).map(tab =>
                    <button key={tab} disabled={busy} aria-pressed={filter === tab} onClick={() => changeTab(tab)}>
                      {tab === 'projects' ? 'Projects' : 'Templates'} <span>{tab === 'projects' ? projects.length : templates.length}</span>
                    </button>)}
                    {isTauriRuntime() && <button disabled={busy} aria-pressed={filter === 'recovery'} onClick={() => changeTab('recovery')}>
                      Recovery{recoveryError && <span title={recoveryError}>!</span>}
                    </button>}
                    {isTauriRuntime() && <button disabled={busy} aria-pressed={filter === 'trash'} onClick={() => changeTab('trash')}>
                      Trash
                    </button>}
                  </div>
                  {filter !== 'recovery' && filter !== 'trash' && <><label className="library-search"><Search size={14}/><input type="search" aria-label="Search library"
                    placeholder="Search library" value={searchQuery} onChange={e => setSearchQuery(e.target.value)}/></label>
                  <button type="button" onClick={changeLayout} title="Toggle project cards">{cardView ? 'List view' : 'Card view'}</button>
                  <select aria-label="Sort sessions" value={sortBy} onChange={e => setSortBy(e.target.value as HubSort)}>
                    <option value="recent">Last saved</option><option value="name">Name A–Z</option><option value="bpm">Tempo</option>
                  </select></>}
                </div>
                {moveNotice && <div className="library-notice">
                  <span role="status">{moveNotice.message}</span>
                  {moveNotice.moved && <button type="button" disabled={busy} onClick={() => changeTab('trash')}>View Trash</button>}
                  <button type="button" aria-label="Dismiss library message" onClick={() => setMoveNotice(null)}>Dismiss</button>
                </div>}
                {filter === 'trash' ? <WorkspaceTrashPanel key={workspace.projects_root} busy={busy} onRestore={restoreItem}/> :
                  filter === 'recovery' ? <EditRecoveryPanel busy={busy} setBusy={setBusy}/> :
                  filteredItems.length === 0 ? <div className="library-empty"><FolderOpen size={26}/>
                  <h3>{searchQuery ? 'No matches' : filter === 'projects' ? 'No saved projects yet' : 'No templates yet'}</h3>
                  {searchQuery && <button onClick={() => setSearchQuery('')}>Clear search</button>}
                </div> : <ul className={cardView ? "session-list session-cards" : "session-list"}>
                  {filteredItems.map(item => {
                    const choose = () => {
                      setConfirmTrash(null);
                      if (!item.is_template) { void openPath(item.bundle_dir); return; }
                      setSelectedTemplateDir(item.bundle_dir);
                      nameRef.current?.focus(); nameRef.current?.select();
                    };
                    const path = normalizePath(item.bundle_dir);
                    const pinned = pins.has(path);
                    const removable = canMoveWorkspaceItem(workspace.projects_root, item, currentBundleDir);
                    return <li key={item.bundle_dir}>
                      <button className="session-row" disabled={busy} onClick={choose} title={item.bundle_dir}>
                        <span className="session-icon" style={{'--record-hue': String([...item.title].reduce((n,c)=>n+c.charCodeAt(0)*7,0)%360)} as React.CSSProperties}>
                          {item.is_template ? <Layers size={19}/> : <Music2 size={19}/>}
                        </span>
                        <span className="session-name"><strong>{item.title}</strong><small>{item.track_count} tracks · {item.region_count} clips</small></span>
                        <span className="session-music">{item.bpm} BPM<small>{item.key_root} {item.key_scale}</small></span>
                        <time dateTime={item.saved_at}>{formatSavedStamp(item.saved_at)}</time><ArrowRight size={14}/>
                      </button>
                      <div className="session-actions">
                        <button type="button" disabled={busy} className="session-pin" aria-pressed={pinned}
                          aria-label={'Pin ' + item.title} title={pinned ? 'Unpin from top' : 'Pin to top'} onClick={() => togglePin(path)}>
                          <Pin size={15} fill={pinned ? 'currentColor' : 'none'}/>
                        </button>
                        <button type="button" title="Show in folder" aria-label={'Show '+item.title+' in folder'} onClick={() => void engineBridge.openPathInExplorer(item.bundle_dir)}><FolderOpen size={15}/></button>
                        {removable && <button type="button" disabled={busy} title="Move to Trash" aria-label={'Move '+item.title+' to Trash'}
                          aria-expanded={confirmTrash === item} onClick={() => {
                            // Don't let a previous action's transient banner cover the confirmation.
                            clearToast();
                            setConfirmTrash(item);
                          }}><Trash2 size={14}/></button>}
                      </div>
                      {removable && confirmTrash === item && <div ref={confirmation} className="library-confirm" role="group" aria-label={'Confirm moving ' + item.title + ' to Trash'}>
                        <p><strong>Move “{item.title}” to Trash?</strong> Close it in other windows first. You can restore {item.name} and its files from Trash.</p>
                        <button type="button" autoFocus disabled={busy} onClick={() => setConfirmTrash(null)}>Cancel</button>
                        <button type="button" disabled={busy} onClick={() => void removeConfirmed(item)}>Move to Trash</button>
                      </div>}
                    </li>;
                  })}
                </ul>}
              </section>
              <details className="library-settings" inert={busy}><summary>Workspace &amp; session tools</summary>
                <div><button onClick={()=>setOpen(true,'setup')}>Change projects folder</button>
                  <button onClick={()=>void engineBridge.openPathInExplorer(workspace.projects_root!)}>Show projects folder</button>
                  <button onClick={()=>{setOpen(false);void saveCurrentProject();}}>Save session</button>
                  <button onClick={()=>{setOpen(false);openSaveModal('save-as');}}>Save as…</button>
                  <button onClick={()=>{setOpen(false);openSaveModal('save-copy');}}>Save copy…</button></div>
                <form onSubmit={e=>{e.preventDefault();void handleSaveAsTemplate();}}>
                  <input aria-label="Template name" value={templateSaveName} onChange={e=>setTemplateSaveName(e.target.value)} placeholder={projectTitle+' Template'}/>
                  <button disabled={busy}>Save session as template</button>
                </form>
              </details>
            </div>
            <div className="home-feed" ref={newsRef} tabIndex={-1}>
              <StudioNews busy={busy}/>
            </div>
          </div>
        </div>
      )}
    </StudioModalShell>
  );
};
