import { isValidRoomCode } from './collabProtocol';
import { STUDIO_INVITATION_PATH, studioInvitationUrl } from './studioSessionOrigin';

const STUDIO_LAUNCH_PREFIXES = ['monolith-studio://join/#', 'monolith-studio://join#'] as const;

/** This opens a confirmation form only. The link may not change the trusted endpoint. */
export function readStudioDesktopInvitation(value: unknown, origin: URL | null): string | null {
  if (!origin || origin.protocol !== 'https:' || typeof value !== 'string' ||
      value.length > 2048) return null;
  // Windows ShellExecute canonicalizes an empty path to '/'. Allow exactly
  // that path and the older no-path form, not arbitrary launch destinations.
  const prefix = STUDIO_LAUNCH_PREFIXES.find(candidate => value.startsWith(candidate));
  if (!prefix) return null;
  const query = new URLSearchParams(value.slice(prefix.length));
  const entries = [...query.entries()];
  const sources = query.getAll('origin');
  const codes = query.getAll('session');
  if (entries.length !== 2 || sources.length !== 1 || codes.length !== 1 ||
      sources[0] !== origin.origin || !isValidRoomCode(codes[0]) ||
      codes[0] !== codes[0].trim()) return null;
  return studioInvitationUrl(origin, codes[0]);
}

/** New share links are scoped to the configured server. Legacy and raw codes
 * retain their parser; they identify rooms on the currently configured server. */
export function matchesStudioShareOrigin(input: string, configured: URL): boolean {
  let received: URL;
  try { received = new URL(input); }
  catch { return true; }
  if (received.pathname !== STUDIO_INVITATION_PATH) return true;
  const entries = [...new URLSearchParams(received.hash.slice(1))];
  return received.origin === configured.origin && !received.username && !received.password &&
    !received.search && entries.length === 1 && entries[0][0] === 'session' &&
    isValidRoomCode(entries[0][1]) && entries[0][1] === entries[0][1].trim();
}
