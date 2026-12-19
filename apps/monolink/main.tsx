import { invoke, isTauri } from '@tauri-apps/api/core';
import { mountMonoLink } from '../../src/monolink/mount';
import { probeMonoLinkGuest } from '../../src/monolink/nativeGuest';
import { probeNearbyListing } from '../../src/monolink/nearbyListing';

import wordmarkUrl from '../../src/monolink/assets/monolink-official-wordmark.jpg';

const root = document.getElementById('root');
if (root) {
  void (async () => {
    const adapter = isTauri() ? await probeMonoLinkGuest(invoke) : undefined;
    const discovery = adapter ? await probeNearbyListing(invoke) : undefined;
    mountMonoLink(root, adapter && discovery ? { ...adapter, discovery } : adapter, wordmarkUrl);
    if (adapter) {
      const suspend = () => { adapter.suspend(); void discovery?.stop().catch(() => {}); };
      window.addEventListener('pagehide', suspend);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') suspend();
      });
    }
  })();
}
