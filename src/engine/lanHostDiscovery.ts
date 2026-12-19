import type { LanPairingInterface, LanPairingResult } from '../components/LanPairingDialog';

export interface LanHostDiscoveryState {
  /** Derived from the same native pinned/discovery capability. No frontend read activates it. */
  supported: boolean;
  /** Durable preference from the native adapter, not whether a listener is currently available. */
  enabled: boolean;
  interfaces: readonly LanPairingInterface[];
  interfaceId: string | null;
  status: 'off' | 'waiting-project' | 'advertising' | 'network-loss' | 'blocked';
  /** Public random suffix for the currently live advertisement only. */
  studioSuffix?: string;
  /** Value supplied by the live first-pair transcript. Never a credential; don't persist it. */
  pending?: { id: string; displayName: string; comparisonCode: string; expiresAt: number };
  trustedDevices: readonly { id: string; displayName: string }[];
}

export type LanHostDiscoveryAction =
  | { kind: 'enable'; interfaceId: string }
  | { kind: 'disable' }
  | { kind: 'decide'; requestId: string; approved: false }
  | { kind: 'decide'; requestId: string; approved: true; matchConfirmed: true }
  | { kind: 'forget'; deviceId: string };

export interface LanHostDiscoveryAdapter {
  /** Stable cached snapshot: subscribe before awaiting any asynchronous reads. */
  getState(): LanHostDiscoveryState;
  subscribe(listener: () => void): () => void;
  /** Explicit panel opening may refresh read-only state. It must never advertise, connect or approve. */
  open?(): void;
  /** The native side owns persistence, Wi-Fi/project revalidation, trusted identity and revocation. */
  act(action: LanHostDiscoveryAction): Promise<LanPairingResult>;
}

export const unavailableDiscovery: LanHostDiscoveryState = {
  supported: false, enabled: false, interfaces: [], interfaceId: null,
  status: 'off', trustedDevices: [],
};

// Render only a bounded, plain comparison value from the native transcript.
export function isSafeComparisonDisplay(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 96 &&
    value === value.trim() && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);
}

export function liveDiscoveryRequest(state: LanHostDiscoveryState, now: number) {
  const { pending, supported, enabled, status, interfaceId, interfaces } = state;
  if (!supported || !enabled || status !== 'advertising' || !interfaceId ||
      !interfaces.some(option => option.id === interfaceId) || !pending || !pending.id ||
      !isSafeComparisonDisplay(pending.comparisonCode) || !Number.isFinite(pending.expiresAt) || pending.expiresAt <= now) return;
  return pending;
}

export function canSendHostDiscoveryAction(state: LanHostDiscoveryState, action: LanHostDiscoveryAction, now: number) {
  if (!state.supported) return false;
  switch (action.kind) {
    case 'enable': return !state.enabled && state.interfaces.some(option => option.id === action.interfaceId);
    case 'disable': return state.enabled;
    case 'decide': return liveDiscoveryRequest(state, now)?.id === action.requestId &&
      (!action.approved || action.matchConfirmed === true);
    case 'forget': return state.trustedDevices.some(device => device.id === action.deviceId);
  }
}
