import { CollabAssetChannel, type CollabAssetSource } from '../utils/collabAssetChannel';
import { makeSharedWavDraft, type NativeSharedWavReceipt, type SharedWavDraft } from '../utils/studioSharedWav';
import { StudioWavOfferController, type StudioWavOfferRef, type StudioWavOfferView,
  type StudioWavRoomBinding, type StudioWavStageGrant } from '../utils/studioSharedWavOffer';
import type { CollabAssetConnection } from '../utils/collabPeerMesh';
import type { DawHistorySnapshot } from '../utils/commandHistory';
import type { TimelineRegion } from '../types/daw';
import { createStudioWavBridge, type LocalStudioWavDraft } from './studioWavBridge';

export type StudioAudioProgress = {
  direction: 'send' | 'receive';
  phase: 'waiting' | 'transferring' | 'verifying' | 'ready' | 'failed' | 'declined' | 'canceled';
  bytes?: number;
  byteLength?: number;
};

interface StudioAudioExchangeHooks {
  sendOffer(targetPeerId: string, offerId: string, draft: SharedWavDraft): boolean;
  sendAnswer(ref: StudioWavOfferRef, decision: 'accept' | 'decline'): boolean;
  // Invoked only after the guest explicitly accepted the exact offer.
  openReceivingDraft(grant: StudioWavStageGrant): Promise<LocalStudioWavDraft>;
  // Accepts only the one verified asset, not the host's full document.
  onPlayableRegion(region: TimelineRegion, ref: StudioWavOfferRef, local: LocalStudioWavDraft): boolean;
  onState(incoming: StudioWavOfferView | null, progress?: StudioAudioProgress): void;
  onReadyPeers?(peerIds: string[]): void;
  bridge?: ReturnType<typeof createStudioWavBridge>;
}

type Lane = {
  channel: RTCDataChannel;
  asset: CollabAssetChannel<NativeSharedWavReceipt>;
  staged?: { grant: StudioWavStageGrant; local: LocalStudioWavDraft };
};
type Outgoing = {
  ref: StudioWavOfferRef;
  target: string;
  controller: AbortController;
  source: CollabAssetSource;
  size: number;
  running: boolean;
  timer: ReturnType<typeof setTimeout>;
};

function sameRef(left: StudioWavOfferRef, right: StudioWavOfferRef): boolean {
  return left.roomCode === right.roomCode && left.roomEpoch === right.roomEpoch &&
    left.peerId === right.peerId && left.revision === right.revision && left.offerId === right.offerId;
}

export class StudioAudioExchange {
  private binding: StudioWavRoomBinding | null = null;
  private readonly permits: StudioWavOfferController;
  private readonly lanes = new Map<string, Lane>();
  private readonly bridge: ReturnType<typeof createStudioWavBridge>;
  private outgoing: Outgoing | null = null;
  private preparing: AbortController | null = null;

  constructor(private readonly hooks: StudioAudioExchangeHooks) {
    this.bridge = hooks.bridge ?? createStudioWavBridge();
    this.permits = new StudioWavOfferController({
      now: () => Date.now(),
      schedule: (ms, expire) => {
        const timer = setTimeout(() => { expire(); this.receiveProgress('canceled'); }, ms);
        return () => clearTimeout(timer);
      },
    });
  }

  update(binding: StudioWavRoomBinding | null) {
    const before = this.permits.view()?.ref;
    if (!this.permits.updateRoom(binding)) return;
    this.binding = binding;
    if (this.outgoing && !this.outgoingStillLive(this.outgoing)) this.clearOutbound('canceled');
    if (before && !this.permits.view()) this.hooks.onState(null, { direction: 'receive', phase: 'canceled' });
    if (!binding) {
      this.preparing?.abort();
      for (const lane of this.lanes.values()) lane.asset.close();
      this.lanes.clear();
      this.emitReady();
    }
  }

