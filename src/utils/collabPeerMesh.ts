import { sanitizeCursorPayload, type CollabCursorPayload } from './collabProtocol';

export type CollabRtcSignal =
  | { description: { type: 'offer' | 'answer'; sdp: string }; candidate?: never }
  | { candidate: RTCIceCandidateInit | null; description?: never };

export interface MeshCursor {
  cursor: CollabCursorPayload;
  selectedTrackId?: string | null;
  sequence: number;
}

export interface CollabAssetConnection {
  /** Authenticated room peer owning this negotiated RTCPeerConnection. */
  peerId: string;
  channel: RTCDataChannel;
  maxMessageSize: () => number | undefined;
}

interface MeshOptions {
  peerId: string;
  iceServers: RTCIceServer[];
  sendSignal: (targetPeerId: string, signal: CollabRtcSignal) => void;
  onCursor: (peerId: string, update: MeshCursor) => void;
  /** Opt in locally; the remote peer must also be declared capable by the room roster. */
  onAssetChannel?: (connection: CollabAssetConnection) => (() => void) | void;
  createConnection?: (config: RTCConfiguration) => RTCPeerConnection;
}

interface PeerLink {
  id: string;
  pc: RTCPeerConnection;
  startsOffer: boolean;
  channel: RTCDataChannel | null;
  assetAuthorized: boolean;
  assetOffered: boolean;
  asset?: {
    channel: RTCDataChannel;
    closed: () => void;
    dispose?: () => void;
  };
  queue: Promise<void>;
  pendingSignals: number;
  pendingCandidates: Array<RTCIceCandidateInit | null>;
  lastSequence: number;
  receiveWindowAt: number;
  receivedInWindow: number;
}

const CHANNEL_LABEL = 'monolith-presence-v1';
export const COLLAB_ASSET_CHANNEL_LABEL = 'monolith-assets-v2';
const MAX_REMOTE_PEERS = 5;
const MAX_BUFFERED_PRESENCE = 8 * 1024;
const MAX_PRESENCE_LENGTH = 2048;
const MAX_PENDING_SIGNALS = 128;
const MAX_PENDING_CANDIDATES = 64;

function decodeCursor(data: unknown): MeshCursor | null {
  if (typeof data !== 'string' || data.length > MAX_PRESENCE_LENGTH) return null;
  try {
    const parsed = JSON.parse(data);
    if (!Number.isSafeInteger(parsed?.sequence) || parsed.sequence < 1) return null;
    const cursor = sanitizeCursorPayload(parsed.cursor);
    if (!cursor) return null;
    const id = parsed.selectedTrackId;
    return {
      cursor,
      sequence: parsed.sequence,
      selectedTrackId: id === null || (typeof id === 'string' && id.length <= 64) ? id : undefined,
    };
  } catch {
    return null;
  }
}

/** Unreliable, low-latency presence; authoritative project edits stay on the
 * ordered server connection. Use the same cursor sequence on both paths. */
export class CollabPeerMesh {
  private readonly links = new Map<string, PeerLink>();
  private closed = false;

  private readonly options: MeshOptions;

  constructor(options: MeshOptions) { this.options = options; }

  /** Pass asset-capable IDs from the authenticated roster on every update.
   * Capability is latched at pair creation; loss revokes the lane immediately.
   * Late opt-in requires a fresh authenticated connection, not renegotiation. */
  updatePeers(ids: readonly string[], assetPeerIds: readonly string[] = []): void {
    if (this.closed) return;
    const members = new Set([...new Set(ids.filter(id => id !== this.options.peerId))].slice(0, MAX_REMOTE_PEERS));
    const assetMembers = new Set(this.options.onAssetChannel && assetPeerIds.includes(this.options.peerId) ? assetPeerIds : []);
    for (const [id, link] of this.links) {
      if (!members.has(id)) this.closeLink(link);
      else if (link.assetAuthorized && !assetMembers.has(id)) {
        link.assetAuthorized = false;
        this.releaseAsset(link);
      }
    }
    for (const id of members) {
      if (!this.links.has(id)) this.openLink(id, assetMembers.has(id));
    }
  }

