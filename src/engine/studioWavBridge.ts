import { invoke, isTauri } from '@tauri-apps/api/core';
import { ASSET_FRAME_BYTES, type CollabAssetSink, type CollabAssetSource } from '../utils/collabAssetChannel';
import { expectedSharedWavRelativePath, inspectSharedWavDescriptor,
  type NativeSharedWavReceipt, type SharedWavDescriptor } from '../utils/studioSharedWav';

// Closures are created only from the current document, after the local user
// has explicitly selected Share or accepted the exact remote offer.
export interface LocalStudioWavDraft {
  dir: string;
  receipt: string;
  stillCurrent(): boolean;
}

export type StudioWavFormat = Pick<SharedWavDescriptor,
  'sha256' | 'byteLength' | 'frameCount' | 'sampleRate' | 'channels' | 'bitsPerSample'>;

const nonce = /^[a-f0-9]{32}$/;
function formatOnly(proof: StudioWavFormat): StudioWavFormat {
  const { sha256, byteLength, frameCount, sampleRate, channels, bitsPerSample } = proof;
  return { sha256, byteLength, frameCount, sampleRate, channels, bitsPerSample };
}
function validate(draft: LocalStudioWavDraft, signal: AbortSignal): void {
  signal.throwIfAborted();
  if (!draft.dir || !draft.receipt || !draft.stillCurrent()) throw new Error('The shared draft is no longer current.');
}
function assertFormat(proof: StudioWavFormat): void {
  if (!inspectSharedWavDescriptor({ ...formatOnly(proof), assetId: `sha256:${proof.sha256}`,
    regionId: 'local', trackId: 'local' })) throw new Error('Invalid Studio Session audio descriptor.');
}
function assertLease(value: string): string {
  if (typeof value !== 'string' || !nonce.test(value)) throw new Error('Native audio staging did not issue a valid lease.');
  return value;
}

/** Adapter can be unit tested without exposing any native file capability in a browser. */
export function createStudioWavBridge(call: typeof invoke = invoke, native = isTauri) {
  const makeRetire = (key: string) => {
    let request: Promise<void> | null = null;
    return () => request ??= call<void>('studio_wav_retire', { token: key }).catch(() => { /* native expiry reaps */ });
  };
  function localOnly() {
    if (!native()) throw new Error('Shared audio staging requires the installed MONOLITH app.');
  }
  return {
    async prepareSource(draft: LocalStudioWavDraft, localAudio: string, signal: AbortSignal):
      Promise<{ proof: StudioWavFormat; source: CollabAssetSource }> {
      localOnly();
      validate(draft, signal);
      const lease = await call<{ token: string; proof: StudioWavFormat }>('studio_wav_prepare',
        { draftDir: draft.dir, draftReceipt: draft.receipt, localAudio });
      const token = assertLease(lease.token);
      const close = makeRetire(token);
      try {
        validate(draft, signal);
        assertFormat(lease.proof);
        const proof = formatOnly(lease.proof);
        return { proof, source: {
          async read(offset, length, readSignal) {
            validate(draft, signal); validate(draft, readSignal);
            if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length <= 0 ||
              length > ASSET_FRAME_BYTES || offset + length > proof.byteLength) throw new Error('Invalid Studio Session WAV read.');
            const raw = await call<ArrayBuffer>('studio_wav_read', { token, offset, length });
            validate(draft, signal); validate(draft, readSignal);
            if (!(raw instanceof ArrayBuffer) || raw.byteLength !== length) throw new Error('Native Studio Session WAV read was incomplete.');
            return new Uint8Array(raw);
          },
          close,
        } };
      } catch (error) { await close(); throw error; }
    },
    async reserveSink(draft: LocalStudioWavDraft, descriptor: SharedWavDescriptor, signal: AbortSignal):
      Promise<CollabAssetSink<NativeSharedWavReceipt>> {
      localOnly();
      validate(draft, signal);
      const shared = inspectSharedWavDescriptor(descriptor);
      if (!shared) throw new Error('Invalid Studio Session audio offer.');
      // The native worker receives only the numeric format and digest, never
      // even the room's region/track ID or any peer-supplied filename.
      const proof = formatOnly(shared);
      const token = assertLease(await call<string>('studio_wav_reserve', {
        draftDir: draft.dir, draftReceipt: draft.receipt, proof,
      }));
      const close = makeRetire(token);
      try { validate(draft, signal); }
      catch (error) { await close(); throw error; }
      let offset = 0;
      return {
        async write(requested, bytes, writeSignal) {
          validate(draft, signal); validate(draft, writeSignal);
          if (requested !== offset || !bytes.byteLength || bytes.byteLength > ASSET_FRAME_BYTES ||
              requested + bytes.byteLength > proof.byteLength) throw new Error('Invalid Studio Session WAV write.');
          const end = await call<number>('studio_wav_write', bytes, {
            headers: { 'x-monolith-studio-lease': token, 'x-monolith-studio-offset': String(requested) },
          });
          validate(draft, signal); validate(draft, writeSignal);
          if (end !== requested + bytes.byteLength) throw new Error('Native Studio Session WAV write was incomplete.');
          offset = end; // the asset channel only ACKs after this resolves
        },
        async finish(finishSignal) {
          validate(draft, signal); validate(draft, finishSignal);
          if (offset !== proof.byteLength) throw new Error('Studio Session WAV is incomplete.');
          const receipt = await call<NativeSharedWavReceipt>('studio_wav_finish', { token });
          validate(draft, signal); validate(draft, finishSignal);
          if (receipt.wavRelativePath !== expectedSharedWavRelativePath(proof.sha256) ||
              Object.entries(proof).some(([key, value]) => receipt[key as keyof StudioWavFormat] !== value)) {
            throw new Error('Native Studio Session audio receipt did not match the accepted offer.');
          }
          return receipt;
        },
        abort: close,
      };
    },
  };
}
