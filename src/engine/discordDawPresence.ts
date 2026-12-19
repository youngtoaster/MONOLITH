import { invoke } from '@tauri-apps/api/core';
import { isTauriRuntime } from './tauriBridge';
import { createStore, useStore } from 'zustand';

export const DAW_PRESENCE_PREF = 'monolith.discord.daw-presence.v1';

interface DiscordPresenceDriver {
  supported: () => Promise<unknown>;
  setActive: (active: boolean) => Promise<void>;
}

interface DiscordPresenceView {
  supported: boolean;
  enabled: boolean;
  storageAvailable: boolean;
  error: boolean;
}

export function createDiscordDawPresence(driver: DiscordPresenceDriver, storage: () => Pick<Storage, "getItem" | "setItem">) {
  const store = createStore<DiscordPresenceView>(() => ({
    supported: false,
    enabled: false,
    error: false,
    storageAvailable: true,
  }));
  let startup: Promise<void> | undefined;
  let writeTail = Promise.resolve();
  let revision = 0;

  function publish(active: boolean) {
    const expected = ++revision;
    store.setState({ error: false });
    const write = writeTail.then(async () => {
      if (expected !== revision) return;
      try {
        await driver.setActive(active);
      } catch {
        if (expected === revision) store.setState({ error: true });
      }
    });
    writeTail = write;
    return write;
  }

  function start() {
    return startup ??= (async () => {
      let supported = false;
      try { supported = await driver.supported() === true; } catch { return; }
      if (!supported) return;
      let enabled = false;
      let storageAvailable = true;
      try {
        enabled = storage().getItem(DAW_PRESENCE_PREF) === 'true';
      } catch {
        storageAvailable = false;
      }
      store.setState({ supported, enabled, storageAvailable });
      // No state is sent to Discord before a local opt-in.
      if (enabled) await publish(true);
    })();
  }

  function setEnabled(enabled: boolean) {
    if (!store.getState().supported) return Promise.resolve();
    if (store.getState().enabled === enabled && !store.getState().error) return Promise.resolve();
    try {
      storage().setItem(DAW_PRESENCE_PREF, enabled ? 'true' : 'false');
      store.setState({ storageAvailable: true });
    } catch {
      // Do not prevent an opt-out if this profile cannot save preferences.
      store.setState({ storageAvailable: false });
    }
    store.setState({ enabled });
    return publish(enabled);
  }

  return { store, start, setEnabled };
}

const presence = createDiscordDawPresence({
  supported: () => isTauriRuntime() ? invoke('get_discord_daw_presence_capability') : Promise.resolve(false),
  setActive: active => invoke('set_discord_daw_presence', { active }),
}, () => window.localStorage);

// Start once for the primary renderer, independent of Settings and multiplayer.
// Native owns the pipe lifetime and clears activity when MONOLITH actually exits.
export const startDiscordDawPresence = presence.start;
export const setDiscordDawPresence = presence.setEnabled;
export function useDiscordDawPresence() {
  return useStore(presence.store);
}
