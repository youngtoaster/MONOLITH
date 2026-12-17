import type { SaveDialogMode } from '../types/daw';

// Match workspace.rs::sanitize_bundle_slug, including its Unicode character
// count. The human-readable title itself is not limited to the folder slug.
const folderLimit = 64;
export function projectFolderSlug(title: string): string {
  return title.trim().replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '')
    .replace(/[^a-zA-Z0-9 _-]/gu, '_').slice(0, folderLimit) || 'Untitled Session';
}

export function suggestProjectName(title: string, mode: SaveDialogMode, source: string | null): string {
  const base = title.trim() && title.trim() !== 'Empty Studio Session' ? title.trim() : 'Untitled Session';
  if (mode === 'first-save') return base;
  const current = source?.replace(/[\\/]+$/, '').split(/[\\/]/).pop()?.replace(/\.mono$/i, '');
  const append = (suffix: string) => Array.from(base).slice(0, folderLimit - suffix.length).join('').trimEnd() + suffix;
  const suggested = append(mode === 'save-as' ? ' v2' : ' Copy');
  if (projectFolderSlug(suggested).toLowerCase() !== current?.toLowerCase()) return suggested;
  return append(mode === 'save-as' ? ' v3' : ' Copy 2');
}
