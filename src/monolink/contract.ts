import type { LanCompanionConnection, LanCompanionRequest } from '../components/LanCompanion';
import type { LanPairingAction, LanPairingResult, LanPairingState } from '../components/LanPairingDialog';

export type GuestPairingAction = Extract<LanPairingAction, { kind: 'join' }>
  | { kind: 'cancel' | 'disconnect' | 'request-permission' | 'reset' };
export type LanCompanionCommandRequest = LanCompanionRequest;
export type MonoLinkState = Readonly<{
  pairing: Extract<LanPairingState, { role: 'guest' }>;
  companion: LanCompanionConnection;
}>;

/** Gate injection on verified native capability. Never supply an internet or mock fallback. */
export interface MonoLinkAdapter {
  /** Synchronous cached snapshot. Keep its reference stable until the state changes. */
  getState(): MonoLinkState;
  subscribe(listener: () => void): () => void;
  pairingAction(action: GuestPairingAction): Promise<LanPairingResult>;
  submit(request: LanCompanionRequest): Promise<'applied' | 'stale' | 'rejected'>;
}