  receiveSignal(fromPeerId: string, signal: CollabRtcSignal): void {
    const link = this.links.get(fromPeerId);
    if (!link || !signal || link.pendingSignals >= MAX_PENDING_SIGNALS) return;
    link.pendingSignals += 1;
    this.enqueue(link, async () => {
      try {
        if (!this.active(link)) return;
        const description = signal.description;
        if (description) {
          if (description.type !== (link.startsOffer ? 'answer' : 'offer') ||
              typeof description.sdp !== 'string' || description.sdp.length > 65536 ||
              link.pc.remoteDescription !== null) return;
          await link.pc.setRemoteDescription(description);
          if (!this.active(link)) return;
          for (const candidate of link.pendingCandidates.splice(0)) {
            if (!this.active(link)) return;
            await this.addCandidate(link, candidate);
          }
          if (description.type === 'offer' && this.active(link)) {
            await link.pc.setLocalDescription(await link.pc.createAnswer());
            this.sendDescription(link);
          }
        } else if (signal.candidate === null || typeof signal.candidate?.candidate === 'string') {
          if (link.pc.remoteDescription) {
            await this.addCandidate(link, signal.candidate);
          } else if (link.pendingCandidates.length < MAX_PENDING_CANDIDATES) {
            link.pendingCandidates.push(signal.candidate);
          }
        }
      } finally {
        link.pendingSignals -= 1;
      }
    });
  }

  /** Returns only destination IDs queued to an open RTC channel. Send the
   * same sequenced cursor to remaining peers through the room server. */
  sendCursor(cursor: CollabCursorPayload, selectedTrackId: string | null | undefined, sequence: number): string[] {
    if (!Number.isSafeInteger(sequence) || sequence < 1) return [];
    const encoded = JSON.stringify({ cursor, selectedTrackId, sequence });
    if (encoded.length > MAX_PRESENCE_LENGTH) return [];
    const sent: string[] = [];
    for (const link of this.links.values()) {
      const channel = link.channel;
      if (link.pc.connectionState !== 'connected' || channel?.readyState !== 'open' ||
          channel.bufferedAmount > MAX_BUFFERED_PRESENCE) continue;
      try {
        channel.send(encoded);
        sent.push(link.id);
      } catch {
        // Close/backpressure can change between the check and send. Fallback
        // must still send this same packet to this participant.
      }
    }
    return sent;
  }

  close(): void {
    this.closed = true;
    for (const link of this.links.values()) this.closeLink(link);
  }

  private active(link: PeerLink): boolean {
    return !this.closed && this.links.get(link.id) === link && link.pc.signalingState !== 'closed';
  }

  private openLink(id: string, assetAuthorized: boolean): void {
    try {
      const make = this.options.createConnection ?? (config => new RTCPeerConnection(config));
      const pc = make({ iceServers: this.options.iceServers });
      const link: PeerLink = {
        id, pc, startsOffer: this.options.peerId < id, channel: null, assetAuthorized, assetOffered: false,
        queue: Promise.resolve(), pendingSignals: 0, pendingCandidates: [], lastSequence: 0,
        receiveWindowAt: 0, receivedInWindow: 0,
      };
      this.links.set(id, link);
      pc.onicecandidate = event => {
        if (event.candidate && this.active(link)) {
          this.options.sendSignal(id, { candidate: event.candidate.toJSON() });
        }
      };
      pc.ondatachannel = ({ channel }) => {
        if (!this.active(link) || link.startsOffer) {
          channel.close();
          return;
        }
        if (channel.label === CHANNEL_LABEL && !link.channel) this.bindChannel(link, channel);
        else if (channel.label === COLLAB_ASSET_CHANNEL_LABEL) this.bindAsset(link, channel);
        else channel.close();
      };
      if (link.startsOffer) {
        this.bindChannel(link, pc.createDataChannel(CHANNEL_LABEL, { ordered: false, maxRetransmits: 0 }));
        if (link.assetAuthorized) {
          try {
            this.bindAsset(link, pc.createDataChannel(COLLAB_ASSET_CHANNEL_LABEL, { ordered: true }));
          } catch {
            // A failed optional asset lane does not stop presence negotiation.
            this.releaseAsset(link);
          }
        }
        this.enqueue(link, async () => {
          if (!this.active(link)) return;
          await pc.setLocalDescription(await pc.createOffer());
          this.sendDescription(link);
        });
      }
    } catch {
      const link = this.links.get(id);
      if (link) this.closeLink(link);
      // RTC unavailable: the existing WebSocket still carries presence.
    }
  }

