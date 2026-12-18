const RIFF_PREFERENCE = 'monolith.riff-enabled';

export function loadRiffPreference(): boolean | null {
  try {
    const value = localStorage.getItem(RIFF_PREFERENCE);
    return value === 'true' ? true : value === 'false' ? false : null;
  } catch {
    return null;
  }
}

export function saveRiffPreference(enabled: boolean): boolean {
  try {
    localStorage.setItem(RIFF_PREFERENCE, String(enabled));
    return true;
  } catch {
    return false;
  }
}
