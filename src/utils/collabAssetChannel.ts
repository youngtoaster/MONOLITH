export const ASSET_FRAME_BYTES = 16 * 1024;
export const MAX_COLLAB_ASSET_BYTES = 32 * 1024 * 1024;
const HEADER_BYTES = 20;
const WINDOW_FRAMES = 8;
const BUFFER_HIGH = 256 * 1024;
const BUFFER_LOW = 64 * 1024;
const MAX_CONTROL = 512;
const HASH = /^[a-f0-9]{64}$/;
const ID = /^[a-f0-9]{32}$/;

export interface CollabAssetOffer {
  /** Room-authoritative offer identifier, never the per-transfer frame id. */
  offerId: string;
  sha256: string;
  byteLength: number;
}

export interface CollabAssetSource {
  read(offset: number, length: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>>;
  close(): void | Promise<void>;
}

export interface CollabAssetSink<Receipt> {
  write(offset: number, data: Uint8Array<ArrayBuffer>, signal: AbortSignal): Promise<void>;
  /** Verifies the exact expected hash and bytes, then publishes only to the locally reserved destination. */
  finish(signal: AbortSignal): Promise<Receipt>;
  /** Must retire only the owned uncommitted stage; may race a failed write or finish. */
  abort(): void | Promise<void>;
}

interface Options<Receipt> {
  /** Reject unless the room/document already authorizes this exact offer. Do not trust sender paths. */
  beginReceive(offer: CollabAssetOffer, signal: AbortSignal): Promise<CollabAssetSink<Receipt>>;
  onReceived(receipt: Receipt, offer: CollabAssetOffer): void;
  onReceiveError?(error: Error, offer: CollabAssetOffer): void;
  maxMessageSize?(): number | undefined;
  timeoutMs?: number;
}

type Control =
  | ({ type: 'offer'; id: string } & CollabAssetOffer)
  | { type: 'accept' | 'finish' | 'done' | 'abort'; id: string }
  | { type: 'ack'; id: string; offset: number };

interface State {
  id: string;
  offer: CollabAssetOffer;
  abort: AbortController;
  expiry?: ReturnType<typeof setTimeout>;
}

interface Upload extends State {
  role: 'send';
  phase: 'offer' | 'stream' | 'finish';
  source: CollabAssetSource;
  sent: number;
  acked: number;
  waiting: number[];
  pumping: boolean;
  resolve(): void;
  reject(error: Error): void;
}

interface Download<Receipt> extends State {
  role: 'receive';
  phase: 'authorize' | 'stream' | 'finish';
  sink?: CollabAssetSink<Receipt>;
  queued: number;
  written: number;
  chunks: { offset: number; bytes: Uint8Array<ArrayBuffer> }[];
  draining: boolean;
}

function validOffer(offer: CollabAssetOffer): boolean {
  return typeof offer.offerId === 'string' && ID.test(offer.offerId) &&
    typeof offer.sha256 === 'string' && HASH.test(offer.sha256) &&
    Number.isSafeInteger(offer.byteLength) && offer.byteLength > 44 && offer.byteLength <= MAX_COLLAB_ASSET_BYTES;
}

function parseControl(data: string): Control | null {
  if (data.length > MAX_CONTROL) return null;
  try {
    const value = JSON.parse(data);
    if (typeof value?.id !== 'string' || !ID.test(value.id)) return null;
    const id = value.id;
    switch (value.type) {
      case 'offer':
        return Object.keys(value).length === 5 && validOffer(value) && value.offerId !== id
          ? { type: 'offer', id, offerId: value.offerId, sha256: value.sha256, byteLength: value.byteLength } : null;
      case 'ack':
        return Number.isSafeInteger(value.offset) ? { type: 'ack', id, offset: value.offset } : null;
      case 'accept': case 'finish': case 'done': case 'abort':
        return { type: value.type, id };
      default: return null;
    }
  } catch {
    return null;
  }
}

function encodeId(id: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) bytes[i] = parseInt(id.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function action(run: () => void | Promise<void>): void {
  try { void Promise.resolve(run()).catch(() => {}); } catch { /* best-effort cleanup */ }
}

/** One bounded half-duplex transfer. Keep this reliable ordered channel separate from cursors. */
export class CollabAssetChannel<Receipt> {
  private state?: Upload | Download<Receipt>;
  private closed = false;
  private readonly channel: RTCDataChannel;
  private readonly options: Options<Receipt>;

  constructor(channel: RTCDataChannel, options: Options<Receipt>) {
    if (!channel.ordered || channel.maxRetransmits != null || channel.maxPacketLifeTime != null) {
      throw new Error('The audio channel must be reliable and ordered.');
    }
    this.channel = channel;
    this.options = options;
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = BUFFER_LOW;
    channel.addEventListener('message', this.onMessage);
    channel.addEventListener('bufferedamountlow', this.onBufferedLow);
    channel.addEventListener('close', this.onChannelUnavailable);
    channel.addEventListener('error', this.onChannelUnavailable);
  }

  /** Takes ownership of source, including if submission or the transfer fails. */
  send(offer: CollabAssetOffer, source: CollabAssetSource): Promise<void> {
    if (this.closed || this.channel.readyState !== 'open' || this.state || !validOffer(offer)) {
      action(() => source.close());
      return Promise.reject(new Error('Audio transfer is unavailable, busy, or has an invalid file size or digest.'));
    }
    return new Promise((resolve, reject) => {
      let id: string;
      try {
        id = hex(crypto.getRandomValues(new Uint8Array(16)));
        if (id === offer.offerId) throw new Error('Unexpected identifier collision.');
      } catch {
        action(() => source.close());
        reject(new Error('Cannot create an audio transfer identifier.'));
        return;
      }
      const safeOffer = { offerId: offer.offerId, sha256: offer.sha256, byteLength: offer.byteLength };
      const state: Upload = {
        id, offer: safeOffer, abort: new AbortController(), role: 'send', phase: 'offer', source,
        sent: 0, acked: 0, waiting: [], pumping: false, resolve, reject,
      };
      this.state = state;
      try {
        this.control({ type: 'offer', id, ...safeOffer });
        this.touch(state);
      } catch {
        this.fail(state, new Error('Could not offer audio to the other participant.'), false);
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.state) this.fail(this.state, new Error('Audio channel closed.'), false);
    this.channel.removeEventListener('message', this.onMessage);
    this.channel.removeEventListener('bufferedamountlow', this.onBufferedLow);
    this.channel.removeEventListener('close', this.onChannelUnavailable);
    this.channel.removeEventListener('error', this.onChannelUnavailable);
    this.channel.close();
  }

  private readonly onChannelUnavailable = (): void => { this.close(); };
  private readonly onBufferedLow = (): void => {
    if (this.state?.role === 'send') void this.pump(this.state);
  };

  private readonly onMessage = (event: MessageEvent<unknown>): void => {
    if (this.closed) return;
    if (event.data instanceof ArrayBuffer) {
      this.binary(event.data);
      return;
    }
    const control = typeof event.data === 'string' ? parseControl(event.data) : null;
    const state = this.state;
    if (!control) {
      if (state) this.fail(state, new Error('Invalid audio transfer message.'));
      return;
    }
    if (control.type === 'offer') {
      if (state) {
        action(() => this.control({ type: 'abort', id: control.id }));
        return;
      }
      this.receive(control);
      return;
    }
    if (!state || control.id !== state.id) return;
    if (control.type === 'abort') {
      this.fail(state, new Error('The other participant declined or ended the audio transfer.'), false);
      return;
    }
    if (state.role === 'send') {
      if (control.type === 'accept' && state.phase === 'offer') {
        state.phase = 'stream';
        this.touch(state);
        void this.pump(state);
      } else if (control.type === 'ack' && state.phase === 'stream' &&
          control.offset > state.acked && state.waiting[0] === control.offset) {
        state.waiting.shift();
        state.acked = control.offset;
        this.touch(state);
        void this.pump(state);
      } else if (control.type === 'done' && state.phase === 'finish') {
        this.settle(state);
        state.resolve();
      } else {
        this.fail(state, new Error('Unexpected audio receipt or chunk offset.'));
      }
    } else if (control.type === 'finish' && state.phase === 'stream' &&
        state.written === state.offer.byteLength && state.chunks.length === 0) {
      state.phase = 'finish';
      this.touch(state);
      void this.finish(state);
    } else {
      this.fail(state, new Error('Received an unexpected or incomplete audio transfer.'));
    }
  };

  private control(message: Control): void {
    this.channel.send(JSON.stringify(message));
  }

  private touch(state: State): void {
    clearTimeout(state.expiry);
    const ms = this.options.timeoutMs ?? 30_000;
    state.expiry = setTimeout(() => {
      if (this.state === state) this.fail(this.state, new Error('Audio transfer timed out.'));
    }, ms);
  }

  private settle(state: Upload | Download<Receipt>): void {
    clearTimeout(state.expiry);
    this.state = undefined;
    if (state.role === 'send') action(() => state.source.close());
  }

  private fail(state: Upload | Download<Receipt>, error: Error, notify = true): void {
    if (this.state !== state) return;
    state.abort.abort(error);
    this.settle(state);
    if (notify && this.channel.readyState === 'open') action(() => this.control({ type: 'abort', id: state.id }));
    if (state.role === 'send') {
      state.reject(error);
    } else {
      if (state.sink) action(() => state.sink!.abort());
      action(() => this.options.onReceiveError?.(error, state.offer));
    }
  }

  private receive(offer: Control & { type: 'offer' }): void {
    const safeOffer = { offerId: offer.offerId, sha256: offer.sha256, byteLength: offer.byteLength };
    const state: Download<Receipt> = {
      id: offer.id, offer: safeOffer, abort: new AbortController(), role: 'receive', phase: 'authorize',
      queued: 0, written: 0, chunks: [], draining: false,
    };
    this.state = state;
    this.touch(state);
    void (async () => {
      try {
        const sink = await this.options.beginReceive(safeOffer, state.abort.signal);
        if (this.state !== state) {
          action(() => sink.abort());
          return;
        }
        state.sink = sink;
        state.phase = 'stream';
        this.control({ type: 'accept', id: state.id });
        this.touch(state);
      } catch {
        this.fail(state, new Error('Audio was not authorized or local staging failed.'));
      }
    })();
  }

  private async pump(state: Upload): Promise<void> {
    if (this.state !== state || state.phase !== 'stream' || state.pumping) return;
    state.pumping = true;
    try {
      while (this.state === state && state.sent < state.offer.byteLength && state.waiting.length < WINDOW_FRAMES &&
          this.channel.bufferedAmount <= BUFFER_HIGH - ASSET_FRAME_BYTES) {
        const cap = this.options.maxMessageSize?.() ?? ASSET_FRAME_BYTES;
        const limit = Math.floor(Math.min(cap, ASSET_FRAME_BYTES));
        if (!(limit > HEADER_BYTES)) throw new Error('WebRTC message size is too small for audio chunks.');
        const offset = state.sent;
        const length = Math.min(limit - HEADER_BYTES, state.offer.byteLength - offset);
        const bytes = await state.source.read(offset, length, state.abort.signal);
        if (this.state !== state) return;
        if (bytes.byteLength !== length) throw new Error('Audio changed or ended while it was read.');
        const frame = new Uint8Array(length + HEADER_BYTES);
        frame.set(encodeId(state.id));
        new DataView(frame.buffer).setUint32(16, offset);
        frame.set(bytes, HEADER_BYTES);
        state.sent += length;
        state.waiting.push(state.sent);
        this.channel.send(frame.buffer);
      }
      if (this.state === state && state.acked === state.offer.byteLength) {
        state.phase = 'finish';
        this.control({ type: 'finish', id: state.id });
        this.touch(state);
      }
    } catch (error) {
      this.fail(state, error instanceof Error ? error : new Error('Could not send audio chunk.'));
    } finally {
      state.pumping = false;
    }
  }

  private binary(raw: ArrayBuffer): void {
    const state = this.state;
    if (!state) return;
    if (state.role !== 'receive' || state.phase !== 'stream' || !state.sink ||
        raw.byteLength <= HEADER_BYTES || raw.byteLength > ASSET_FRAME_BYTES ||
        hex(new Uint8Array(raw, 0, 16)) !== state.id || state.chunks.length >= WINDOW_FRAMES) {
      this.fail(state, new Error('Unexpected or oversized binary audio chunk.'));
      return;
    }
    const offset = new DataView(raw).getUint32(16);
    const bytes = new Uint8Array(raw, HEADER_BYTES);
    if (offset !== state.queued || bytes.length > state.offer.byteLength - offset) {
      this.fail(state, new Error('Audio chunk offset or length does not match the transfer.'));
      return;
    }
    state.queued += bytes.length;
    state.chunks.push({ offset, bytes });
    void this.drain(state);
  }

  private async drain(state: Download<Receipt>): Promise<void> {
    if (state.draining || this.state !== state || !state.sink) return;
    state.draining = true;
    const sink = state.sink;
    try {
      while (this.state === state && state.chunks.length) {
        const { offset, bytes } = state.chunks[0];
        await sink.write(offset, bytes, state.abort.signal);
        if (this.state !== state) return;
        state.chunks.shift();
        state.written = offset + bytes.length;
        this.control({ type: 'ack', id: state.id, offset: state.written });
        this.touch(state);
      }
    } catch {
      this.fail(state, new Error('Could not stage the received audio chunk.'));
    } finally {
      state.draining = false;
    }
  }

  private async finish(state: Download<Receipt>): Promise<void> {
    if (!state.sink) return;
    try {
      const receipt = await state.sink.finish(state.abort.signal);
      if (this.state !== state) return;
      this.settle(state);
      // The verified local asset is valid even if the sender disconnected
      // between verification and the final receipt; do not delete it here.
      action(() => this.control({ type: 'done', id: state.id }));
      action(() => this.options.onReceived(receipt, state.offer));
    } catch {
      this.fail(state, new Error('Received audio failed verification or publication.'));
    }
  }
}
