import { isTauri } from '@tauri-apps/api/core';
import { resolveStudioBrowserHostOrigin, resolveStudioSessionOrigin } from './studioSessionOrigin';

const browserHostKit = import.meta.env?.VITE_MONOLITH_STUDIO_BROWSER_HOST === '1' &&
  typeof window !== 'undefined' && !isTauri();
const browserOrigin = resolveStudioBrowserHostOrigin(
  typeof window === 'undefined' ? null : window.location.origin,
  browserHostKit,
  false,
);
export const STUDIO_BROWSER_HOST_ENABLED = browserOrigin !== null;

export const STUDIO_SESSION_ORIGIN = browserHostKit ? browserOrigin : resolveStudioSessionOrigin(
  import.meta.env?.VITE_MONOLITH_STUDIO_URL,
  import.meta.env?.DEV === true,
);
export const MULTIPLAYER_ENABLED = STUDIO_SESSION_ORIGIN !== null;

// Experimental, deliberately absent from released builds and the browser kit.
export const STUDIO_WAV_ENABLED = !browserHostKit && MULTIPLAYER_ENABLED && import.meta.env?.VITE_MONOLITH_STUDIO_WAV === '1';
