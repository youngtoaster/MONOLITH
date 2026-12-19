export const STUDIO_INVITATION_PATH = '/studio-join.html';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Never take the signaling origin or ICE configuration from an invite. */
export function resolveStudioSessionOrigin(value: unknown, allowLocal = false): URL | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/') return null;
    if (LOOPBACK.has(url.hostname) && !allowLocal) return null;
    if (url.protocol !== 'https:' && !(allowLocal && url.protocol === 'http:' && LOOPBACK.has(url.hostname))) return null;
    if (url.hostname === 'tauri.localhost') return null;
    return new URL(url.origin);
  } catch {
    return null;
  }
}

/** The browser host kit never uses a launch argument or build-time remote override. */
export function resolveStudioBrowserHostOrigin(currentOrigin: unknown, enabled: boolean, tauri: boolean): URL | null {
  return enabled && !tauri ? resolveStudioSessionOrigin(currentOrigin, true) : null;
}

export function studioSocketUrl(origin: URL): URL {
  const url = new URL('/ws/collab', origin);
  url.protocol = origin.protocol === 'https:' ? 'wss:' : 'ws:';
  return url;
}

export function studioInvitationUrl(origin: URL, code: string): string {
  const url = new URL(STUDIO_INVITATION_PATH, origin);
  // Keep this room secret out of normal page request and referrer logs.
  url.hash = new URLSearchParams({ session: code }).toString();
  return url.toString();
}
