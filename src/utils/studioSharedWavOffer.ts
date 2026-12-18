import type { DawHistorySnapshot } from './commandHistory';
import {
  inspectSharedWavDraft, SharedWavReceiptMap,
  type SharedWavDescriptor, type SharedWavDraft,
} from './studioSharedWav';

export const STUDIO_WAV_OFFER_MAX_LEASE_MS = 5 * 60 * 1000;
const MAX_SEEN_OFFERS = 256; // fail closed; never evict a replayable offer within this room epoch
const seatLimit = 6;

export interface StudioWavOfferRef {
  roomCode: string;
  roomEpoch: string;
  revision: number;
  peerId: string; // initiator, not a self-reported display name
  offerId: string;
}
export interface StudioWavRoomBinding {
  roomCode: string;
  roomEpoch: string;
  revision: number;
  localPeerId: string;
  peerIds: readonly string[];
}
/** Construct from trusted current signaling/data-channel routing, never from
 * properties copied out of a packet being authorized. */
export interface StudioWavPeerContext {
  roomCode: string;
  roomEpoch: string;
  peerId: string;
}
export interface StudioWavTransferProof {
  offerId: string; // specifically the authoritative ID, not a transport frame ID
  sha256: string;
  byteLength: number;
}
export interface StudioWavStageGrant {
  readonly ref: Readonly<StudioWavOfferRef>;
  readonly descriptor: Readonly<SharedWavDescriptor>;
  readonly signal: AbortSignal;
}
type Phase = 'offered' | 'accepted' | 'staging' | 'ready';
type ActiveOffer = {
  ref: StudioWavOfferRef;
  draft: SharedWavDraft;
  expiresAt: number;
  phase: Phase;
  abort: AbortController;
  stopTimer?: () => void;
  grant?: StudioWavStageGrant;
  receipts: SharedWavReceiptMap;
};
type Hooks = { now: () => number; schedule: (ms: number, fn: () => void) => () => void };
export type StudioWavOfferView = Readonly<{
  ref: Readonly<StudioWavOfferRef>;
  descriptor: Readonly<SharedWavDescriptor>;
  clipName: string;
  phase: Phase;
  expiresInMs: number;
}>;

const refs = ['roomCode', 'roomEpoch', 'revision', 'peerId', 'offerId'];
const own = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const textId = (x: unknown, min: number, max: number): x is string =>
  typeof x === 'string' && x.length >= min && x.length <= max && !/[^A-Za-z0-9_-]/.test(x);
const validRevision = (x: unknown): x is number => typeof x === 'number' && x >= 0 && Number.isSafeInteger(x);
const validOfferId = (x: unknown): x is string =>
  typeof x === 'string' && x.length === 32 && !/[^a-f0-9]/.test(x);

function exactRecord(input: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) return null;
  return Object.keys(input).length === keys.length && keys.every(key => own(input,key)) ?
    input as Record<string, unknown> : null;
}

function parseRef(x: unknown): StudioWavOfferRef | null {
  const a = exactRecord(x,refs);
  if (!a || !textId(a.roomCode,6,32) || !textId(a.roomEpoch,1,64) || !validRevision(a.revision) ||
      !textId(a.peerId,1,64) || !validOfferId(a.offerId)) return null;
  return { roomCode:a.roomCode, roomEpoch:a.roomEpoch, revision:a.revision, peerId:a.peerId, offerId:a.offerId };
}
const sameRef = (a: StudioWavOfferRef,b: StudioWavOfferRef) => a.roomCode === b.roomCode &&
  a.roomEpoch === b.roomEpoch && a.revision === b.revision && a.peerId === b.peerId && a.offerId === b.offerId;
const sameRoom = (a: StudioWavRoomBinding,b: StudioWavRoomBinding) => a.roomCode === b.roomCode &&
  a.roomEpoch === b.roomEpoch && a.localPeerId === b.localPeerId;
const defaults: Hooks = {
  now: () => Date.now(),
  schedule(ms,fn) { const t = setTimeout(fn,ms); return () => clearTimeout(t); },
};

/** One at a time. The controller does not invoke Tauri or start transfers.
 * Route stage/write using the live grant from beginStage and its abort signal.
 * An expired/revoked grant must not reach the native registry; check mayStage
 * just before each out-of-process stage and cancel/clean scratch on abort. */
export class StudioWavOfferController {
  private room: StudioWavRoomBinding | null = null;
  private previousRoom: StudioWavRoomBinding | null = null;
  private readonly seen = new Set<string>();
  private active: ActiveOffer | null = null;

  constructor(private readonly hooks: Hooks = defaults) {}

  updateRoom(next: StudioWavRoomBinding | null): boolean {
    if (!next) { this.room = null; this.drop(); return true; }
    if (!textId(next.roomCode,6,32) || !textId(next.roomEpoch,1,64) ||
        !textId(next.localPeerId,1,64) || !validRevision(next.revision) ||
        !Array.isArray(next.peerIds) || next.peerIds.length > seatLimit ||
        next.peerIds.some(id => !textId(id,1,64)) || new Set(next.peerIds).size !== next.peerIds.length ||
        !next.peerIds.includes(next.localPeerId)) {
      this.room = null; this.drop(); return false;
    }
    if (this.previousRoom && sameRoom(next,this.previousRoom) && next.revision < this.previousRoom.revision) return false;
    const roomChanged = !this.previousRoom || !sameRoom(next,this.previousRoom);
    if (roomChanged) { this.drop(); this.seen.clear(); }
    this.room = { ...next, peerIds: [...next.peerIds] };
    this.previousRoom = this.room;
    this.live(); // also invalidates when a peer leaves or revision moves
    return true;
  }