  attach({ peerId, channel, maxMessageSize }: CollabAssetConnection): () => void {
    const before = this.lanes.get(peerId);
    before?.asset.close();
    const lane: Lane = { channel, asset: new CollabAssetChannel(channel, {
      maxMessageSize,
      beginReceive: async (proof, wireSignal) => {
        const binding = this.binding;
        const view = this.permits.view();
        if (!binding || !view || this.lanes.get(peerId) !== lane || wireSignal.aborted) {
          throw new Error('There is no current local WAV authorization.');
        }
        const grant = this.permits.beginStage({ roomCode: binding.roomCode, roomEpoch: binding.roomEpoch, peerId },
          view.ref, proof);
        if (!grant) throw new Error('This WAV is not the one you accepted.');
        let sink: Awaited<ReturnType<typeof this.bridge.reserveSink>> | undefined;
        let done = false;
        try {
          const local = await this.hooks.openReceivingDraft(grant);
          if (!this.permits.mayStage(grant) || !local.stillCurrent() || this.lanes.get(peerId) !== lane) {
            throw new Error('The audio offer or local draft changed.');
          }
          const signal = AbortSignal.any([grant.signal, wireSignal]);
          sink = await this.bridge.reserveSink(local, grant.descriptor, signal);
          if (!this.permits.mayStage(grant) || signal.aborted) throw new Error('The local audio authorization expired.');
          lane.staged = { grant, local };
          const verifiedSink = sink;
          let expiry: (() => void) | null = null;
          const retire = () => { void verifiedSink.abort(); };
          signal.addEventListener('abort', retire, { once: true });
          expiry = () => signal.removeEventListener('abort', retire);
          this.receiveProgress('transferring', 0, proof.byteLength);
          return {
            write: async (offset, bytes, writeSignal) => {
              if (!this.permits.mayStage(grant)) throw new Error('The current WAV changed.');
              await verifiedSink.write(offset, bytes, writeSignal);
              this.receiveProgress('transferring', offset + bytes.byteLength, proof.byteLength);
            },
            finish: async finishSignal => {
              if (!this.permits.mayStage(grant)) throw new Error('The local audio authorization expired.');
              this.receiveProgress('verifying', proof.byteLength, proof.byteLength);
              const receipt = await verifiedSink.finish(finishSignal);
              if (!local.stillCurrent() || !this.permits.completeStage(grant, receipt)) {
                throw new Error('The local audio receipt could not be applied to this studio.');
              }
              const snapshot = this.permits.takeReady(grant);
              const region = snapshot?.regions.find(r => r.id === grant.descriptor.regionId);
              if (!region || !local.stillCurrent() || !this.hooks.onPlayableRegion(region, grant.ref, local)) {
                throw new Error('The verified WAV was not placed into a different draft.');
              }
              done = true;
              expiry?.();
              return receipt;
            },
            abort: async () => {
              expiry?.();
              if (!done) this.permits.cancel(grant.ref);
              if (lane.staged?.grant === grant) lane.staged = undefined;
              await verifiedSink.abort();
            },
          };
        } catch (error) {
          this.permits.cancel(grant.ref);
          await sink?.abort();
          throw error;
        }
      },
      onReceived: () => {
        const stage = lane.staged;
        lane.staged = undefined;
        if (!stage || this.lanes.get(peerId) !== lane) return;
        this.receiveProgress('ready');
      },
      onReceiveError: () => this.receiveProgress('failed'),
    }) };
    this.lanes.set(peerId, lane);
    const refresh = () => this.emitReady();
    channel.addEventListener('open', refresh);
    channel.addEventListener('close', refresh);
    this.emitReady();
    return () => {
      channel.removeEventListener('open', refresh);
      channel.removeEventListener('close', refresh);
      lane.asset.close();
      if (this.lanes.get(peerId) === lane) {
        this.lanes.delete(peerId);
        this.emitReady();
        const view = this.permits.view();
        if (view?.ref.peerId === peerId) {
          this.permits.cancel(view.ref);
          this.receiveProgress('canceled');
        }
        if (this.outgoing?.target === peerId) this.clearOutbound('canceled');
      }
    };
  }

  private emitReady() {
    this.hooks.onReadyPeers?.(Array.from(this.lanes).filter(([, lane]) => lane.channel.readyState === 'open')
      .map(([id]) => id));
  }

  receiveOffer(fromPeerId: string, envelope: unknown): boolean {
    if (!this.binding || !this.lanes.has(fromPeerId)) return false;
    const { roomCode, roomEpoch } = this.binding;
    const accepted = this.permits.receiveOffer({ roomCode, roomEpoch, peerId: fromPeerId }, envelope);
    if (accepted) this.hooks.onState(this.permits.view());
    return accepted;
  }

  decide(ref: StudioWavOfferRef, decision: 'accept' | 'decline'): boolean {
    const lane = this.lanes.get(ref.peerId);
    if (decision === 'accept' && lane?.channel.readyState !== 'open') return false;
    const accepted = decision === 'accept' ? this.permits.accept(ref) : this.permits.cancel(ref);
    if (!accepted) return false;
    if (!this.hooks.sendAnswer(ref, decision)) {
      this.permits.cancel(ref);
      this.receiveProgress('failed');
      return false;
    }
    this.receiveProgress(decision === 'accept' ? 'waiting' : 'declined');
    return true;
  }

