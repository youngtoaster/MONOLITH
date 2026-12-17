import type { WorkspaceBundleSummary } from '../types/daw';

export function workspacePath(path: string): string {
  return path.replaceAll('\\', '/').replace(/^\/\/\?\/unc\//i, '//').replace(/^\/\/\?\//, '')
    .replace(/\/+$/, '').toLowerCase();
}

/** The native move also checks filesystem identity, links and the current graph. */
export function canMoveWorkspaceItem(
  root: string | null, item: WorkspaceBundleSummary, active: string | null, restore = false,
): item is WorkspaceBundleSummary & { manifest_revision: string } {
  if (!root || !item.manifest_revision || !/^[a-f0-9]{64}$/.test(item.manifest_revision)) return false;
  if (!/^[^\\/]+\.mono$/i.test(item.name)) return false;
  const folder = workspacePath(item.bundle_dir);
  const parent = workspacePath(root) + (restore ? '/.monolith-trash-v1' : '') +
    (item.is_template ? '/templates/' : '/projects/');
  if (!folder.startsWith(parent)) return false;
  const parts = folder.slice(parent.length).split('/');
  if (parts.pop() !== item.name.toLowerCase()) return false;
  if (restore ? parts.length !== 1 || !/^[a-f0-9]{32}$/.test(parts[0]) : parts.length !== 0) return false;
  if (!active) return true;
  const current = workspacePath(active);
  return current !== folder && !current.startsWith(folder + '/') && !folder.startsWith(current + '/');
}
