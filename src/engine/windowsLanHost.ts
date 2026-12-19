import { invoke, isTauri } from '@tauri-apps/api/core';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { useDawStore } from '../store/useDawStore';
import { createLanHostAdapter } from './lanHostAdapter';
import { isWindowsLanHostRuntime } from './lanHostEntryGate';
import { createLanSessionHost } from './lanSessionHost';

/** Construct an inert candidate only in the native Windows bundled main view.
 * The entry hook and adapter still each ask the app-level release capability;
 * existing Windows builds return false, and the native IPC ACL is independent. */
export function windowsLanHost() {
  if (!isTauri()) return;
  try {
    const { protocol, host, username, password } = new URL(window.location.href);
    if (!isWindowsLanHostRuntime({
      native: true, label: getCurrentWebviewWindow().label, userAgent: navigator.userAgent,
      protocol, host, username, password,
    })) return;
    const adapter = createLanHostAdapter({
      invoke: (command, args) => invoke<unknown>(command, args),
      generation: () => useDawStore.getState().readLanSessionSource().generation,
      watchGeneration: callback => useDawStore.subscribe(callback),
      createAuthority: createLanSessionHost,
    });
    window.addEventListener('pagehide', () => adapter.shutdown(), { once: true });
    return adapter;
  } catch {
    return undefined;
  }
}
