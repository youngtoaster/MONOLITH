import { useState } from 'react';
import { ChevronRight, RefreshCw } from 'lucide-react';
import pkg from '../../package.json';
import changelog from '../../CHANGELOG.md?raw';
import { useDawStore } from '../store/useDawStore';

const installedNotes = changelog.split(/^## /m).find(section =>
  section.split(/\r?\n/, 1)[0].trim() === pkg.version
)?.split(/\r?\n/).filter(line => line.startsWith('- ')).map(line => line.slice(2)) ?? [];

export function UpdatesPage() {
  const info = useDawStore(s => s.updateInfo);
  const checking = useDawStore(s => s.checkingUpdates);
  const error = useDawStore(s => s.updateError);
  const prefs = useDawStore(s => s.updatePrefs);
  const [saving, setSaving] = useState(false);
  const [preferenceError, setPreferenceError] = useState('');
  const automatic = prefs.auto_check_updates && !prefs.never_ask_updates;
  const available = info?.update_available;
  const changePreference = async () => {
    setSaving(true);
    setPreferenceError('');
    try { await useDawStore.getState().setAutoCheckUpdates(!automatic); }
    catch (err) { setPreferenceError(String(err)); }
    finally { setSaving(false); }
  };
  return <div className="updates-page">
    <section className="release-cover" aria-label="Installed release">
      <span>Installed release</span>
      <strong>MONOLITH</strong>
      <b>v{info?.current_version ?? pkg.version}</b>
    </section>
    <section className="release-status">
      <div role="status"><strong>{checking ? 'Checking for updates…' : error ? 'Update needs attention'
        : available ? 'Version ' + info.latest_version + ' available' : info ? 'You’re up to date' : 'Ready to check'}</strong>
        {error && <p>{error}</p>}
      </div>
      <div className="release-actions">
        {available && <button className="release-primary" disabled={checking}
          onClick={() => useDawStore.getState().setUpdateModalOpen(true)}>Review update <ChevronRight size={14}/></button>}
        <button disabled={checking} onClick={() => void useDawStore.getState().checkForAppUpdates(true)}>
          <RefreshCw size={14} className={checking ? 'animate-spin' : ''}/>Check for updates
        </button>
      </div>
    </section>
    <section className="release-preference">
      <div><strong>Check on startup</strong><p>Look for a new release when MONOLITH opens.</p></div>
      <button type="button" role="switch" aria-label="Check on startup" aria-checked={automatic}
        disabled={saving} onClick={() => void changePreference()}><i/></button>
    </section>
    {preferenceError && <p role="alert">{preferenceError}</p>}
    {prefs.ignored_update_versions.length > 0 && <p>Skipped releases · {prefs.ignored_update_versions.join(', ')}</p>}
    {installedNotes.length > 0 && <section className="release-notes">
      <h3>What’s new in v{pkg.version}</h3><ul>{installedNotes.map(note => <li key={note}>{note}</li>)}</ul>
    </section>}
  </div>;
}