  async offer(target: string, draft: LocalStudioWavDraft, snapshot: DawHistorySnapshot, regionId: string) {
    const binding = this.binding;
    const lane = this.lanes.get(target);
    const clip = snapshot.regions.find(r => r.id === regionId);
    if (!binding || lane?.channel.readyState !== 'open' || this.outgoing || this.preparing ||
        !this.binding?.peerIds.includes(target) || !clip?.wavPath || clip.kind !== 'audio') return false;
    const controller = new AbortController();
    this.preparing = controller;
    this.hooks.onState(this.permits.view(), { direction: 'send', phase: 'waiting' });
    let source: CollabAssetSource | undefined;
    let offered = false;
    try {
      const prepared = await this.bridge.prepareSource(draft, clip.wavPath, controller.signal);
      source = prepared.source;
      if (this.binding !== binding || this.lanes.get(target) !== lane || !draft.stillCurrent() || controller.signal.aborted) return false;
      const offerId = crypto.randomUUID().replaceAll('-', '');
      const portable = makeSharedWavDraft(snapshot, { ...prepared.proof,
        regionId, trackId: clip.trackId, assetId: `sha256:${prepared.proof.sha256}` });
      if (!portable) return false;
      const ref = { roomCode: binding.roomCode, roomEpoch: binding.roomEpoch, revision: binding.revision,
        peerId: binding.localPeerId, offerId };
      const timer = setTimeout(() => {
        if (this.outgoing?.ref.offerId === offerId) this.clearOutbound('failed');
      }, 120_000);
      this.outgoing = { ref, target, controller, source, size: prepared.proof.byteLength, running: false, timer };
      this.outgoingAssets.set(offerId, prepared.proof.sha256);
      if (!this.hooks.sendOffer(target, offerId, portable)) {
        this.clearOutbound('failed');
        return false;
      }
      source = undefined; // ownership moved to the exact outbound grant
      offered = true;
      return true;
    } catch {
      return false;
    } finally {
      if (this.preparing === controller) this.preparing = null;
      if (!offered) this.hooks.onState(this.permits.view(), { direction: 'send', phase: 'failed' });
      await source?.close();
    }
  }

  private readonly outgoingAssets = new Map<string, string>();

  async receiveAnswer(fromPeerId: string, ref: StudioWavOfferRef, decision: 'accept' | 'decline') {
    const out = this.outgoing;
    if (!out || out.running || fromPeerId !== out.target || !sameRef(ref, out.ref) || !this.outgoingStillLive(out)) return false;
    if (decision === 'decline') { this.clearOutbound('declined'); return true; }
    const lane = this.lanes.get(fromPeerId);
    const sha256 = this.outgoingAssets.get(out.ref.offerId);
    if (lane?.channel.readyState !== 'open' || !sha256) { this.clearOutbound('failed'); return false; }
    out.running = true;
    try {
      await lane.asset.send({ offerId: ref.offerId, sha256, byteLength: out.size }, {
        read: async (offset, length, signal) => {
          if (!this.outgoingStillLive(out)) throw new Error('Studio Session WAV authorization ended.');
          const data = await out.source.read(offset, length, AbortSignal.any([signal, out.controller.signal]));
          if (this.outgoing === out) this.hooks.onState(this.permits.view(),
            { direction: 'send', phase: 'transferring', bytes: offset + data.byteLength, byteLength: out.size });
          return data;
        },
        close: out.source.close,
      });
      if (this.outgoing === out) this.clearOutbound('ready');
      return true;
    } catch {
      if (this.outgoing === out) this.clearOutbound('failed');
      return false;
    }
  }

  cancel(): void {
    this.preparing?.abort();
    const view = this.permits.view();
    if (view) { this.permits.cancel(view.ref); this.receiveProgress('canceled'); }
    if (this.outgoing) this.clearOutbound('canceled');
  }

  private receiveProgress(phase: StudioAudioProgress['phase'], bytes?: number, byteLength?: number) {
    this.hooks.onState(this.permits.view(), { direction: 'receive', phase, bytes, byteLength });
  }

  private outgoingStillLive(out: Outgoing) {
    const binding = this.binding;
    return this.outgoing === out && !!binding && !out.controller.signal.aborted && binding.roomCode === out.ref.roomCode &&
      binding.roomEpoch === out.ref.roomEpoch && binding.localPeerId === out.ref.peerId &&
      binding.revision === out.ref.revision && binding.peerIds.includes(out.target);
  }

  private clearOutbound(phase: StudioAudioProgress['phase']) {
    const out = this.outgoing;
    if (!out) return;
    this.outgoing = null;
    this.outgoingAssets.delete(out.ref.offerId);
    clearTimeout(out.timer);
    out.controller.abort();
    if (!out.running) void out.source.close();
    this.hooks.onState(this.permits.view(), { direction: 'send', phase, byteLength: out.size });
  }
}
