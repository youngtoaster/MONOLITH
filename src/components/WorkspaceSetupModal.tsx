import React, { useEffect, useState } from 'react';
import {
  FolderOpen,
  FolderPlus,
  HardDrive,
  Layers,
  Plus,
  Save,
  Trash2,
  X,
  ArrowRight,
  Music2,
  Settings2,
} from 'lucide-react';
import brandEmblem from '../assets/brand/monolith-emblem.png';
import brandLockup from '../assets/brand/monolith-lockup.png';
import brandWordmark from '../assets/brand/monolith-wordmark.png';
import { engineBridge, isTauriRuntime } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';
import { WorkspaceBundleSummary } from '../types/daw';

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
  const saveProjectAsTemplate = useDawStore((s) => s.saveProjectAsTemplate);
  const deleteWorkspaceBundle = useDawStore((s) => s.deleteWorkspaceBundle);
  const showToast = useDawStore((s) => s.showToast);

  const [folderInput, setFolderInput] = useState('');
  const [installTemplates, setInstallTemplates] = useState(true);
  const [selectedTemplateDir, setSelectedTemplateDir] = useState<string | null>(null);
  const [newProjectName, setNewProjectName] = useState('Untitled Session');
  const [templateSaveName, setTemplateSaveName] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [confirmDeleteDir, setConfirmDeleteDir] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !workspace) return;
    setFolderInput(workspace.projects_root ?? workspace.suggested_default);
    if (workspace.templates.length > 0 && !selectedTemplateDir) {
      setSelectedTemplateDir(workspace.templates[0].bundle_dir);
    }
    setErrorMsg(null);
  }, [open, workspace, selectedTemplateDir]);

  if (!open) return null;

  const isSetupView = mode === 'setup' || !workspace?.projects_root;

  const handleBrowseFolder = async () => {
    const chosen = await engineBridge.pickFolder(
      'Select Monolith Projects Folder',
      folderInput || workspace?.suggested_default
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
      setOpen(true, 'hub');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateProject = async () => {
    const name = newProjectName.trim();
    if (!name) {
      setErrorMsg('Enter a project name.');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      await createProjectFromTemplate(selectedTemplateDir, name);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleOpenBundle = async (item: WorkspaceBundleSummary) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      await openProjectBundle(item.bundle_dir);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleBrowseAnyBundle = async () => {
    const picked = await engineBridge.pickMonoBundle(workspace?.projects_root ?? undefined);
    if (!picked) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      await openProjectBundle(picked);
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

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-[820px] bg-[#131417] border border-[#2C303A] rounded-lg shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="h-12 px-5 bg-[#181A1F] border-b border-[#252830] flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <img src={brandEmblem} alt="" className="w-6 h-6 rounded-[5px] object-contain shrink-0" />
            <img src={brandWordmark} alt="MONOLITH" className="h-3 w-auto object-contain shrink-0" />
            <span className="text-[11px] font-mono text-[#7C8292] pl-1 border-l border-[#2C303A]">
              {isSetupView ? 'Workspace Setup' : 'Projects & Templates'}
            </span>
          </div>
          {workspace?.projects_root ? (
            <button
              onClick={() => setOpen(false)}
              className="w-7 h-7 rounded flex items-center justify-center text-[#8B91A0] hover:text-[#F1F2F4] hover:bg-[#23262E]"
              title="Close Workspace Hub"
            >
              <X size={15} />
            </button>
          ) : (
            <button
              onClick={() => {
                setOpen(false);
                showToast('Working in scratch session — set Projects Folder anytime via Projects');
              }}
              className="px-2.5 py-1 rounded text-[11px] font-medium text-[#8B91A0] hover:text-[#F1F2F4] hover:bg-[#23262E]"
            >
              Skip for now
            </button>
          )}
        </div>

        <div className="p-5 overflow-y-auto flex-1 space-y-5">
          {errorMsg && (
            <div className="px-3 py-2 rounded bg-[#E04F5F]/12 border border-[#E04F5F]/40 text-[#F48B96] text-[12px]">
              {errorMsg}
            </div>
          )}

          {isSetupView ? (
            <div className="space-y-4">
              <div className="flex items-center gap-4 p-3.5 rounded-md bg-[#0E1014] border border-[#242832]">
                <img
                  src={brandLockup}
                  alt="MONOLITH Studio"
                  className="h-24 w-auto rounded-[8px] object-contain shrink-0"
                />
                <div className="min-w-0">
                  <h2 className="text-[15.5px] font-semibold text-[#F1F2F4]">
                    Choose where MONOLITH stores your projects, templates, and audio
                  </h2>
                  <p className="mt-1 text-[12px] text-[#9BA1AF] leading-relaxed">
                    MONOLITH runs 100% offline. Every session lives inside its own portable{' '}
                    <code className="font-mono text-[#E59A3C]">.mono</code> bundle folder containing
                    multi-track recordings, waveform caches, and MIDI data.
                  </p>
                </div>
              </div>

              <div className="bg-[#0D0E11] border border-[#252830] rounded p-3.5 space-y-2.5">
                <label className="block text-[10.5px] font-semibold uppercase tracking-[0.08em] text-[#8B91A0]">
                  Projects Root Directory
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={folderInput}
                    onChange={(e) => setFolderInput(e.target.value)}
                    placeholder="C:\Users\...\Documents\Monolith Projects"
                    className="flex-1 h-9 px-3 rounded bg-[#15171C] border border-[#2D313B] text-[12px] font-mono text-[#F1F2F4] focus:outline-none focus:border-[#E59A3C]"
                  />
                  <button
                    onClick={handleBrowseFolder}
                    disabled={!isTauriRuntime()}
                    className="h-9 px-3 rounded bg-[#21242D] hover:bg-[#2A2E39] border border-[#343846] text-[12px] font-medium text-[#E4E7EE] flex items-center gap-1.5 disabled:opacity-40"
                  >
                    <FolderOpen size={14} className="text-[#E59A3C]" />
                    Browse...
                  </button>
                </div>
                <div className="grid grid-cols-4 gap-2 pt-1 text-[11px] font-mono text-[#7C8292]">
                  <div className="px-2.5 py-1.5 rounded bg-[#14161B] border border-[#21242C]">
                    <span className="text-[#E59A3C]">Projects/</span> — .mono sessions
                  </div>
                  <div className="px-2.5 py-1.5 rounded bg-[#14161B] border border-[#21242C]">
                    <span className="text-[#38B2C4]">Templates/</span> — Starters
                  </div>
                  <div className="px-2.5 py-1.5 rounded bg-[#14161B] border border-[#21242C]">
                    <span className="text-[#45C486]">Bounces/</span> — Masters
                  </div>
                  <div className="px-2.5 py-1.5 rounded bg-[#14161B] border border-[#21242C]">
                    <span className="text-[#9B72CF]">Library/</span> — Local Audio
                  </div>
                </div>
              </div>

              <label className="flex items-start gap-2.5 p-3 rounded bg-[#16181E] border border-[#262A34] cursor-pointer hover:border-[#3A3F4D]">
                <input
                  type="checkbox"
                  checked={installTemplates}
                  onChange={(e) => setInstallTemplates(e.target.checked)}
                  className="mt-0.5 accent-[#E59A3C]"
                />
                <div>
                  <div className="text-[12.5px] font-medium text-[#F1F2F4]">
                    Install 4 Offline Starter Templates (Recommended)
                  </div>
                  <div className="text-[11.5px] text-[#8B91A0] mt-0.5">
                    Creates Empty Studio, Vocal + Beat Trap (with synthesized 142 BPM 24-bit WAV loop),
                    Beat &amp; 808 Lab (3 MIDI instrument tracks), and Mastering Suite.
                  </div>
                </div>
              </label>

              <div className="flex items-center justify-between pt-2">
                {workspace?.projects_root ? (
                  <button
                    onClick={() => setOpen(true, 'hub')}
                    className="h-9 px-3.5 rounded bg-[#1D2027] hover:bg-[#252932] text-[12px] text-[#C8CDD8]"
                  >
                    Back to Projects Hub
                  </button>
                ) : (
                  <div />
                )}
                <button
                  onClick={handleInitFolder}
                  disabled={busy}
                  className="h-9 px-4 rounded bg-[#E59A3C] hover:bg-[#EEAC54] text-[#0C0C0E] text-[12.5px] font-bold flex items-center gap-2 disabled:opacity-50"
                >
                  {busy ? 'Creating Workspace...' : 'Initialize Projects Folder'}
                  <ArrowRight size={14} />
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              {/* Active Root Strip */}
              <div className="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded bg-[#0D0E11] border border-[#242730]">
                <div className="min-w-0">
                  <div className="text-[10px] uppercase tracking-[0.08em] text-[#7D8494]">
                    Projects Folder
                  </div>
                  <div className="text-[12px] font-mono text-[#E4E7EE] truncate">
                    {workspace.projects_root}
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    onClick={() =>
                      workspace.projects_root &&
                      void engineBridge.openPathInExplorer(workspace.projects_root)
                    }
                    className="h-8 px-2.5 rounded bg-[#1C1F26] hover:bg-[#262A33] border border-[#2E3340] text-[11px] font-medium text-[#D5DAE4] flex items-center gap-1.5"
                  >
                    <FolderOpen size={13} className="text-[#38B2C4]" />
                    Open Folder
                  </button>
                  <button
                    onClick={() => setOpen(true, 'setup')}
                    className="h-8 px-2.5 rounded bg-[#1C1F26] hover:bg-[#262A33] border border-[#2E3340] text-[11px] font-medium text-[#D5DAE4] flex items-center gap-1.5"
                  >
                    <Settings2 size={13} className="text-[#E59A3C]" />
                    Change Location
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* New Project From Template */}
                <div className="bg-[#16181D] border border-[#262A34] rounded-md p-3.5 flex flex-col space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-bold uppercase tracking-[0.08em] text-[#F1F2F4] flex items-center gap-1.5">
                      <FolderPlus size={14} className="text-[#E59A3C]" />
                      New Project From Template
                    </span>
                    <span className="text-[10px] font-mono text-[#7D8494]">
                      {workspace.templates.length} templates
                    </span>
                  </div>

                  <div>
                    <label className="block text-[10.5px] text-[#8B91A0] mb-1">Project Name</label>
                    <input
                      type="text"
                      value={newProjectName}
                      onChange={(e) => setNewProjectName(e.target.value)}
                      className="w-full h-8 px-2.5 rounded bg-[#0E1014] border border-[#2A2E38] text-[12px] text-[#F1F2F4] focus:outline-none focus:border-[#E59A3C]"
                    />
                  </div>

                  <div className="flex-1 max-h-[210px] overflow-y-auto space-y-1.5 pr-0.5">
                    {workspace.templates.map((tpl) => {
                      const active = selectedTemplateDir === tpl.bundle_dir;
                      return (
                        <button
                          key={tpl.bundle_dir}
                          onClick={() => setSelectedTemplateDir(tpl.bundle_dir)}
                          className={`w-full text-left p-2.5 rounded border flex items-center justify-between transition-colors ${
                            active
                              ? 'bg-[#20242E] border-[#E59A3C] text-[#F1F2F4]'
                              : 'bg-[#111317] border-[#242832] text-[#B8BECB] hover:border-[#343A48]'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="text-[12px] font-semibold truncate">{tpl.title}</div>
                            <div className="text-[10.5px] font-mono text-[#7D8494]">
                              {tpl.bpm} BPM · {tpl.key_root} {tpl.key_scale} · {tpl.track_count} tracks
                            </div>
                          </div>
                          <Layers
                            size={13}
                            className={active ? 'text-[#E59A3C] shrink-0' : 'text-[#5A6070] shrink-0'}
                          />
                        </button>
                      );
                    })}
                    <button
                      onClick={() => setSelectedTemplateDir(null)}
                      className={`w-full text-left p-2 rounded border text-[11px] flex items-center gap-1.5 ${
                        selectedTemplateDir === null
                          ? 'bg-[#20242E] border-[#E59A3C] text-[#F1F2F4]'
                          : 'bg-[#111317] border-[#242832] text-[#8B91A0] hover:border-[#343A48]'
                      }`}
                    >
                      <Plus size={12} />
                      Blank Multi-Track Session
                    </button>
                  </div>

                  <button
                    onClick={handleCreateProject}
                    disabled={busy}
                    className="h-9 w-full rounded bg-[#E59A3C] hover:bg-[#EEAC54] text-[#0C0C0E] text-[12px] font-bold flex items-center justify-center gap-1.5 disabled:opacity-50"
                  >
                    <Plus size={14} />
                    Create &amp; Open Project
                  </button>
                </div>

                {/* Recent Projects & Save As Template */}
                <div className="bg-[#16181D] border border-[#262A34] rounded-md p-3.5 flex flex-col space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-bold uppercase tracking-[0.08em] text-[#F1F2F4] flex items-center gap-1.5">
                      <Music2 size={14} className="text-[#38B2C4]" />
                      Saved Projects ({workspace.projects.length})
                    </span>
                    <button
                      onClick={handleBrowseAnyBundle}
                      className="text-[11px] text-[#38B2C4] hover:underline"
                    >
                      Open .mono...
                    </button>
                  </div>

                  <div className="flex-1 max-h-[180px] overflow-y-auto space-y-1.5 pr-0.5">
                    {workspace.projects.length === 0 ? (
                      <div className="py-8 text-center text-[11.5px] text-[#7D8494] border border-dashed border-[#272B35] rounded">
                        No saved projects yet — create one on the left or press Ctrl+S.
                      </div>
                    ) : (
                      workspace.projects.map((proj) => {
                        const isCurrent = currentBundleDir === proj.bundle_dir;
                        return (
                          <div
                            key={proj.bundle_dir}
                            className={`p-2 rounded border flex items-center justify-between gap-2 ${
                              isCurrent
                                ? 'bg-[#192329] border-[#38B2C4]/70'
                                : 'bg-[#111317] border-[#242832] hover:border-[#343A48]'
                            }`}
                          >
                            <button
                              onClick={() => handleOpenBundle(proj)}
                              className="min-w-0 flex-1 text-left"
                            >
                              <div className="text-[12px] font-semibold text-[#F1F2F4] truncate flex items-center gap-1.5">
                                {proj.title}
                                {isCurrent && (
                                  <span className="px-1.5 py-0.2 rounded bg-[#38B2C4]/20 text-[#38B2C4] text-[9.5px] font-mono uppercase">
                                    Active
                                  </span>
                                )}
                              </div>
                              <div className="text-[10.5px] font-mono text-[#7D8494]">
                                {proj.bpm} BPM · {proj.key_root} {proj.key_scale} · {proj.region_count} regions
                              </div>
                            </button>
                            {confirmDeleteDir === proj.bundle_dir ? (
                              <button
                                onClick={() => {
                                  setConfirmDeleteDir(null);
                                  void deleteWorkspaceBundle(proj.bundle_dir);
                                }}
                                className="px-2 py-1 rounded bg-[#E04F5F] text-white text-[10px] font-semibold shrink-0"
                              >
                                Confirm
                              </button>
                            ) : (
                              <button
                                onClick={() => setConfirmDeleteDir(proj.bundle_dir)}
                                className="w-7 h-7 rounded flex items-center justify-center text-[#7D8494] hover:text-[#E04F5F] hover:bg-[#1E2129] shrink-0"
                                title="Delete project bundle"
                              >
                                <Trash2 size={13} />
                              </button>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>

                  {/* Save Current / Save As Template */}
                  <div className="pt-2 border-t border-[#242730] space-y-2">
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => void saveCurrentProject()}
                        disabled={busy}
                        className="flex-1 h-8 px-3 rounded bg-[#21252F] hover:bg-[#2A2F3C] border border-[#343948] text-[11.5px] font-medium text-[#F1F2F4] flex items-center justify-center gap-1.5"
                      >
                        <Save size={13} className="text-[#45C486]" />
                        Save Current Project
                      </button>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        value={templateSaveName}
                        onChange={(e) => setTemplateSaveName(e.target.value)}
                        placeholder={`Template name (e.g., ${projectTitle} Template)`}
                        className="flex-1 h-8 px-2.5 rounded bg-[#0E1014] border border-[#2A2E38] text-[11.5px] text-[#F1F2F4] focus:outline-none focus:border-[#38B2C4]"
                      />
                      <button
                        onClick={handleSaveAsTemplate}
                        disabled={busy}
                        className="h-8 px-2.5 rounded bg-[#1B2A30] hover:bg-[#233740] border border-[#38B2C4]/40 text-[11px] font-semibold text-[#6FD4E2]"
                      >
                        Save Template
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
