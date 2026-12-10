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
import { StudioModalShell } from './StudioModalShell';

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

export const SaveProjectModal = ({ onSaved, onCancelled }: { onSaved: () => void; onCancelled: () => void }) => {
  const open = useDawStore((s) => s.saveModalOpen);
  const mode = useDawStore((s) => s.saveModalMode);
  const dismiss = useDawStore((s) => s.closeSaveModal);
  const closeSaveModal = () => { onCancelled(); dismiss(); };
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
      onSaved();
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
    <StudioModalShell
      open={open}
      onClose={closeSaveModal}
      closeDisabled={saving}
      maxWidthClass="max-w-[540px]"
      zIndexClass="z-[60]"
      ariaLabel={heading}
      accent={isCopy ? 'amber' : 'cyan'}
      icon={
        isCopy ? (
          <CopyPlus size={15} className="text-[#E59A3C]" />
        ) : (
          <Save size={15} className="text-[#38B2C4]" />
        )
      }
      title={heading}
      subtitle={subtitle}
      footer={
        <>
          <div className="text-[10.5px] font-mono text-[#848C9E]">
            Self-contained .mono session bundle
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={closeSaveModal}
              className="h-9 px-4 rounded-[7px] hw-keycap border border-white/[0.08] text-[12px] font-medium text-[#D5DAE4] hover:text-white disabled:opacity-40"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving || !nameInput.trim()}
              onClick={() => void handleSubmit(false)}
              className="h-9 px-5 rounded-[7px] bg-[#38B2C4] hover:bg-[#49C2D4] text-[#08090E] text-[12px] font-bold flex items-center gap-1.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.28)] disabled:opacity-40 transition-colors"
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
        </>
      }
    >
      <div>
        <label
          htmlFor="monolith-project-name-input"
          className="block text-[10px] font-bold uppercase tracking-[0.09em] text-[#8E96A8] mb-1.5"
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
          className="w-full h-10 px-3.5 rounded-[7px] hw-well border border-white/[0.09] text-[13px] font-medium text-studio-ink placeholder-[#5A606E] focus:outline-none focus:border-[#38B2C4]"
        />
      </div>

      <div>
        <div className="flex items-center justify-between mb-1.5">
          <span className="text-[10px] font-bold uppercase tracking-[0.09em] text-[#8E96A8]">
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
              className="text-[10.5px] font-medium text-[#38B2C4] hover:underline"
            >
              Reset to Default
            </button>
          )}
        </div>
        <div className="flex items-center gap-2">
          <div className="flex-1 h-9 px-3 rounded-[7px] hw-well border border-white/[0.08] flex items-center gap-2 overflow-hidden">
            <HardDrive size={13} className="text-[#8E96A8] shrink-0" />
            <span className="text-[11px] font-mono text-[#D5DAE4] truncate">
              {targetDir || 'Workspace Projects Folder'}
            </span>
          </div>
          {isTauriRuntime() && (
            <button
              type="button"
              onClick={() => void handleBrowseFolder()}
              disabled={saving}
              className="h-9 px-3.5 rounded-[7px] hw-keycap border border-white/[0.09] text-[11.5px] font-semibold text-studio-ink flex items-center gap-1.5 shrink-0 disabled:opacity-40"
            >
              <FolderOpen size={13} className="text-[#E59A3C]" />
              Browse
            </button>
          )}
        </div>
      </div>

      {/* Bundle Output Preview */}
      <div className="rounded-[8px] hw-well border border-white/[0.07] px-3.5 py-2.5">
        <div className="text-[10px] font-bold uppercase tracking-[0.08em] text-[#7D8596] mb-1">
          Output .mono Bundle Path
        </div>
        <div className="text-[11px] font-mono text-[#69CDDC] break-all">{previewPath}</div>
      </div>

      {errorMsg && (
        <div
          className={`rounded-[8px] border px-3.5 py-2.5 flex items-start gap-2.5 ${
            conflictPrompt
              ? 'bg-[#261D12] border-[#E59A3C]/50 text-[#F4D5A6]'
              : 'bg-[#D64550]/14 border-[#D64550]/45 text-[#FCA5A5]'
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
                  className="h-7 px-3 rounded-[5px] bg-[#E59A3C] hover:bg-[#EEAA54] text-[#08090E] text-[11px] font-bold"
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
                  className="h-7 px-2.5 rounded-[5px] hw-keycap border border-white/[0.09] text-studio-ink text-[11px]"
                >
                  Rename
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </StudioModalShell>
  );
};
