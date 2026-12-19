import { invoke, isTauri } from '@tauri-apps/api/core';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { isWindowsLanHostRuntime } from '../engine/lanHostEntryGate';
import { LanPairingDialog, type LanPairingAction, type LanPairingResult, type LanPairingState } from './LanPairingDialog';

export type LanHostPairingState = Extract<LanPairingState, { role: 'host' }>;
export type LanHostPairingAction = Extract<LanPairingAction, { kind: 'start' | 'decide' }>
  | { kind: 'stop' | 'reset' };

export interface LanHostAdapter {
  /** Cached, stable snapshots. Only the native validated interface list belongs in setup. */
  getState(): LanHostPairingState;
  subscribe(listener: () => void): () => void;
  /** Optional local status/interface refresh. Never starts or shares a link. */
  open?(): void;
  /** No hidden pairing or live remote editing after dismissing this panel. */
  close?(): void;
  pairingAction(action: LanHostPairingAction): Promise<LanPairingResult>;
}

const unavailable: LanHostPairingState = { role: 'host', phase: 'unavailable' };
const getUnavailable = () => unavailable;
const noCleanup = () => {};

export function useAuthorizedWindowsLanAdapter<T extends object>(adapter?: T) {
  const [approvedAdapter, setApprovedAdapter] = useState<T>();
  useEffect(() => {
    let active = true;
    if (!adapter || !isTauri()) return;
    try {
      const { protocol, host, username, password } = new URL(window.location.href);
      if (!isWindowsLanHostRuntime({
        native: true, label: getCurrentWebviewWindow().label, userAgent: navigator.userAgent,
        protocol, host, username, password,
      })) return;
      // Do not replace this with plugin:studio-link|...; that would bypass the
      // app-level gate, which remains false for all current public builds.
      void invoke<unknown>('get_lan_native_capability').then(value => {
        if (active) setApprovedAdapter(value === true ? adapter : undefined);
      }, () => { if (active) setApprovedAdapter(undefined); });
    } catch { setApprovedAdapter(undefined); }
    return () => { active = false; };
  }, [adapter]);

  return approvedAdapter === adapter ? adapter : undefined;
}

export function useLanHostEntry(adapter?: LanHostAdapter) {
  const allowedAdapter = useAuthorizedWindowsLanAdapter(adapter);
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [allowedAdapter]);
  const getState = useCallback(() => allowedAdapter?.getState() ?? unavailable, [allowedAdapter]);
  const subscribe = useCallback((listener: () => void) => allowedAdapter?.subscribe(listener) ?? noCleanup, [allowedAdapter]);
  const state = useSyncExternalStore(subscribe, getState, getUnavailable);
  const available = !!allowedAdapter && state.phase !== 'unavailable';

  const openHost = available ? () => {
    allowedAdapter?.open?.();
    setOpen(true);
  } : undefined;

  const dispatch = async (action: LanPairingAction): Promise<LanPairingResult> => {
    if (!allowedAdapter) return 'failed';
    const current = allowedAdapter.getState();
    switch (action.kind) {
      case 'start':
        return current.phase === 'setup' && current.interfaces.some(item => item.id === action.interfaceId)
          ? allowedAdapter.pairingAction(action) : 'failed';
      case 'decide':
        return current.phase === 'approval' && current.requestId === action.requestId
          ? allowedAdapter.pairingAction(action) : 'failed';
      case 'stop':
        return current.phase === 'offering' || current.phase === 'approval' ||
          current.phase === 'connecting' || current.phase === 'connected'
          ? allowedAdapter.pairingAction({ kind: 'stop' }) : 'failed';
      case 'reset':
        return current.phase === 'error' ? allowedAdapter.pairingAction({ kind: 'reset' }) : 'failed';
      default:
        return 'failed';
    }
  };

  return {
    openHost,
    dialog: available && <LanPairingDialog open={open} capable={true} state={state}
      onClose={() => { allowedAdapter?.close?.(); setOpen(false); }} onAction={dispatch} />,
  };
}
