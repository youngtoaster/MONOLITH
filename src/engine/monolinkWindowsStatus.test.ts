import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readMonoLinkWindowsStatus } from './monolinkWindowsStatus';

test('MONOLINK Windows readiness uses only the read-only native entry point', async () => {
  const commands: string[] = [];
  const invoke = async <T>(command: string): Promise<T> => {
    commands.push(command);
    return { wifi: 'ready', discovery: 'on', pairing: true, address: '10.0.0.1' } as T;
  };
  assert.deepEqual(await readMonoLinkWindowsStatus(invoke), {
    wifi: 'ready', discovery: 'notAvailable', pairing: 'notAvailable',
  });
  assert.deepEqual(commands, ['get_monolink_windows_status']);
});

test('MONOLINK Windows readiness reports unambiguous safe states without leaking errors', async () => {
  for (const wifi of ['ambiguous', 'noEligibleLink', 'unavailable'] as const) {
    const invoke = async <T>(): Promise<T> => ({ wifi } as T);
    assert.equal((await readMonoLinkWindowsStatus(invoke)).wifi, wifi);
  }
  for (const invalid of [undefined, null, 'ready', { wifi: 'unexpected' }]) {
    const invoke = async <T>(): Promise<T> => invalid as T;
    assert.equal((await readMonoLinkWindowsStatus(invoke)).wifi, 'unavailable');
  }
  assert.deepEqual(await readMonoLinkWindowsStatus(async () => { throw Error('raw native failure'); }), {
    wifi: 'unavailable', discovery: 'notAvailable', pairing: 'notAvailable',
  });
});
