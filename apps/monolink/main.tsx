import { invoke, isTauri } from '@tauri-apps/api/core';
import { mountMonoLink } from '../../src/monolink/mount';
import { probeNearbyListing } from '../../src/monolink/nearbyListing';
import { probeMonoLinkGuest } from '../../src/monolink/nativeGuest';

import wordmarkUrl from '../../src/monolink/assets/monolink-official-wordmark.jpg';

const root = document.getElementById('root');
if (root) {
  void (async () => {
    const [adapter, discovery] = isTauri()
      ? await Promise.all([probeMonoLinkGuest(invoke), probeNearbyListing(invoke)])
      : [undefined, undefined];
    mountMonoLink(root, adapter, wordmarkUrl, discovery);
    if (adapter) {
      window.addEventListener('pagehide', () => adapter.suspend());
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') adapter.suspend();
      });
    }
  })();
}
