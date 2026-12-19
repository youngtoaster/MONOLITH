import { useDawStore } from '../store/useDawStore';
import { LanSessionAuthority, type LanCommandKind } from '../utils/lanSessionProtocol';

/** Call once when host approves a peer. Never recreate automatically on project replacement. */
export function createLanSessionHost(wireKinds?: ReadonlySet<LanCommandKind>): LanSessionAuthority {
  return new LanSessionAuthority({
    read: () => {
      const source = useDawStore.getState().readLanSessionSource();
      return wireKinds ? { ...source,
        capabilities: source.capabilities?.filter(kind => wireKinds.has(kind)) ?? [] } : source;
    },
    apply: (generation, command) => (!wireKinds || wireKinds.has(command.kind))
      && useDawStore.getState().applyLanSessionCommand(generation, command),
  }, globalThis.crypto.randomUUID());
}
