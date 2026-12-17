import assert from 'node:assert/strict';
import test from 'node:test';
import type { ExportProgress, ExportResult } from '../types/daw';
import { engineBridge } from './tauriBridge';

const request = {
  scope: 'master', format: 'wav-24', dither: 'none', sampleRate: 48000,
  normalizeLoudness: false, targetLufs: -14, ceilingDbtp: -1, outputDir: 'Out', baseName: 'Song',
} as const;

function fixture(t: test.TestContext) {
  const events: ExportProgress[] = [];
  const cancels: string[] = [];
  const pending: {
    emit: (p: ExportProgress) => void;
    resolve: (r: ExportResult | null) => void;
    reject: (err: Error) => void;
  }[] = [];
  let counter = 0;
  const api = {
    transformCallback() { return ++counter; },
    async invoke(cmd: string, args: { jobId: string; onProgress: { onmessage: (p: ExportProgress) => void } }) {
      if (cmd === 'cancel_export_bounce') {
        cancels.push(args.jobId);
        return 'requested';
      }
      assert.equal(cmd, 'export_bounce');
      return new Promise<ExportResult | null>((resolve, reject) =>
        pending.push({ emit: args.onProgress.onmessage, resolve, reject }));
    },
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: api } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); });
  const start = () => engineBridge.bounceOffline(request, event => events.push(event));
  return { start, events, cancels, pending };
}

test('an export keeps the Close gate until cleanup, and stale progress cannot target its retry', async t => {
  const { start, events, cancels, pending } = fixture(t);
  const first = start();
  assert.equal(engineBridge.bounceBusy, true);
  await assert.rejects(start(), /already running/);
  assert.equal(pending.length, 1);
  const initial = { jobId: 'old', stage: 'preparing' } as const;
  pending[0].emit(initial);
  pending[0].emit({ jobId: 'wrong', stage: 'publishing' });
  assert.deepEqual(events, [initial]);
  assert.equal(await engineBridge.cancelBounce('other'), 'inactive');
  assert.equal(await engineBridge.cancelBounce('old'), 'requested');
  assert.deepEqual(cancels, ['old']);
  assert.equal(engineBridge.bounceBusy, true);
  pending[0].resolve(null);
  assert.equal(await first, null);
  assert.equal(engineBridge.bounceBusy, false);
  const retry = start();
  pending[0].emit({ jobId: 'old', stage: 'publishing' });
  pending[1].emit({ jobId: 'fresh', stage: 'rendering', percent: 60 });
  assert.equal(await engineBridge.cancelBounce('old'), 'inactive');
  assert.deepEqual(cancels, ['old']);
  assert.equal(events.length, 2);
  const result = { files: ['Song.wav'], integrated_lufs: -12, true_peak_dbtp: -1, dither_applied: 'None' };
  pending[1].resolve(result);
  assert.equal(await retry, result);
  assert.equal(engineBridge.bounceBusy, false);
});

test('publication errors release the Close gate without posing as cancellation', async t => {
  const { start, pending } = fixture(t);
  const result = start();
  pending[0].emit({ jobId: '1', stage: 'publishing' });
  pending[0].reject(new Error('No space left'));
  await assert.rejects(result, /No space left/);
  assert.equal(engineBridge.bounceBusy, false);
});
