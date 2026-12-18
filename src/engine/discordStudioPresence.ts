import { invoke, isTauri } from '@tauri-apps/api/core';
import { create } from 'zustand';
import { MULTIPLAYER_ENABLED } from '../utils/features';
import { useDawStore } from '../store/useDawStore';
import { DiscordStudioPresenceController, discordStudioOccupancy, discordStudioPayload } from '../utils/discordStudioPresence';

interface DiscordStudioPreference {
  supported: boolean;
  enabled: boolean;
  failed: boolean;
  setEnabled: (enabled: boolean) => void;
}

// Consent is never persisted; it starts off for every app launch.
export const useDiscordStudioPreference = create<DiscordStudioPreference>((set, get) => ({
  supported: false,
  enabled: false,
  failed: false,
  setEnabled: enabled => {
    if (enabled && !get().supported) return;
    set({ enabled, failed: false });
  },
}));

/** One app-level lifecycle; closing Settings does not stop monitoring. */
export function startDiscordStudioPresence(): (() => void) | undefined {
  if (!MULTIPLAYER_ENABLED || !isTauri()) return;
  let disposed = false;
  const controller = new DiscordStudioPresenceController(
    occupancy => invoke<void>('set_discord_studio_presence', discordStudioPayload(occupancy)),
    () => {
      if (!disposed) useDiscordStudioPreference.setState({ enabled: false, failed: true });
    },
  );
  const sync = () => {
    const { supported, enabled } = useDiscordStudioPreference.getState();
    if (!disposed && supported) void controller.update(discordStudioOccupancy(enabled, useDawStore.getState()));
  };
  const unwatchPref = useDiscordStudioPreference.subscribe((next, previous) => {
    if (next.enabled !== previous.enabled || next.supported !== previous.supported) sync();
  });
  const unwatchStudio = useDawStore.subscribe((next, previous) => {
    if (next.collabStatus !== previous.collabStatus || next.collabError !== previous.collabError ||
        next.collabSelfPeerId !== previous.collabSelfPeerId || next.collabPeers !== previous.collabPeers) sync();
  });
  void invoke<unknown>('get_discord_presence_capability').then(value => {
    if (!disposed && value === true) useDiscordStudioPreference.setState({ supported: true });
  }).catch(() => { /* An unconfigured native build has no setting. */ });
  return () => {
    disposed = true;
    unwatchPref();
    unwatchStudio();
    useDiscordStudioPreference.setState({ supported: false, enabled: false, failed: false });
    void controller.update(null);
  };
}
