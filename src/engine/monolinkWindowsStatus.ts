export type MonoLinkWifiStatus = 'ready' | 'noEligibleLink' | 'ambiguous' | 'unavailable';

export interface MonoLinkHostStatus {
  wifi: MonoLinkWifiStatus;
  discovery: 'notAvailable';
  pairing: 'notAvailable';
}

const unavailable: MonoLinkHostStatus = {
  wifi: 'unavailable',
  discovery: 'notAvailable',
  pairing: 'notAvailable',
};

export async function readMonoLinkWindowsStatus(
  invoke: <T>(command: string) => Promise<T>,
): Promise<MonoLinkHostStatus> {
  try {
    const result = await invoke<unknown>('get_monolink_windows_status');
    if (typeof result !== 'object' || result === null || !('wifi' in result)) return unavailable;
    const { wifi } = result;
    if (wifi !== 'ready' && wifi !== 'noEligibleLink' && wifi !== 'ambiguous' && wifi !== 'unavailable') return unavailable;
    // This entry point can never advertise, grant approval, or treat
    // local adapter detection as device discovery. Return only known fields.
    return { ...unavailable, wifi };
  } catch {
    return unavailable;
  }
}
