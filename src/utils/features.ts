import { resolveStudioSessionOrigin } from './studioSessionOrigin';

export const STUDIO_SESSION_ORIGIN = resolveStudioSessionOrigin(
  import.meta.env?.VITE_MONOLITH_STUDIO_URL,
  import.meta.env?.DEV === true,
);
export const MULTIPLAYER_ENABLED = STUDIO_SESSION_ORIGIN !== null;
