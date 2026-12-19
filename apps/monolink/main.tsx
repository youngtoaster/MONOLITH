import { invoke, isTauri } from '@tauri-apps/api/core';
import { mountMonoLink } from '../../src/monolink/mount';
import { probeMonoLinkGuest } from '../../src/monolink/nativeGuest';

import wordmarkUrl from '../../src/monolink/assets/monolink-official-wordmark.jpg';

const root = document.getElementById('root');
if (root) {
  void (async () => {
    const adapter = isTauri() ? await probeMonoLinkGuest(invoke) : undefined;
    mountMonoLink(root, adapter, wordmarkUrl);
    if (adapter) {
      window.addEventListener('pagehide', () => adapter.suspend());
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') adapter.suspend();
      });
    }
  })();
}