  private enqueue(link: PeerLink, work: () => Promise<void>): void {
    link.queue = link.queue.then(work).catch(() => {
      // Keep the queue alive: stale/invalid peer signaling must not affect
      // authoritative edits or any other pair.
    });
  }

  private async addCandidate(link: PeerLink, candidate: RTCIceCandidateInit | null): Promise<void> {
    if (!this.active(link)) return;
    try {
      await link.pc.addIceCandidate(candidate ?? undefined);
    } catch {
      // One unusable trickle candidate does not invalidate other candidates.
    }
  }

  private sendDescription(link: PeerLink): void {
    if (!this.active(link)) return;
    const desc = link.pc.localDescription;
    if (desc?.type === 'offer' || desc?.type === 'answer') {
      this.options.sendSignal(link.id, { description: { type: desc.type, sdp: desc.sdp } });
    }
  }

  private bindChannel(link: PeerLink, channel: RTCDataChannel): void {
    link.channel = channel;
    channel.onmessage = event => {
      if (!this.active(link)) return;
      const now = Date.now();
      if (now - link.receiveWindowAt >= 1000) {
        link.receiveWindowAt = now;
        link.receivedInWindow = 0;
      }
      if (++link.receivedInWindow > 120) return;
      const decoded = decodeCursor(event.data);
      if (!decoded || decoded.sequence <= link.lastSequence) return;
      link.lastSequence = decoded.sequence;
      this.options.onCursor(link.id, decoded);
    };
  }

  private bindAsset(link: PeerLink, channel: RTCDataChannel): void {
    const handler = this.options.onAssetChannel;
    if (!handler || !this.active(link) || !link.assetAuthorized || link.assetOffered ||
        (channel.readyState !== 'connecting' && channel.readyState !== 'open') || !channel.ordered || channel.maxRetransmits !== null || channel.maxPacketLifeTime !== null) {
      channel.close();
      return;
    }
    link.assetOffered = true;
    const closed = (): void => {
      if (link.asset?.channel === channel) this.releaseAsset(link);
    };
    const asset: NonNullable<PeerLink['asset']> = { channel, closed };
    link.asset = asset;
    try {
      channel.addEventListener('close', closed);
      channel.addEventListener('error', closed);
      const dispose = handler({ peerId: link.id, channel, maxMessageSize: () => link.pc.sctp?.maxMessageSize });
      if (typeof dispose === 'function') {
        if (link.asset === asset) asset.dispose = dispose;
        else try { dispose(); } catch { /* optional handler */ }
      }
    } catch {
      if (link.asset === asset) this.releaseAsset(link);
    }
  }

  private releaseAsset(link: PeerLink): void {
    const asset = link.asset;
    if (!asset) return;
    link.asset = undefined;
    const { channel, closed, dispose } = asset;
    try {
      channel.removeEventListener('close', closed);
      channel.removeEventListener('error', closed);
    } catch { /* optional lane cleanup */ }
    try { dispose?.(); } catch { /* keep other lanes alive */ }
    try { channel.close(); } catch { /* keep other lanes alive */ }
  }

  private closeLink(link: PeerLink): void {
    this.links.delete(link.id);
    link.pc.onicecandidate = null;
    link.pc.ondatachannel = null;
    this.releaseAsset(link);
    if (link.channel) {
      link.channel.onmessage = null;
      link.channel.close();
    }
    link.pc.close();
  }
}
