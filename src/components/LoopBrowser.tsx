import { useEffect, useState } from 'react';
import { useDawStore } from '../store/useDawStore';
import type { LibraryLoop } from '../types/daw';

export function LoopBrowser() {
  const listLibraryLoops = useDawStore(s => s.listLibraryLoops);
  const importLibraryLoop = useDawStore(s => s.importLibraryLoop);
  const libraryDir = useDawStore(s => s.workspace?.library_dir);
  const [loops, setLoops] = useState<LibraryLoop[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = async () => {
    try {
      setLoops(await listLibraryLoops());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => { void refresh(); }, [libraryDir]);

  return (
    <div className="loop-browser" aria-label="Loop library">
      <div className="drum-grid-head">
        <strong>Loops</strong>
        <span>Files in your Library folder. Add your own WAV, MP3, or M4A loops there.</span>
        <button type="button" onClick={() => void refresh()}>Refresh</button>
      </div>
      {error && <p role="alert">{error}</p>}
      {!loops.length && !error && <p>No loops yet. Set a Projects Folder to install the starter loops.</p>}
      <ul>
        {loops.map(loop => (
          <li key={loop.path}>
            <span>{loop.name}</span>
            <button type="button" disabled={busy === loop.path} onClick={() => {
              setBusy(loop.path);
              void importLibraryLoop(loop.path).finally(() => setBusy(null));
            }}>{busy === loop.path ? 'Adding…' : 'Add to song'}</button>
          </li>
        ))}
      </ul>
    </div>
  );
}
