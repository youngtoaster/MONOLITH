import { MessageCircle } from 'lucide-react';
import { engineBridge } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';

const DISCORD_INVITE = 'https://discord.gg/h6K78GCAM';

export function openMonolithDiscord() {
  void engineBridge.openExternalUrl(DISCORD_INVITE).catch(() => {
    useDawStore.getState().showToast("Couldn't open Discord. Try again from the File menu.");
  });
}

export function RiffCommunity({ busy }: { busy: boolean }) {
  return (
    <section className="riff-community" aria-label="MONOLITH community">
      <div className="min-w-0">
        <span className="riff-community-name">MONOLITH Community</span>
        <p>Connect with other MONOLITH users.</p>
      </div>
      <button type="button" className="riff-discord-button" disabled={busy} onClick={openMonolithDiscord}>
        <MessageCircle size={16} aria-hidden="true" />
        Join Discord
      </button>
    </section>
  );
}
