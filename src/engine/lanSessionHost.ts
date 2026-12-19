import { useDawStore } from '../store/useDawStore';
import { LanSessionAuthority } from '../utils/lanSessionProtocol';

/** Call once when host approves a peer. Never recreate automatically on project replacement. */
export function createLanSessionHost(): LanSessionAuthority {
  return new LanSessionAuthority({
    read: () => useDawStore.getState().readLanSessionSource(),
    apply: (generation, command) => useDawStore.getState().applyLanSessionCommand(generation, command),
  }, globalThis.crypto.randomUUID());
}
