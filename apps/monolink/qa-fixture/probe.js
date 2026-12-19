void (async () => {
  const report = (message) => { document.querySelector('#status').textContent = message; };
  try {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const available = await invoke('plugin:studio-link|get_lan_native_capability');
    if (available !== false) return report('FAIL: unexpected capability');
    let blocked = false;
    try {
      await invoke('plugin:studio-link|lan_connect', { pairingCode: '', deviceName: '' });
    } catch (error) {
      blocked = /not allowed|denied|permission/i.test(String(error));
    }
    report(blocked ? 'MonoLink QA: capability off; pairing IPC denied' : 'FAIL: pairing ACL did not deny');
  } catch {
    report('FAIL: native bootstrap did not answer');
  }
})();
