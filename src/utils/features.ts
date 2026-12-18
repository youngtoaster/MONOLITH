import { resolveStudioSessionOrigin } from './studioSessionOrigin';

export const STUDIO_SESSION_ORIGIN = resolveStudioSessionOrigin(
  import.meta.env?.VITE_MONOLITH_STUDIO_URL,
  import.meta.env?.DEV === true,
);
export const MULTIPLAYER_ENABLED = STUDIO_SESSION_ORIGIN !== null;

// Experimental, deliberately absent from released builds.
export const STUDIO_WAV_ENABLED = MULTIPLAYER_ENABLED && import.meta.env?.VITE_MONOLITH_STUDIO_WAV === '1';
