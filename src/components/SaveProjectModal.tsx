import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CopyPlus,
  FolderOpen,
  HardDrive,
  Save,
} from 'lucide-react';
import { engineBridge, isTauriRuntime } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';
import { projectFolderSlug, suggestProjectName } from '../utils/projectNames';
import { StudioModalShell } from './StudioModalShell';
import './studio-task-dialogs.css';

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

    setNameInput(suggestProjectName(projectTitle, mode, currentBundleDir));
    setTargetDir(defaultParentDir);
    setSaving(false);
    setConflictPrompt(false);
    setErrorMsg(null);

    const timer = setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 30);
    return () => clearTimeout(timer);
  }, [open, mode, projectTitle, currentBundleDir, defaultParentDir]);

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

  const previewSlug = projectFolderSlug(nameInput);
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

  const handleSubmit = async () => {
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
      });
      onSaved();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/already exists|a copy cannot replace/i.test(msg)) {
        setConflictPrompt(true);
      }
      setErrorMsg(msg);
      setSaving(false);
    }
  };

  return (
    <StudioModalShell
      open={open}
      bodyClassName="studio-task-dialog-body"
      onClose={closeSaveModal}
      closeDisabled={saving}
      maxWidthClass="max-w-[540px]"
      zIndexClass="z-[60]"
      ariaLabel={heading}
      accent={isCopy ? 'amber' : 'cyan'}
      icon={
        isCopy ? (
          <CopyPlus size={15} className="studio-task-icon" />
        ) : (
          <Save size={15} className="studio-task-icon" />
        )
      }
      title={heading}
      subtitle={subtitle}
      footer={
        <>
          <div className="studio-task-footer-note">
            Self-contained .mono session bundle
          </div>
          <div className="studio-task-actions">
            <button
              type="button"
              disabled={saving}
              onClick={closeSaveModal}
              className="studio-task-action"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving || !nameInput.trim()}
              onClick={() => void handleSubmit()}
              className="studio-task-action studio-task-primary"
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
      <div className="studio-task-card studio-task-field">
        <label
          htmlFor="monolith-project-name-input"
          className="studio-task-kicker"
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
              void handleSubmit();
            }
          }}
          placeholder="e.g. Late Night 808 Session"
          className="studio-task-input"
        />
      </div>

      <div className="studio-task-card studio-task-field">
        <div className="studio-task-line">
          <span className="studio-task-kicker">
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
              className="studio-task-text-action"
            >
              Reset to Default
            </button>
          )}
        </div>
        <div className="studio-task-actions">
          <div className="studio-task-location">
            <HardDrive size={13} className="studio-task-muted shrink-0" />
            <span className="studio-task-path truncate">
              {targetDir || 'Workspace Projects Folder'}
            </span>
          </div>
          {isTauriRuntime() && (
            <button
              type="button"
              onClick={() => void handleBrowseFolder()}
              disabled={saving}
              className="studio-task-action"
            >
              <FolderOpen size={13} className="studio-task-icon" />
              Browse
            </button>
          )}
        </div>
      </div>

      {/* Bundle Output Preview */}
      <div className="studio-task-card studio-task-preview">
        <div className="studio-task-kicker">
          Output .mono Bundle Path
        </div>
        <div className="studio-task-path break-all">{previewPath}</div>
      </div>

      {errorMsg && (
        <div role="alert"
          className="studio-task-notice"
          data-warning={conflictPrompt}
        >
          <AlertTriangle size={14} className="shrink-0 mt-0.5" />
          <div className="flex-1 text-[11px] leading-relaxed">
            <div className="font-semibold">{errorMsg}</div>
            {conflictPrompt && (
              <div className="mt-2 flex items-center gap-2">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => {
                    setConflictPrompt(false);
                    setErrorMsg(null);
                    inputRef.current?.focus();
                    inputRef.current?.select();
                  }}
                  className="studio-task-action"
                >
                  Choose another name
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </StudioModalShell>
  );
};
