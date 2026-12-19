import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { canSendHostDiscoveryAction, unavailableDiscovery, type LanHostDiscoveryAdapter } from '../engine/lanHostDiscovery';
import { LanHostAvailabilityDialog } from './LanHostAvailabilityDialog';
import { useAuthorizedWindowsLanAdapter } from './useLanHostEntry';

const emptyState = () => unavailableDiscovery;
const noCleanup = () => {};

export function useLanHostAvailability(adapter?: LanHostDiscoveryAdapter) {
  const permitted = useAuthorizedWindowsLanAdapter(adapter);
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [permitted]);
  const read = useCallback(() => permitted?.getState() ?? unavailableDiscovery, [permitted]);
  const watch = useCallback((listener: () => void) => permitted?.subscribe(listener) ?? noCleanup, [permitted]);
  const state = useSyncExternalStore(watch, read, emptyState);
  const canOpen = permitted && state.supported;
  return {
    openAvailability: canOpen ? () => {
      permitted.open?.();
      setOpen(true);
    } : undefined,
    dialog: canOpen && <LanHostAvailabilityDialog open={open} state={state} onClose={() => setOpen(false)}
      onAction={async action => canSendHostDiscoveryAction(permitted.getState(), action, Date.now())
        ? permitted.act(action) : 'failed'} />,
  };
}
