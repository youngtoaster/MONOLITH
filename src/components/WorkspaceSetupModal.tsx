import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  Check,
  Clock,
  CopyPlus,
  ExternalLink,
  FilePlus2,
  FolderOpen,
  FolderPlus,
  HardDrive,
  Layers,
  Music2,
  Plus,
  Save,
  Search,
  Settings2,
  Trash2,
} from 'lucide-react';
import brandEmblem from '../assets/brand/monolith-emblem.png';
import brandLockup from '../assets/brand/monolith-lockup.png';
import brandWordmark from '../assets/brand/monolith-wordmark.png';
import { engineBridge, isTauriRuntime } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';
import type { WorkspaceBundleSummary } from '../types/daw';
import { StudioModalShell } from './StudioModalShell';

type HubFilter = 'all' | 'projects' | 'templates';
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
  const projectTitle = useDawStore((s) => s.projectTitle);
  const currentBundleDir = useDawStore((s) => s.currentBundleDir);

  const initializeProjectsFolder = useDawStore((s) => s.initializeProjectsFolder);
  const createProjectFromTemplate = useDawStore((s) => s.createProjectFromTemplate);
  const openProjectBundle = useDawStore((s) => s.openProjectBundle);
  const saveCurrentProject = useDawStore((s) => s.saveCurrentProject);
  const openSaveModal = useDawStore((s) => s.openSaveModal);
  const saveProjectAsTemplate = useDawStore((s) => s.saveProjectAsTemplate);
  const deleteWorkspaceBundle = useDawStore((s) => s.deleteWorkspaceBundle);
  const showToast = useDawStore((s) => s.showToast);

  const [folderInput, setFolderInput] = useState('');
  const [installTemplates, setInstallTemplates] = useState(true);
  const [selectedTemplateDir, setSelectedTemplateDir] = useState<string | null>(null);
  const [newProjectName, setNewProjectName] = useState('Untitled Session');
  const [templateSaveName, setTemplateSaveName] = useState('');
  const [filter, setFilter] = useState<HubFilter>('all');
  const [sortBy, setSortBy] = useState<HubSort>('recent');
  const [searchQuery, setSearchQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [confirmDeleteDir, setConfirmDeleteDir] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !workspace) return;
    setFolderInput(workspace.projects_root ?? workspace.suggested_default);
    setErrorMsg(null);
    setConfirmDeleteDir(null);
  }, [open, workspace]);

  const [page, setPage] = useState<'home' | 'library'>('home');
  const [recovery, setRecovery] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    let active = true;
    setPage('home');
    setRecovery(null);
    if (isTauriRuntime() && !currentBundleDir) {
      void engineBridge.loadRecoverySession().then(value => {
        if (active) setRecovery(value);
      }).catch(() => {});
    }
    return () => { active = false; };
  }, [open, currentBundleDir]);
  const projects = workspace?.projects ?? [];
  const templates = workspace?.templates ?? [];

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list: WorkspaceBundleSummary[] =
      filter === 'projects'
        ? [...projects]
        : filter === 'templates'
          ? [...templates]
          : [...projects, ...templates];

    const matching = q
      ? list.filter((item) => {
          const hay = `${item.title} ${item.name} ${item.key_root} ${item.key_scale} ${item.bpm}`.toLowerCase();
          return hay.includes(q);
        })
      : list;

    matching.sort((a, b) => {
      if (sortBy === 'name') return a.title.localeCompare(b.title);
      if (sortBy === 'bpm') return b.bpm - a.bpm;
      const ta = Date.parse(a.saved_at) || 0;
      const tb = Date.parse(b.saved_at) || 0;
      if (tb !== ta) return tb - ta;
      return a.is_template === b.is_template ? 0 : a.is_template ? 1 : -1;
    });
    return matching;
  }, [projects, templates, filter, sortBy, searchQuery]);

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

  const handleCreateProject = async (overrideTemplateDir?: string | null) => {
    const name = newProjectName.trim();
    if (!name) {
      setErrorMsg('Enter a project name before creating.');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      await createProjectFromTemplate(
        overrideTemplateDir !== undefined ? overrideTemplateDir : selectedTemplateDir,
        name,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const openPath = async (path: string) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      await openProjectBundle(path);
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
      await useDawStore.getState().openProjectPath(picked, folder && !/\.mono$/i.test(picked));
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
    try {
      await saveProjectAsTemplate(name);
      setTemplateSaveName('');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const selectedTemplateObj =
    templates.find((t) => t.bundle_dir === selectedTemplateDir) ?? null;

  return (
    <StudioModalShell
      open={open}
      onClose={
        workspace?.projects_root
          ? () => setOpen(false)
          : () => {
              setOpen(false);
              showToast('Working in scratch session — set Projects Folder anytime via Projects');
            }
      }
      ariaLabel={isSetupView ? 'MONOLITH Workspace Setup' : 'MONOLITH Projects & Templates'}
      maxWidthClass={isSetupView ? 'max-w-[780px]' : 'max-w-[1040px]'}
      heightClass={isSetupView ? 'max-h-[90vh]' : 'h-[min(86vh,720px)]'}
      accent={isSetupView ? 'amber' : 'cyan'}
      icon={<img src={brandEmblem} alt="" className="w-5 h-5 object-contain" />}
      title={
        <span className="flex items-center gap-2.5">
          <img src={brandWordmark} alt="MONOLITH" className="h-3 w-auto object-contain" />
          <span className="h-3.5 w-px bg-white/[0.12]" />
          <span className="text-[#D4DAE4] tracking-[0.06em]">
            {isSetupView ? 'Projects folder' : page === 'home' ? 'Open a project' : 'Project library'}
          </span>
        </span>
      }
      subtitle={
        isSetupView
          ? 'Configure local offline project storage (.mono self-contained bundles)'
          : `Active session: ${projectTitle} · ${projects.length} project${projects.length === 1 ? '' : 's'} · ${templates.length} template${templates.length === 1 ? '' : 's'}`
      }
      headerRight={
        !isSetupView ? (
          <div className="flex gap-2"><button type="button" disabled={busy || !isTauriRuntime()} onClick={() => void handleBrowseAnyBundle(true)} className="hw-well rounded-md px-2 text-xs">Open folder…</button>
          <button
            type="button"
            onClick={() => void handleBrowseAnyBundle()}
            disabled={!isTauriRuntime() || busy}
            className="h-8 px-3 rounded-[6px] hw-well border border-white/[0.08] hover:border-[#38B2C4]/50 text-[11px] font-medium text-[#D5DCE6] hover:text-white flex items-center gap-1.5 transition-colors disabled:opacity-40"
          >
            <FolderOpen size={13} className="text-[#38B2C4]" />
            <span>Open file…</span>
          </button></div>
        ) : !workspace?.projects_root ? (
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              showToast('Working in scratch session — set Projects Folder anytime via Projects');
            }}
            className="h-8 px-3 rounded-[6px] hw-well border border-white/[0.08] text-[11px] font-medium text-studio-muted hover:text-white transition-colors"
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
      {errorMsg && (
        <div className="mx-6 mt-4 px-3.5 py-2.5 rounded-[7px] bg-[#D64550]/12 border border-[#D64550]/40 text-[#FCA5A5] text-[11.5px] shrink-0">
          {errorMsg}
        </div>
      )}

      {isSetupView ? (
        <div className="space-y-5">
          {/* Welcome Hero Console */}
          <div className="p-5 rounded-[10px] hw-well border border-white/[0.08] flex flex-col sm:flex-row items-center gap-5">
            <img
              src={brandLockup}
              alt="MONOLITH Studio"
              className="h-24 w-auto rounded-[8px] object-contain shrink-0"
            />
            <div className="min-w-0 text-center sm:text-left">
              <div className="text-[10px] font-mono uppercase tracking-[0.14em] text-[#E59A3C] mb-1">
                Offline-First Production Vault
              </div>
              <h2 className="text-[16px] font-semibold text-studio-ink leading-snug">
                Choose where MONOLITH stores your projects, templates, and audio stems
              </h2>
              <p className="mt-1.5 text-[12px] text-[#A2AAB8] leading-relaxed">
                Every session lives inside its own portable{' '}
                <code className="font-mono text-[#E59A3C] bg-[#E59A3C]/10 px-1.5 py-0.5 rounded">
                  .mono
                </code>{' '}
                bundle directory containing 24-bit WAV takes, peak caches, MIDI scenes, and snapshots.
              </p>
            </div>
          </div>

          {/* Root Picker & Directory Breakdown */}
          <div className="p-4 rounded-[10px] bg-[#0D0F13] border border-white/[0.08] space-y-3">
            <label className="block text-[10.5px] font-bold uppercase tracking-[0.09em] text-[#9BA3B5]">
              Projects Root Directory
            </label>
            <div className="flex items-center gap-2.5">
              <div className="flex-1 h-10 px-3.5 rounded-[7px] hw-well border border-white/[0.09] focus-within:border-[#E59A3C] flex items-center gap-2.5">
                <HardDrive size={14} className="text-[#E59A3C] shrink-0" />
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
                disabled={!isTauriRuntime()}
                className="h-10 px-4 rounded-[7px] hw-keycap border border-white/[0.09] text-[12px] font-semibold text-studio-ink flex items-center gap-2 disabled:opacity-40 shrink-0"
              >
                <FolderOpen size={14} className="text-[#E59A3C]" />
                <span>Browse...</span>
              </button>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-1 text-[11px] font-mono">
              {[
                { dir: 'Projects/', desc: 'Saved .mono sessions', color: 'text-[#E59A3C]' },
                { dir: 'Templates/', desc: 'Starter racks & chains', color: 'text-[#38B2C4]' },
                { dir: 'Bounces/', desc: 'WAV / FLAC / MP3', color: 'text-[#45C486]' },
                { dir: 'Library/', desc: 'Local sample vault', color: 'text-[#B5C0D4]' },
              ].map((cell) => (
                <div
                  key={cell.dir}
                  className="px-3 py-2 rounded-[7px] hw-well border border-white/[0.06]"
                >
                  <div className={`font-semibold ${cell.color}`}>{cell.dir}</div>
                  <div className="text-[10px] text-[#8E96A8] mt-0.5">{cell.desc}</div>
                </div>
              ))}
            </div>
          </div>

          <label className="flex items-start gap-3 p-4 rounded-[10px] bg-[#14171E] border border-white/[0.08] cursor-pointer hover:border-[#E59A3C]/40 transition-colors">
            <input
              type="checkbox"
              checked={installTemplates}
              onChange={(e) => setInstallTemplates(e.target.checked)}
              className="mt-1 accent-[#E59A3C] w-4 h-4"
            />
            <div>
              <div className="text-[12.5px] font-semibold text-studio-ink">
                Install 4 Offline Starter Templates (Recommended)
              </div>
              <div className="text-[11.5px] text-[#9BA3B5] mt-1 leading-relaxed">
                Provisions Empty Studio, Vocal + Beat Trap (with synthesized 142 BPM 24-bit WAV beat),
                Beat &amp; 808 Lab (MIDI instruments), and Mastering Suite ready for immediate offline use.
              </div>
            </div>
          </label>

          <div className="flex items-center justify-between pt-1">
            {workspace?.projects_root ? (
              <button
                type="button"
                onClick={() => setOpen(true, 'hub')}
                className="h-9 px-4 rounded-[7px] hw-keycap border border-white/[0.08] text-[12px] font-medium text-[#D5DCE6] hover:text-white"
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
              className="h-10 px-5 rounded-[7px] bg-[#E59A3C] hover:bg-[#EEAC54] text-[#08090E] text-[12.5px] font-bold flex items-center gap-2 shadow-[inset_0_1px_0_rgba(255,255,255,0.3)] disabled:opacity-50 transition-colors"
            >
              <span>{busy ? 'Initializing Vault...' : 'Initialize Projects Folder'}</span>
              <ArrowRight size={15} />
            </button>
          </div>
        </div>
      ) : page === 'home' ? (
          <div className="overflow-y-auto p-6 space-y-6">
            <section className="p-6 rounded-xl border border-white/10 studio-panel-bar">
              <h2 className="text-lg font-semibold mb-4">Start a session</h2>
              <label className="block mb-2" htmlFor="project-launch-name">New project name</label>
              <form className="flex gap-2" onSubmit={event => { event.preventDefault(); void handleCreateProject(null); }}>
                <input id="project-launch-name" value={newProjectName} onChange={e => setNewProjectName(e.target.value)}
                  className="hw-well rounded-md px-3 flex-1 min-w-0" />
                <button disabled={busy || !newProjectName.trim()} className="studio-plugin-editor px-5 py-3 rounded-md font-bold">New Project</button>
              </form>
            </section>
            <section className="grid gap-2">
              <h2 className="text-base font-semibold">Continue working</h2>
              {workspace?.last_opened_bundle && <button disabled={busy} className="hw-keycap rounded-md p-4 text-left" onClick={() => void openPath(workspace.last_opened_bundle!)}>
                <strong>Resume last project</strong><span className="block mt-1 opacity-75 break-all">{workspace.last_opened_bundle}</span>
              </button>}
              {recovery && <button className="hw-keycap rounded-md p-3 text-left" onClick={() => {
                const result = useDawStore.getState().importMonoBundleJson(recovery);
                if (result.ok) setOpen(false); else setErrorMsg(result.error ?? 'Could not recover session');
              }}>Restore unsaved session</button>}
              {projects.filter(item => item.bundle_dir !== workspace?.last_opened_bundle).slice(0, 5).map(item =>
                <button key={item.bundle_dir} disabled={busy} className="hw-well rounded-md p-3 text-left" onClick={() => void openPath(item.bundle_dir)}>{item.title}</button>
              )}
              <button className="hw-keycap rounded-md p-3 text-left" onClick={() => setPage('library')}>Browse all projects and templates →</button>
            </section>
          </div>
        ) : (
        <div className="project-browser flex-1 min-h-0 flex flex-col md:flex-row">
          {/* LEFT WORKSTATION RAIL */}
          <aside className="w-full md:w-[300px] shrink-0 bg-[#0D0F13] border-b md:border-b-0 md:border-r border-white/[0.08] p-4 flex flex-col justify-between gap-4 overflow-y-auto">
            <div className="space-y-4">
              {/* Navigation Views */}
              <div className="space-y-1">
                <div className="px-2 pb-1 text-[10px] font-bold uppercase tracking-[0.1em] text-[#7E8699]">
                  <button onClick={() => setPage('home')}>← Project menu</button>
                </div>
                {(
                  [
                    {
                      id: 'all',
                      label: 'All Sessions',
                      count: projects.length + templates.length,
                      icon: Layers,
                      accentClass: 'text-studio-ink',
                    },
                    {
                      id: 'projects',
                      label: 'Saved Projects',
                      count: projects.length,
                      icon: Music2,
                      accentClass: 'text-[#E59A3C]',
                    },
                    {
                      id: 'templates',
                      label: 'Starter Templates',
                      count: templates.length,
                      icon: FolderPlus,
                      accentClass: 'text-[#38B2C4]',
                    },
                  ] as const
                ).map((item) => {
                  const Icon = item.icon;
                  const active = filter === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setFilter(item.id)}
                      className={`w-full h-9 px-3 rounded-[7px] flex items-center justify-between text-[12px] font-medium transition-colors ${
                        active
                          ? 'bg-[#1A1E27] text-white shadow-[inset_0_0_0_1px_rgba(255,255,255,0.1)]'
                          : 'text-[#9CA4B5] hover:text-white hover:bg-white/[0.04]'
                      }`}
                    >
                      <span className="flex items-center gap-2.5">
                        <Icon size={14} className={active ? item.accentClass : 'text-[#6F7788]'} />
                        <span>{item.label}</span>
                      </span>
                      <span
                        className={`font-mono text-[10.5px] tabular-nums px-1.5 py-0.5 rounded ${
                          active ? 'bg-white/[0.08] text-white' : 'text-[#7A8294]'
                        }`}
                      >
                        {item.count}
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* New Project Launcher */}
              <div className="p-3.5 rounded-[9px] bg-[#13161D] border border-white/[0.08] space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-[10.5px] font-bold uppercase tracking-[0.09em] text-studio-ink">
                    New Session
                  </span>
                  <button
                    type="button"
                    onClick={() => setSelectedTemplateDir(null)}
                    className="text-[10px] font-mono text-[#38B2C4] hover:underline"
                  >
                    {selectedTemplateObj ? 'Use Blank' : 'Blank Selected'}
                  </button>
                </div>
                <input
                  type="text"
                  aria-label="New project name"
                  value={newProjectName}
                  onChange={(e) => setNewProjectName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !busy) void handleCreateProject();
                  }}
                  placeholder="Untitled Session"
                  className="w-full h-9 px-3 rounded-[6px] hw-well border border-white/[0.09] focus:border-[#E59A3C] text-[12px] font-medium text-studio-ink focus:outline-none"
                />
                <div className="px-2.5 py-1.5 rounded-[6px] hw-well border border-white/[0.06] flex items-center justify-between text-[10.5px]">
                  <span className="text-[#868E9F]">Base:</span>
                  <span className="font-mono text-[#69CDDC] truncate ml-2">
                    {selectedTemplateObj ? selectedTemplateObj.title : 'Blank Multi-Track'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => void handleCreateProject()}
                  disabled={busy}
                  className="w-full h-9 rounded-[7px] bg-[#E59A3C] hover:bg-[#EEAC54] text-[#08090E] text-[12px] font-bold flex items-center justify-center gap-1.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.28)] disabled:opacity-50 transition-colors"
                >
                  <Plus size={14} />
                  <span>Create &amp; Open Session</span>
                </button>
              </div>

              {/* Active Session Save Tools */}
              <div className="p-3.5 rounded-[9px] bg-[#13161D] border border-white/[0.08] space-y-2">
                <div className="text-[10px] font-bold uppercase tracking-[0.09em] text-[#8E96A8]">
                  Active Studio Session
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={() => void saveCurrentProject()}
                    disabled={busy}
                    className="h-8 px-2.5 rounded-[6px] hw-keycap border border-[#45C486]/35 hover:border-[#45C486]/65 text-[11.5px] font-semibold text-[#7CE7B2] flex items-center justify-center gap-1.5 transition-colors disabled:opacity-45"
                  >
                    <Save size={13} />
                    <span>Save</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      openSaveModal('save-as');
                    }}
                    disabled={busy}
                    className="h-8 px-2.5 rounded-[6px] hw-keycap border border-[#38B2C4]/35 hover:border-[#38B2C4]/65 text-[11.5px] font-semibold text-[#75DBEC] flex items-center justify-center gap-1.5 transition-colors disabled:opacity-45"
                  >
                    <FilePlus2 size={13} />
                    <span>Save As...</span>
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    openSaveModal('save-copy');
                  }}
                  disabled={busy}
                  className="w-full h-7 px-2.5 rounded-[6px] hw-well border border-white/[0.08] hover:border-[#E59A3C]/45 text-[10.5px] font-medium text-[#D5DCE6] hover:text-[#F5C075] flex items-center justify-center gap-1.5 transition-colors disabled:opacity-45"
                >
                  <CopyPlus size={12} className="text-[#E59A3C]" />
                  <span>Save As Copy...</span>
                </button>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={templateSaveName}
                    onChange={(e) => setTemplateSaveName(e.target.value)}
                    placeholder={`${projectTitle} Template`}
                    className="flex-1 min-w-0 h-8 px-2.5 rounded-[6px] hw-well border border-white/[0.08] focus:border-[#38B2C4] text-[11px] text-studio-ink focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={handleSaveAsTemplate}
                    disabled={busy}
                    className="h-8 px-2.5 rounded-[6px] bg-[#19282F] hover:bg-[#22353E] border border-[#38B2C4]/45 text-[10.5px] font-semibold text-[#75DBEC] shrink-0 transition-colors"
                  >
                    + Template
                  </button>
                </div>
              </div>
            </div>

            {/* Bottom Vault Location Summary */}
            <div className="p-3 rounded-[9px] hw-well border border-white/[0.07] space-y-2">
              <div className="flex items-center justify-between text-[10px] uppercase tracking-[0.08em] text-[#848C9E]">
                <span className="flex items-center gap-1.5">
                  <HardDrive size={11} className="text-[#38B2C4]" />
                  Vault Root
                </span>
                <span>Offline</span>
              </div>
              <div
                title={workspace.projects_root ?? ''}
                className="text-[10.5px] font-mono text-[#D2D8E4] truncate"
              >
                {workspace.projects_root}
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() =>
                    workspace.projects_root &&
                    void engineBridge.openPathInExplorer(workspace.projects_root)
                  }
                  className="h-7 px-2 rounded-[5px] bg-[#1A1D25] hover:bg-[#242833] border border-white/[0.08] text-[10.5px] font-medium text-[#D5DCE6] flex items-center justify-center gap-1"
                >
                  <ExternalLink size={11} className="text-[#38B2C4]" />
                  <span>Explorer</span>
                </button>
                <button
                  type="button"
                  onClick={() => setOpen(true, 'setup')}
                  className="h-7 px-2 rounded-[5px] bg-[#1A1D25] hover:bg-[#242833] border border-white/[0.08] text-[10.5px] font-medium text-[#D5DCE6] flex items-center justify-center gap-1"
                >
                  <Settings2 size={11} className="text-[#E59A3C]" />
                  <span>Change</span>
                </button>
              </div>
            </div>
          </aside>

          {/* RIGHT SESSION MATRIX */}
          <section className="flex-1 min-w-0 flex flex-col bg-[#101217]">
            {/* Search & Sort Strip */}
            <div className="px-5 py-3.5 border-b border-white/[0.07] bg-[#13151B]/90 flex flex-wrap items-center justify-between gap-3 shrink-0">
              <div className="flex-1 min-w-[200px] h-9 px-3 rounded-[7px] hw-well border border-white/[0.08] focus-within:border-[#38B2C4] flex items-center gap-2">
                <Search size={14} className="text-[#7E8699] shrink-0" />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search projects, templates, key, or BPM..."
                  className="flex-1 bg-transparent text-[12px] text-studio-ink placeholder-[#6B7385] focus:outline-none"
                />
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <span className="text-[11px] font-mono text-[#858D9F]">Sort</span>
                <select
                  aria-label="Sort sessions"
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as HubSort)}
                  className="hw-well h-9 px-2.5 rounded-[7px] border border-white/[0.08] text-[11.5px] font-medium text-[#E5E9F0]"
                >
                  <option value="recent">Recent First</option>
                  <option value="name">Name (A–Z)</option>
                  <option value="bpm">Tempo (BPM)</option>
                </select>
              </div>
            </div>

            {/* Session Cards Grid */}
            <div className="flex-1 min-h-0 overflow-y-auto p-5">
              {filteredItems.length === 0 ? (
                <div className="h-full min-h-[260px] rounded-[10px] border border-dashed border-white/[0.1] bg-[#0B0D11] flex flex-col items-center justify-center p-8 text-center">
                  <FolderOpen size={28} className="text-[#565E70] mb-3" />
                  <div className="text-[13.5px] font-semibold text-[#DCE1EC]">
                    {searchQuery ? 'No matching sessions found' : 'No saved .mono bundles yet'}
                  </div>
                  <p className="text-[11.5px] text-[#8890A2] mt-1 max-w-md">
                    {searchQuery
                      ? 'Clear your filter or create a fresh session from the left rail.'
                      : 'Create a project using the New Session panel on the left, or press Ctrl+S inside the studio.'}
                  </p>
                </div>
              ) : (
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-3.5">
                  {filteredItems.map((item) => {
                    const isCurrent = currentBundleDir === item.bundle_dir;
                    const isTemplate = item.is_template;
                    const isSelectedTpl = isTemplate && selectedTemplateDir === item.bundle_dir;
                    const isConfirmingDelete = confirmDeleteDir === item.bundle_dir;

                    return (
                      <article
                        key={item.bundle_dir}
                        className={`rounded-[10px] border p-4 flex flex-col justify-between gap-3.5 transition-all ${
                          isCurrent
                            ? 'bg-[#121D24] border-[#38B2C4]/75 shadow-[0_0_0_1px_rgba(56,178,196,0.25)]'
                            : isSelectedTpl
                              ? 'bg-[#181512] border-[#E59A3C]/70'
                              : 'bg-[#0C0E12] border-white/[0.08] hover:border-white/[0.18] hover:bg-[#101319]'
                        }`}
                      >
                        <div className="space-y-3">
                          <div className="flex items-start justify-between gap-2.5">
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2 mb-1">
                                <span
                                  className={`inline-block w-2 h-2 rounded-full shrink-0 ${
                                    isTemplate ? 'bg-[#38B2C4]' : 'bg-[#E59A3C]'
                                  }`}
                                />
                                <span
                                  className={`text-[9.5px] font-mono uppercase tracking-[0.09em] font-semibold ${
                                    isTemplate ? 'text-[#69CDDC]' : 'text-[#F2B15B]'
                                  }`}
                                >
                                  {isTemplate ? 'Template' : 'Project .mono'}
                                </span>
                                {isCurrent && (
                                  <span className="px-1.5 py-0.5 rounded bg-[#38B2C4]/22 text-[#7CE5F5] text-[9px] font-mono font-bold uppercase">
                                    Active
                                  </span>
                                )}
                                {isSelectedTpl && !isCurrent && (
                                  <span className="px-1.5 py-0.5 rounded bg-[#E59A3C]/22 text-[#F5C075] text-[9px] font-mono font-bold uppercase flex items-center gap-1">
                                    <Check size={9} /> Selected Base
                                  </span>
                                )}
                              </div>
                              <h3 className="text-[14px] font-semibold text-studio-ink truncate">
                                {item.title}
                              </h3>
                            </div>
                          </div>

                          {/* Hardware Telemetry Chips */}
                          <div className="grid grid-cols-3 gap-2 font-mono tabular-nums">
                            <div className="px-2.5 py-1.5 rounded-[6px] hw-well border border-white/[0.06]">
                              <div className="text-[9px] uppercase text-[#7C8496]">Tempo</div>
                              <div className="text-[11.5px] font-semibold text-[#F2B15B]">
                                {item.bpm} BPM
                              </div>
                            </div>
                            <div className="px-2.5 py-1.5 rounded-[6px] hw-well border border-white/[0.06]">
                              <div className="text-[9px] uppercase text-[#7C8496]">Key</div>
                              <div className="text-[11.5px] font-semibold text-[#69CDDC] truncate">
                                {item.key_root} {item.key_scale}
                              </div>
                            </div>
                            <div className="px-2.5 py-1.5 rounded-[6px] hw-well border border-white/[0.06]">
                              <div className="text-[9px] uppercase text-[#7C8496]">Layout</div>
                              <div className="text-[11.5px] font-semibold text-[#E5E9F0]">
                                {item.track_count}T · {item.region_count}R
                              </div>
                            </div>
                          </div>
                        </div>

                        {/* Card Action Footer */}
                        <div className="pt-2.5 border-t border-white/[0.07] flex items-center justify-between gap-2">
                          <span className="text-[10px] font-mono text-[#7D8597] flex items-center gap-1 truncate">
                            <Clock size={10} className="shrink-0" />
                            <span>{formatSavedStamp(item.saved_at)}</span>
                          </span>

                          <div className="flex items-center gap-1.5 shrink-0">
                            {isConfirmingDelete ? (
                              <>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteDir(null)}
                                  className="h-7 px-2 rounded bg-[#1E222B] text-[10.5px] text-[#C8CDD8]"
                                >
                                  Cancel
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setConfirmDeleteDir(null);
                                    void deleteWorkspaceBundle(item.bundle_dir);
                                  }}
                                  className="h-7 px-2.5 rounded bg-[#D64550] hover:bg-[#E55863] text-white text-[10.5px] font-bold"
                                >
                                  Delete
                                </button>
                              </>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteDir(item.bundle_dir)}
                                  title="Delete bundle from disk"
                                  className="w-7 h-7 rounded-[6px] hw-well border border-white/[0.07] flex items-center justify-center text-[#7E8699] hover:text-[#F47F88] hover:border-[#D64550]/45 transition-colors"
                                >
                                  <Trash2 size={12} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void engineBridge.openPathInExplorer(item.bundle_dir)}
                                  title="Reveal .mono folder in File Explorer"
                                  className="w-7 h-7 rounded-[6px] hw-well border border-white/[0.07] flex items-center justify-center text-[#7E8699] hover:text-white hover:border-white/[0.16] transition-colors"
                                >
                                  <ExternalLink size={12} />
                                </button>
                                {isTemplate ? (
                                  <>
                                    <button
                                      type="button"
                                      onClick={() => setSelectedTemplateDir(item.bundle_dir)}
                                      className={`h-7 px-2.5 rounded-[6px] text-[10.5px] font-semibold border transition-colors ${
                                        isSelectedTpl
                                          ? 'bg-[#E59A3C]/20 border-[#E59A3C]/60 text-[#F5C075]'
                                          : 'hw-keycap border-white/[0.09] text-[#D5DCE6] hover:text-white'
                                      }`}
                                    >
                                      {isSelectedTpl ? 'Base Selected' : 'Select Base'}
                                    </button>
                                    <button
                                      type="button"
                                      disabled={busy}
                                      onClick={() => void handleCreateProject(item.bundle_dir)}
                                      className="h-7 px-3 rounded-[6px] bg-[#38B2C4] hover:bg-[#49C2D4] text-[#08090E] text-[10.5px] font-bold transition-colors disabled:opacity-45"
                                    >
                                      New From Template
                                    </button>
                                  </>
                                ) : (
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void openPath(item.bundle_dir)}
                                    className={`h-7 px-3.5 rounded-[6px] text-[11px] font-bold transition-colors disabled:opacity-45 ${
                                      isCurrent
                                        ? 'bg-[#1E2C33] border border-[#38B2C4]/55 text-[#8AE4F2]'
                                        : 'bg-[#E59A3C] hover:bg-[#EEAC54] text-[#08090E]'
                                    }`}
                                  >
                                    {isCurrent ? 'Reload' : 'Open Session'}
                                  </button>
                                )}
                              </>
                            )}
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          </section>
        </div>
      )}
    </StudioModalShell>
  );
};
