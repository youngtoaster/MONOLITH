import { useState } from 'react';
import { RiffAvatar } from '../components/RiffAvatar';

const preferenceKey = 'monolink.riff-visible';
const loadPreference = () => {
  try { return localStorage.getItem(preferenceKey) !== 'false'; }
  catch { return true; }
};

export function MonoLinkRiff() {
  const [shown, setShown] = useState(loadPreference);
  function toggle() {
    const next = !shown;
    setShown(next);
    try { localStorage.setItem(preferenceKey, String(next)); }
    catch { /* the current view can still change without storage permission */ }
  }
  return <aside className="monolink-riff" aria-label="RIFF studio companion">
    {shown && <div className="monolink-riff-content">
      <RiffAvatar preview />
      <div className="monolink-riff-copy">
        <strong>RIFF</strong>
        <small>Your offline studio buddy.</small>
      </div>
    </div>}
    <button type="button" className="monolink-riff-toggle" onClick={toggle}>
      {shown ? 'Hide RIFF' : 'Show RIFF'}
    </button>
  </aside>;
}
