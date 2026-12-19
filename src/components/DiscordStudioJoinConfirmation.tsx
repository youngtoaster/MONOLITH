import React, { useEffect, useMemo, useRef, useState } from 'react';
import { StudioModalShell } from './StudioModalShell';
import { useDawStore } from '../store/useDawStore';
import { StudioDiscordJoin } from '../utils/studioDiscordJoin';

interface Props {
  /** A configured Studio server, never a URL received from Discord. */
  configuredOrigin: string | null;
  optedIn: boolean;
  /** Only the native, opted-in Discord adapter supplies this callback. */
  subscribe: (receive: (ticket: unknown) => void) => () => void;
  /** Keep setup, recovery and other DAW dialogs visible ahead of this modal. */
  blocked: boolean;
  onVisibilityChange?: (visible: boolean) => void;
}

export function DiscordStudioJoinConfirmation({ configuredOrigin, optedIn, subscribe, blocked, onVisibilityChange }: Props) {
  const controller = useMemo(() => new StudioDiscordJoin(configuredOrigin), [configuredOrigin]);
  const [pending, setPending] = useState(false);
  const optedInRef = useRef(optedIn);
  const generation = useRef(0);
  optedInRef.current = optedIn;
  useEffect(() => {
    const cancel = () => {
      generation.current++;
      controller.cancel();
    };
    setPending(false);
    if (!optedIn) return cancel;
    const unsubscribe = subscribe(ticket => {
      if (controller.receive(ticket, optedInRef.current)) setPending(true);
    });
    return () => { unsubscribe(); cancel(); };
  }, [controller, optedIn, subscribe]);

  function decline() {
    controller.cancel();
    setPending(false);
  }

  function confirm() {
    const current = generation.current;
    setPending(false);
    void controller.confirm(
      () => optedInRef.current && current === generation.current,
      request => useDawStore.getState().joinDiscordMultiplayerSession(request),
    ).then(joined => {
      if (!joined && current === generation.current) {
        useDawStore.getState().showToast('Could not join the Discord invite. Start with a blank project or ask for a new invite.');
      }
    });
  }

  const visible = pending && optedIn && !blocked;
  useEffect(() => {
    onVisibilityChange?.(visible);
    return () => onVisibilityChange?.(false);
  }, [onVisibilityChange, visible]);

  return (
    <StudioModalShell
      open={visible}
      onClose={decline}
      focusOnOpen
      ariaLabel="Review Discord Studio Invite"
      title="Join Studio from Discord"
    >
      <div className="space-y-3 p-5 text-sm">
        <p>Review this Studio invite. Joining uses your configured server and opens a separate draft.</p>
        <p>Keep a blank project open. Existing, recovered, and unsaved projects won’t be overwritten.</p>
        <div className="flex gap-2">
          <button type="button" onClick={decline}>Cancel</button>
          <button type="button" onClick={confirm}>Join Studio Session</button>
        </div>
      </div>
    </StudioModalShell>
  );
}
