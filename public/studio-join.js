(() => {
  'use strict';
  const status = document.getElementById('invite-status');
  const params = new URLSearchParams(location.hash.slice(1));
  const codes = params.getAll('session');
  if (codes.length !== 1 || [...params].length !== 1 || codes[0] !== codes[0].trim() || !/^[A-Za-z0-9_-]{6,32}$/.test(codes[0])) {
    status.textContent = 'This link is missing a valid invitation. Ask the host for a fresh link.';
    return;
  }
  const input = document.getElementById('invite-copy');
  const link = document.getElementById('open-monolith');
  const invite = new URL('/studio-join.html', location.origin);
  invite.hash = new URLSearchParams({session: codes[0]}).toString();
  input.value = invite.href;
  if (location.protocol === 'https:') {
    const launch = new URL('monolith-studio://join/');
    launch.hash = new URLSearchParams({origin: location.origin, session: codes[0]}).toString();
    link.href = launch.href;
    status.textContent = 'Open the app to review this invitation. You won’t join until you confirm.';
  } else {
    link.hidden = true;
    status.textContent = 'Opening MONOLITH from a link requires HTTPS. Copy the invitation instead.';
  }
  const browserKit = !!document.querySelector('meta[name="monolith-browser-host"][content="enabled"]');
  const browserOrigin = location.hostname !== 'tauri.localhost' && !window.__TAURI_INTERNALS__ &&
    (location.protocol === 'https:' || (location.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)));
  if (browserKit && browserOrigin) {
    const browserLink = document.getElementById('open-browser');
    const browserInvite = new URL('/', location.origin);
    browserInvite.hash = invite.hash;
    browserLink.href = browserInvite.href;
    browserLink.hidden = false;
    status.textContent = 'Open MONOLITH to review the invite in your browser. You won’t join until you confirm.';
  }
  document.getElementById('invite-controls').hidden = false;
  document.getElementById('copy-button').addEventListener('click', async () => {
    const copyStatus = document.getElementById('copy-status');
    try {
      await navigator.clipboard.writeText(input.value);
      copyStatus.textContent = 'Invite copied.';
    } catch {
      input.focus();
      input.select();
      copyStatus.textContent = 'Copy the selected invite link.';
    }
  });
})();
