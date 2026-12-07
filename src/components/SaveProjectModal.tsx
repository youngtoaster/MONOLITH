import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CopyPlus,
  FolderOpen,
  HardDrive,
  Save,
  X,
} from 'lucide-react';
import { engineBridge, isTauriRuntime } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';

function sanitizeBundlePreviewSlug(rawName: string): string {
  const cleaned = rawName
    .trim()
    .replace(/[<>:"/\\|?*]/g, '_')
    .trim();
  return cleaned || 'Untitled Session';
}

function parentDirOf(bundlePath: string | null): string | null {
  if (!bundlePath) return null;
  const normalized = bundlePath.replace(/[\\/]+$/, '');
  const idx = Math.max(normalized.lastIndexOf('\\'), normalized.lastIndexOf('/'));
  if (idx <= 0) return null;
  return normalized.slice(0, idx);
}

export const SaveProjectModal: React.FC = () => {
  const open = useDawStore((s) => s.saveModalOpen);
  const mode = useDawStore((s) => s.saveModalMode);
  const closeSaveModal = useDawStore((s) => s.closeSaveModal);
  const confirmSaveProject = useDawStore((s) => s.confirmSaveProject);
  const projectTitle = useDawStore((s) => s.projectTitle);
  const currentBundleDir = useDawStore((s) => s.currentBundleDir);
  const workspace = useDawStore((s) => s.workspace);

  const [nameInput, setNameInput] = useState('');
  const [targetDir, setTargetDir] = useState('');
  const [saving, setSaving] = useState(false);
  const [conflictPrompt, setConflictPrompt] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const defaultParentDir = useMemo(() => {
    const activeParent = parentDirOf(currentBundleDir);
    if (activeParent) return activeParent;
    if (workspace?.projects_root) {
      const sep = workspace.projects_root.includes('\\') ? '\\' : '/';
      return `${workspace.projects_root.replace(/[\\/]+$/, '')}${sep}Projects`;
    }
    return '';
  }, [currentBundleDir, workspace]);

  useEffect(() => {
    if (!open) return;

    const cleanBase =
      projectTitle.trim() && projectTitle.trim() !== 'Empty Studio Session'
        ? projectTitle.trim()
        : 'Untitled Session';

    const suggested =
      mode === 'first-save'
        ? cleanBase
        : mode === 'save-as'
          ? `${cleanBase} v2`
          : `${cleanBase} Copy`;

    setNameInput(suggested);
    setTargetDir(defaultParentDir);
    setSaving(false);
    setConflictPrompt(false);
    setErrorMsg(null);

    const timer = setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 30);
    return () => clearTimeout(timer);
  }, [open, mode, projectTitle, defaultParentDir]);

  if (!open) return null;

  const isFirstSave = mode === 'first-save';
  const isCopy = mode === 'save-copy';
  const heading = isFirstSave
    ? 'Name & Save Project'
    : isCopy
      ? 'Save Project Copy'
      : 'Save Project As';

  const subtitle = isFirstSave
    ? 'Name your session before writing a self-contained .mono bundle with audio stems and peaks.'
    : isCopy
      ? 'Archive a standalone .mono copy on disk while staying inside your active studio session.'
      : 'Clone your session and audio stems into a new .mono bundle and switch to it.';

  const previewSlug = sanitizeBundlePreviewSlug(nameInput);
  const sep = targetDir.includes('\\') ? '\\' : '/';
  const previewPath = targetDir
    ? `${targetDir.replace(/[\\/]+$/, '')}${sep}${previewSlug}.mono`
    : `${previewSlug}.mono`;

  const handleBrowseFolder = async () => {
    if (!isTauriRuntime()) return;
    const picked = await engineBridge.pickFolder(
      'Choose Destination Folder for .mono Project',
      targetDir || defaultParentDir || null,
    );
    if (picked) {
      setTargetDir(picked);
      setConflictPrompt(false);
      setErrorMsg(null);
    }
  };

  const handleSubmit = async (overwrite = false) => {
    const clean = nameInput.trim();
    if (!clean) {
      setErrorMsg('Enter a project name before saving.');
      return;
    }

    setSaving(true);
    setErrorMsg(null);
    try {
      await confirmSaveProject({
        mode,
        projectName: clean,
        targetParentDir: targetDir.trim() || null,
        overwrite,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.toLowerCase().includes('already exists')) {
        setConflictPrompt(true);
      }
      setErrorMsg(msg);
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !saving) closeSaveModal();
      }}
    >
      <div className="w-full max-w-[540px] bg-[#131417] border border-[#2C303A] rounded-lg shadow-2xl overflow-hidden flex flex-col">
        {/* Header */}
        <div className="h-12 px-5 bg-[#181A1F] border-b border-[#252830] flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            {isCopy ? (
              <CopyPlus size={15} className="text-[#E59A3C]" />
            ) : (
              <Save size={15} className="text-[#38B2C4]" />
            )}
            <span className="text-[12px] font-bold tracking-[0.08em] uppercase text-[#F1F2F4]">
              {heading}
            </span>
          </div>
          <button
            onClick={closeSaveModal}
            disabled={saving}
            className="w-8 h-8 rounded flex items-center justify-center text-[#8B91A0] hover:text-[#F1F2F4] hover:bg-[#23262E] disabled:opacity-40"
            title="Close"
          >
            <X size={15} />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4">
          <p className="text-[12px] text-[#B4BAC6] leading-relaxed">{subtitle}</p>

          <div>
            <label
              htmlFor="monolith-project-name-input"
              className="block text-[10px] font-bold uppercase tracking-[0.08em] text-[#8B91A0] mb-1.5"
            >
              Project Name
            </label>
            <input
              ref={inputRef}
              id="monolith-project-name-input"
              type="text"
              value={nameInput}
              disabled={saving}
              onChange={(e) => {
                setNameInput(e.target.value);
                setConflictPrompt(false);
                setErrorMsg(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !saving) {
                  void handleSubmit(false);
                }
              }}
              placeholder="e.g. Late Night 808 Session"
              className="w-full h-10 px-3 rounded bg-[#0C0D10] border border-[#2A2E38] text-[13px] font-medium text-[#F1F2F4] placeholder-[#5A606E] focus:outline-none focus:border-[#38B2C4]"
            />
          </div>

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-[10px] font-bold uppercase tracking-[0.08em] text-[#8B91A0]">
                Destination Folder
              </span>
              {defaultParentDir && targetDir !== defaultParentDir && (
                <button
                  type="button"
                  onClick={() => {
                    setTargetDir(defaultParentDir);
                    setConflictPrompt(false);
                    setErrorMsg(null);
                  }}
                  className="text-[10px] font-medium text-[#38B2C4] hover:underline"
                >
                  Reset to Default
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <div className="flex-1 h-9 px-3 rounded bg-[#0C0D10] border border-[#23262E] flex items-center gap-2 overflow-hidden">
                <HardDrive size={13} className="text-[#8B91A0] shrink-0" />
                <span className="text-[11px] font-mono text-[#D5DAE4] truncate">
                  {targetDir || 'Workspace Projects Folder'}
                </span>
              </div>
              {isTauriRuntime() && (
                <button
                  type="button"
                  onClick={() => void handleBrowseFolder()}
                  disabled={saving}
                  className="h-9 px-3 rounded bg-[#23262E] hover:bg-[#2C303A] border border-[#323743] text-[11px] font-medium text-[#F1F2F4] flex items-center gap-1.5 shrink-0 disabled:opacity-40"
                >
                  <FolderOpen size={13} />
                  Browse
                </button>
              )}
            </div>
          </div>

          {/* Bundle Output Preview */}
          <div className="rounded bg-[#0D0E12] border border-[#23262E] px-3 py-2.5">
            <div className="text-[10px] font-bold uppercase tracking-[0.08em] text-[#7D8596] mb-1">
              Output .mono Bundle Path
            </div>
            <div className="text-[11px] font-mono text-[#38B2C4] break-all">{previewPath}</div>
          </div>

          {errorMsg && (
            <div
              className={`rounded border px-3 py-2.5 flex items-start gap-2.5 ${
                conflictPrompt
                  ? 'bg-[#261D12] border-[#E59A3C]/50 text-[#F4D5A6]'
                  : 'bg-[#271416] border-[#F05252]/40 text-[#FCA5A5]'
              }`}
            >
              <AlertTriangle size={14} className="shrink-0 mt-0.5" />
              <div className="flex-1 text-[11px] leading-relaxed">
                <div className="font-semibold">{errorMsg}</div>
                {conflictPrompt && (
                  <div className="mt-2 flex items-center gap-2">
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => void handleSubmit(true)}
                      className="h-7 px-3 rounded bg-[#E59A3C] hover:bg-[#EEAA54] text-[#08090E] text-[11px] font-bold"
                    >
                      Overwrite Existing Bundle
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => {
                        setConflictPrompt(false);
                        setErrorMsg(null);
                        inputRef.current?.focus();
                        inputRef.current?.select();
                      }}
                      className="h-7 px-2.5 rounded bg-[#23262E] text-[#F1F2F4] text-[11px]"
                    >
                      Rename
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 bg-[#181A1F] border-t border-[#252830] flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={saving}
            onClick={closeSaveModal}
            className="h-9 px-4 rounded bg-[#23262E] hover:bg-[#2C303A] text-[12px] font-medium text-[#D5DAE4] disabled:opacity-40"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={saving || !nameInput.trim()}
            onClick={() => void handleSubmit(false)}
            className="h-9 px-5 rounded bg-[#38B2C4] hover:bg-[#49C2D4] text-[#08090E] text-[12px] font-bold flex items-center gap-1.5 disabled:opacity-40"
          >
            <Check size={14} />
            {saving
              ? 'Saving...'
              : isCopy
                ? 'Save Copy'
                : isFirstSave
                  ? 'Save Project'
                  : 'Save As'}
          </button>
        </div>
      </div>
    </div>
  );
};
