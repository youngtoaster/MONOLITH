import { MessageCircle } from 'lucide-react';
import { engineBridge } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';

import riffArt from '../assets/brand/riff.webp';

const DISCORD_INVITE = 'https://discord.gg/h6K78GCAM';

export function openMonolithDiscord() {
  void engineBridge.openExternalUrl(DISCORD_INVITE).catch(() => {
    useDawStore.getState().showToast("Couldn't open Discord. Try again from the File menu.");
  });
}

export function RiffCommunity({ busy }: { busy: boolean }) {
  return (
    <section className="riff-community" aria-label="RIFF and the MONOLITH community">
      <img src={riffArt} alt="RIFF, the MONOLITH mascot" width="48" height="48" />
      <div className="min-w-0">
        <span className="riff-community-name">Meet RIFF</span>
        <p>Let’s make some noise.</p>
      </div>
      <button type="button" className="riff-discord-button" disabled={busy} onClick={openMonolithDiscord}>
        <MessageCircle size={16} aria-hidden="true" />
        Join Discord
      </button>
    </section>
  );
}
