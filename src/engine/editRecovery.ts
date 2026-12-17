export interface EditRecoverySummary {
  id: string;
  title: string;
  savedAt: string;
  bytes: number;
  tracks: number;
  regions: number;
  unreadable: boolean;
}

const preference = 'monolith.localEditRecovery.v1';
export const EDIT_RECOVERY_INTERVAL_MS = 60_000;

export function readEditRecoveryPreference(): boolean {
  try { return localStorage.getItem(preference) === 'on'; }
  catch { return false; }
}

export function writeEditRecoveryPreference(enabled: boolean): boolean {
  try {
    localStorage.setItem(preference, enabled ? 'on' : 'off');
    return readEditRecoveryPreference() === enabled;
  } catch { return false; }
}
