import React, { useEffect, useState } from 'react';
import { FolderOpen, RefreshCw, Trash2, Undo2 } from 'lucide-react';
import { engineBridge } from '../engine/tauriBridge';
import type { TrashedBundle } from '../types/daw';

function removalTime(when: string) {
  const date = new Date(when);
  return Number.isFinite(date.getTime())
    ? date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    : 'In Trash';
}

/** Only scan removed projects while viewing this tab, never at startup or on Save. */
export function WorkspaceTrashPanel({ busy, onRestore }: {
  busy: boolean;
  onRestore: (item: TrashedBundle) => Promise<void>;
}) {
  const [items, setItems] = useState<TrashedBundle[] | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    setError(null);
    setItems(null);
    void engineBridge.listWorkspaceTrash().then(rows => {
      if (active) setItems(rows);
    }, reason => {
      if (active) setError(String(reason));
    });
    return () => { active = false; };
  }, [refresh]);

  const restore = async (item: TrashedBundle) => {
    setError(null);
    try { await onRestore(item); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  };

  return <section className="session-trash" aria-label="Workspace Trash">
    <div className="trash-intro">
      <p>Projects and templates stay here with all their files. Restoring puts the folder back without replacing other work.</p>
      <button type="button" title="Refresh Trash" aria-label="Refresh Trash" disabled={busy}
        onClick={() => setRefresh(value => value + 1)}><RefreshCw size={15}/></button>
    </div>
    {error && <p className="recovery-error" role="alert">{error}</p>}
    {!items && !error && <p role="status">Checking Trash…</p>}
    {items?.length === 0 && <div className="library-empty"><Trash2 size={23}/><h3>Trash is empty</h3></div>}
    {!!items?.length && <ul className="session-list">
      {items.map(item => <li key={item.bundle_dir}>
        <span className="session-name"><strong>{item.title}</strong>
          <small>{item.is_template ? 'Template' : 'Project'} · {item.name}</small>
        </span>
        <time dateTime={item.trashed_at}>{removalTime(item.trashed_at)}</time>
        <div className="session-actions">
          <button type="button" title="Show in folder" aria-label={'Show ' + item.title + ' in Trash'}
            onClick={() => void engineBridge.openPathInExplorer(item.bundle_dir).catch(reason => setError(String(reason)))}>
            <FolderOpen size={15}/>
          </button>
          <button type="button" disabled={busy} aria-label={'Restore ' + item.title}
            onClick={() => void restore(item)}><Undo2 size={14}/>Restore</button>
        </div>
      </li>)}
    </ul>}
  </section>;
}
