import { invoke, isTauri } from '@tauri-apps/api/core';
import { create } from 'zustand';
import { MULTIPLAYER_ENABLED } from '../utils/features';
import { DiscordSocialStudioController, type DiscordSocialStudioDriver, type DiscordSocialStudioView } from '../utils/discordSocialStudio';
import { discordStudioOccupancy } from '../utils/discordStudioPresence';
import { useDawStore } from '../store/useDawStore';
import { collabClient } from './collabClient';
import { startDiscordStudioPresence } from './discordStudioPresence';

interface DiscordSocialState extends DiscordSocialStudioView {
  supported: boolean;
  launchHint: boolean;
}

const empty: DiscordSocialState = { supported: false, status: 'off', launchHint: false, sharing: false, busy: false, inviteFailed: false };
export const useDiscordSocialStudio = create<DiscordSocialState>(() => empty);
const receivers = new Set<(ticket: unknown) => void>();
let controller: DiscordSocialStudioController | null = null;

export const subscribeDiscordSocialInvite = (receiver: (ticket: unknown) => void) => {
  receivers.add(receiver);
  return () => { receivers.delete(receiver); };
};

export function toggleDiscordSocialStudio(enabled: boolean): void {
  void controller?.setEnabled(enabled).catch(() => {});
}

export async function offerDiscordSocialJoin(): Promise<void> {
  if (!await controller?.share()) {
    useDawStore.getState().showToast('Could not share a Discord invite. Check your connection and ask guests to use the regular link if needed.');
  }
}

export function stopDiscordSocialJoinShare(): void {
  void controller?.stopSharing().catch(() => {});
}

export function dismissDiscordSocialLaunchHint(): void {
  useDiscordSocialStudio.setState({ launchHint: false });
}

export function startDiscordStudioIntegration(): (() => void) | undefined {
  if (!MULTIPLAYER_ENABLED || !isTauri()) return;
  let disposed = false;
  let legacy: (() => void) | undefined;
  let disposeNative: (() => void) | undefined;
  const driver: DiscordSocialStudioDriver = {
    begin: () => invoke('begin_discord_social_connect'),
    poll: () => invoke('poll_discord_social_status'),
    pollActivity: () => invoke('poll_discord_social_activity_status'),
    take: () => receivers.size ? invoke('take_discord_social_join') : Promise.resolve(null),
    presence: occupancy => invoke('set_discord_social_presence', { occupancy }),
    publish: input => invoke('set_discord_social_activity', input),
    clear: () => invoke('clear_discord_social_activity'),
    end: () => invoke('end_discord_social_connect'),
  };
  void invoke<boolean>('get_discord_social_capability').catch(() => false).then(supported => {
    if (disposed) return;
    if (supported !== true) {
      legacy = startDiscordStudioPresence();
      return;
    }
    const current = new DiscordSocialStudioController(driver,
      () => collabClient.requestDiscordGuestTicket(),
      () => collabClient.revokeDiscordGuestTickets(),
      view => { if (!disposed) useDiscordSocialStudio.setState(view); },
      ticket => {
        if (disposed) return;
        useDiscordSocialStudio.setState({ launchHint: false });
        for (const receive of receivers) receive(ticket);
      },
    );
    controller = current;
    useDiscordSocialStudio.setState({ supported: true });
    void invoke<boolean>('is_discord_social_launch').then(launchHint => {
      if (!disposed && launchHint === true) useDiscordSocialStudio.setState({ launchHint });
    }).catch(() => {});
    const updateHost = (studio: ReturnType<typeof useDawStore.getState>) => {
      const count = discordStudioOccupancy(true, studio);
      void current.setHost(count && studio.collabRoomCode ? { key: studio.collabRoomCode, occupancy: count } : null);
    };
    const unsubscribe = useDawStore.subscribe((next, previous) => {
      if (next.collabStatus !== previous.collabStatus || next.collabError !== previous.collabError ||
          next.collabSelfPeerId !== previous.collabSelfPeerId || next.collabPeers !== previous.collabPeers ||
          next.collabRoomCode !== previous.collabRoomCode) updateHost(next);
    });
    updateHost(useDawStore.getState());
    let polling = false;
    const tick = setInterval(() => {
      const { status } = useDiscordSocialStudio.getState();
      if (polling || (status !== 'waiting' && status !== 'ready')) return;
      polling = true;
      void current.poll().finally(() => { polling = false; });
    }, 750);
    disposeNative = () => {
      unsubscribe();
      clearInterval(tick);
      if (controller === current) controller = null;
      void current.setEnabled(false).catch(() => {});
    };
  });
  return () => {
    disposed = true;
    legacy?.();
    disposeNative?.();
    useDiscordSocialStudio.setState(empty);
  };
}