  receiveOffer(source: StudioWavPeerContext, input: unknown): boolean {
    if (this.live() || this.seen.size >= MAX_SEEN_OFFERS) return false;
    const envelope = exactRecord(input,['ref','expiresAt','draft']);
    const ref = envelope && parseRef(envelope.ref);
    const now = this.hooks.now();
    if (!envelope || !ref || !this.sourceMatches(ref,source) || this.seen.has(ref.offerId) ||
        !Number.isSafeInteger(now) || now < 0 || typeof envelope.expiresAt !== 'number' ||
        !Number.isSafeInteger(envelope.expiresAt) || envelope.expiresAt <= now ||
        envelope.expiresAt - now > STUDIO_WAV_OFFER_MAX_LEASE_MS) return false;
    const draft = inspectSharedWavDraft(envelope.draft);
    if (!draft) return false;
    this.seen.add(ref.offerId);
    const offer: ActiveOffer = { ref, draft, expiresAt: envelope.expiresAt, phase:'offered',
      abort:new AbortController(), receipts:new SharedWavReceiptMap() };
    this.active = offer;
    offer.stopTimer = this.hooks.schedule(offer.expiresAt-now,() => {
      if (this.active === offer) this.drop();
    });
    return true;
  }

  view(): StudioWavOfferView | null {
    const a = this.live();
    return a && {ref:{...a.ref}, descriptor:{...a.draft.audio.descriptor},
      clipName:a.draft.audio.clip.name,phase:a.phase, expiresInMs:a.expiresAt-this.hooks.now()};
  }

  /** Call only from the guest's explicit confirmation on the displayed ref. */
  accept(input: unknown): boolean {
    const a = this.match(input);
    if (!a || a.phase !== 'offered') return false;
    a.phase = 'accepted';
    return true;
  }

  cancel(input: unknown): boolean {
    if (!this.match(input)) return false;
    this.drop();
    return true;
  }

  cancelFromPeer(source: StudioWavPeerContext,input: unknown): boolean {
    const a = this.match(input);
    return !!a && this.sourceMatches(a.ref,source) && this.cancel(input);
  }

  beginStage(source: StudioWavPeerContext,input: unknown,proof: unknown): StudioWavStageGrant | null {
    const a = this.match(input);
    const p = exactRecord(proof,['offerId','sha256','byteLength']);
    if (!a || a.phase !== 'accepted' || !this.sourceMatches(a.ref,source) || !p ||
        p.offerId !== a.ref.offerId || p.sha256 !== a.draft.audio.descriptor.sha256 ||
        p.byteLength !== a.draft.audio.descriptor.byteLength) return null;
    const ref = Object.freeze({...a.ref});
    const descriptor = Object.freeze({...a.draft.audio.descriptor});
    const grant = Object.freeze({ref,descriptor,signal:a.abort.signal});
    a.grant = grant;
    a.phase = 'staging';
    return grant;
  }

  mayStage(grant: StudioWavStageGrant): boolean {
    const a = this.live();
    return !!a && a.phase === 'staging' && a.grant === grant && !a.abort.signal.aborted;
  }

  /** A receipt is a result of the exact local native writer, not a network message. */
  completeStage(grant: StudioWavStageGrant, receipt: unknown): boolean {
    if (!this.mayStage(grant)) return false;
    const a = this.active!;
    if (!a.receipts.acceptNativeReceipt(a.draft.audio.descriptor,receipt)) { this.drop(); return false; }
    a.phase = 'ready';
    return true;
  }

  /** Returns the exact user-accepted pathless draft plus the verified local route.
   * Consume once; do not accept a replacement externally supplied snapshot. */
  takeReady(grant: StudioWavStageGrant): DawHistorySnapshot | null {
    const a = this.live();
    if (!a || a.phase !== 'ready' || a.grant !== grant) return null;
    const ready = a.receipts.materialize(a.draft);
    this.drop(!ready);
    return ready;
  }

  private current(r: StudioWavOfferRef): boolean {
    const c = this.room;
    return !!c && r.roomCode === c.roomCode && r.roomEpoch === c.roomEpoch && r.revision === c.revision &&
      r.peerId !== c.localPeerId && c.peerIds.includes(r.peerId);
  }

  private sourceMatches(r: StudioWavOfferRef,s: StudioWavPeerContext): boolean {
    return !!s && this.current(r) && s.roomCode === r.roomCode && s.roomEpoch === r.roomEpoch && s.peerId === r.peerId;
  }

  private live(): ActiveOffer | null {
    if (!this.active) return null;
    const now = this.hooks.now();
    if (!Number.isSafeInteger(now) || now < 0 || now >= this.active.expiresAt || !this.current(this.active.ref)) this.drop();
    return this.active;
  }

  private match(input: unknown): ActiveOffer | null {
    const a = this.live(), ref = parseRef(input);
    return a && ref && sameRef(a.ref,ref) ? a : null;
  }

  private drop(abort = true): void {
    const a = this.active;
    if (!a) return;
    this.active = null; // callbacks must not access the old grant during abort dispatch
    a.stopTimer?.();
    a.receipts.clear();
    if (abort) a.abort.abort();
  }
}
