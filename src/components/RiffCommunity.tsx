import { Globe, MessageCircle } from 'lucide-react';
import { engineBridge } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';

export const MONOLITH_WEBSITE = 'https://monolith.fatgoats.xyz';

export function openMonolithWebsite() {
  void engineBridge.openExternalUrl(MONOLITH_WEBSITE).catch(() => {
    useDawStore.getState().showToast("Couldn't open your browser. Visit " + MONOLITH_WEBSITE);
  });
}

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
      <div className="ml-auto flex flex-wrap gap-2">
        <button type="button" className="riff-discord-button" disabled={busy} title={MONOLITH_WEBSITE} onClick={openMonolithWebsite}>
          <Globe size={16} aria-hidden="true" />
          Visit website
        </button>
        <button type="button" className="riff-discord-button" disabled={busy} onClick={openMonolithDiscord}>
          <MessageCircle size={16} aria-hidden="true" />
          Join Discord
        </button>
      </div>
    </section>
  );
}
