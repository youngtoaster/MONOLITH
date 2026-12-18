import test from 'node:test';
import assert from 'node:assert/strict';
import { createStudioWavBridge, type LocalStudioWavDraft } from './studioWavBridge';
import type { SharedWavDescriptor } from '../utils/studioSharedWav';
import type { invoke } from '@tauri-apps/api/core';

const sha256 = 'a'.repeat(64);
const proof = { sha256, byteLength: 50, frameCount: 1, sampleRate: 48000, channels: 2, bitsPerSample: 24 } as const;
const descriptor: SharedWavDescriptor = { ...proof, assetId: `sha256:${sha256}`, regionId: 'region', trackId: 'track' };
const token = '2'.repeat(32);

function fixture() {
  let current = true;
  const draft: LocalStudioWavDraft = { dir: 'only-local-draft', receipt: 'draft-receipt', stillCurrent: () => current };
  const history: { cmd: string; args: unknown; opt: unknown }[] = [];
  let writeEnd = 50;
  const nativeResponse = { ...proof, wavRelativePath: `audio/studio-${sha256}.wav` };
  const mock = (async (cmd: string, args: unknown, opt: unknown) => {
    history.push({ cmd, args, opt });
    switch (cmd) {
      case 'studio_wav_prepare': return { token, proof };
      case 'studio_wav_read': return new ArrayBuffer((args as {length: number}).length);
      case 'studio_wav_reserve': return token;
      case 'studio_wav_write': return writeEnd;
      case 'studio_wav_finish': return nativeResponse;
      case 'studio_wav_retire': return undefined;
      default: throw new Error('Unexpected native command');
    }
  }) as typeof invoke;
  return { draft, history, mock, stale: () => { current = false; }, badWrite: () => { writeEnd = 49; }, nativeResponse };
}

test('native source sends fixed chunks from a locally selected WAV, never reads after draft changes', async () => {
  const f = fixture();
  const signal = new AbortController().signal;
  const bridge = createStudioWavBridge(f.mock, () => true);
  const { source } = await bridge.prepareSource(f.draft, 'audio/local.wav', signal);
  assert.equal((await source.read(2, 5, signal)).length, 5);
  f.stale();
  await assert.rejects(source.read(2, 5, signal), /no longer current/);
  await source.close();
  await source.close();
  assert.deepEqual(f.history.map(x=>x.cmd), ['studio_wav_prepare','studio_wav_read','studio_wav_retire']);
});

test('receiver invokes only exact format, binary offsets, and matching native receipt', async () => {
  const f = fixture();
  const signal = new AbortController().signal;
  const bridge = createStudioWavBridge(f.mock, () => true);
  const sink = await bridge.reserveSink(f.draft, descriptor, signal);
  assert.deepEqual(f.history[0].args, { draftDir: f.draft.dir, draftReceipt: f.draft.receipt, proof });
  await assert.rejects(sink.write(1, new Uint8Array(49), signal), /Invalid/);
  await sink.write(0, new Uint8Array(50), signal);
  assert.ok(f.history[1].args instanceof Uint8Array);
  assert.deepEqual(f.history[1].opt, { headers: { 'x-monolith-studio-lease': token, 'x-monolith-studio-offset': '0' } });
  assert.deepEqual(await sink.finish(signal), f.nativeResponse);
  f.nativeResponse.wavRelativePath = 'C:/unapproved.wav';
  await assert.rejects(sink.finish(signal), /receipt did not match/);
});

test('cancelled, incorrect progress, web and stale scopes do not publish or borrow a native capability', async () => {
  const f = fixture();
  const during = new AbortController();
  const bridge = createStudioWavBridge(f.mock, () => true);
  const sink = await bridge.reserveSink(f.draft, descriptor, during.signal);
  f.badWrite();
  await assert.rejects(sink.write(0, new Uint8Array(50), during.signal), /incomplete/);
  during.abort();
  await assert.rejects(sink.finish(during.signal), { name: 'AbortError' });
  await sink.abort();
  assert.deepEqual(f.history.map(x=>x.cmd), ['studio_wav_reserve','studio_wav_write','studio_wav_retire']);
  await assert.rejects(createStudioWavBridge(f.mock, () => false).reserveSink(f.draft, descriptor,
    new AbortController().signal), /installed MONOLITH/);
  f.stale();
  await assert.rejects(bridge.prepareSource(f.draft, 'audio/local.wav', new AbortController().signal), /no longer current/);
  assert.equal(f.history.length, 3);
});
