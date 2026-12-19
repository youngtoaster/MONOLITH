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
  readonly discovery?: StudioDiscoveryAdapter;
  /** Synchronous cached snapshot. Keep its reference stable until the state changes. */
  getState(): MonoLinkState;
  subscribe(listener: () => void): () => void;
  pairingAction(action: GuestPairingAction): Promise<LanPairingResult>;
  submit(request: LanCompanionRequest): Promise<'applied' | 'stale' | 'rejected'>;
}

export type StudioCandidate = Readonly<{ candidateId: string; label: string; expiresAt: number }>;
export type TrustedStudio = Readonly<{ deviceId: string; label: string }>;
type DiscoveryPhase =
  | { phase: 'idle' | 'searching' | 'none' | 'permission' | 'error' | 'reconnecting' }
  | { phase: 'results'; candidates: readonly StudioCandidate[] }
  | { phase: 'confirm' | 'waiting'; attemptId: string; code: string; expiresAt: number };

export type StudioDiscoveryState = Readonly<DiscoveryPhase & {
  trusted: readonly TrustedStudio[];
  autoReconnect: boolean;
}>;

/**
 * Optional verified native adapter. Labels are sanitized studio aliases, not
 * project titles. IDs are opaque and deadlines use Unix milliseconds. Codes
 * are emitted only for authenticated compare attempts and never remembered.
 * This view cannot grant connection authority or accept project snapshots.
 */
export interface StudioDiscoveryAdapter {
  /** Debug/native listing proof exposes no pairing or trust actions. */
  readonly listingOnly?: true;
  getState(): StudioDiscoveryState;
  subscribe(listener: () => void): () => void;
  search(): Promise<void>;
  /** Stops browsing and atomically invalidates in-flight enrollment; safe during select/approve. */
  stop(): Promise<void>;
  select(candidateId: string): Promise<void>;
  approve(attemptId: string): Promise<void>;
  cancel(attemptId: string): Promise<void>;
  /** Native foreground reconnect is restricted to its latest mutually trusted specific PC. */
  setAutoReconnect(enabled: boolean): Promise<void>;
  forget(deviceId: string): Promise<void>;
}
