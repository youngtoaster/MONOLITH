import test from 'node:test';
import assert from 'node:assert/strict';
import { createDiscordDawPresence, DAW_PRESENCE_PREF } from './discordDawPresence';

function fixture(saved: string | null = null, supported: unknown = true) {
  const values = new Map(saved === null ? [] : [[DAW_PRESENCE_PREF, saved]]);
  const requests: boolean[] = [];
  let discovery = 0;
  let fail = false;
  let unavailable = false;
  const driver = {
    supported: async () => { ++discovery; return supported; },
    setActive: async (active: boolean) => {
      requests.push(active);
      if (fail) throw new Error('unavailable');
    },
  };
  const storage = () => {
    if (unavailable) throw new Error('storage denied');
    return {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    };
  };
  const manager = createDiscordDawPresence(driver, storage);
  return { manager, driver, storage, requests, values, discovery: () => discovery,
    setFail: (state: boolean) => { fail = state; },
    denyStorage: () => { unavailable = true; },
  };
}

test('solo Discord is off on first run and on unsupported renderers even with a saved opt-in', async () => {
  const first = fixture();
  await Promise.all([first.manager.start(), first.manager.start()]);
  assert.equal(first.discovery(), 1);
  assert.equal(first.manager.store.getState().supported, true);
  assert.equal(first.manager.store.getState().enabled, false);
  assert.deepEqual(first.requests, []);
  assert.equal(first.values.size, 0);
  for (const unavailable of [false, 'true', null]) {
    const f = fixture('true', unavailable);
    await f.manager.start();
    await f.manager.setEnabled(true);
    assert.equal(f.manager.store.getState().supported, false);
    assert.deepEqual(f.requests, []);
  }
});

test('opt-in restores activity on a fresh launch and disabling clears without sending metadata', async () => {
  const f = fixture();
  await f.manager.start();
  await f.manager.setEnabled(true);
  assert.equal(f.values.get(DAW_PRESENCE_PREF), 'true');
  assert.deepEqual(f.requests, [true]);
  const afterRestart = createDiscordDawPresence(f.driver, f.storage);
  await afterRestart.start();
  assert.deepEqual(f.requests, [true, true]);
  await afterRestart.setEnabled(false);
  assert.equal(f.values.get(DAW_PRESENCE_PREF), 'false');
  assert.deepEqual(f.requests, [true, true, false]);
  await createDiscordDawPresence(f.driver, f.storage).start();
  assert.deepEqual(f.requests, [true, true, false]);
});

test('disable wins when enable is already running and errors remain retryable', async () => {
  const f = fixture();
  let finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  const original = f.driver.setActive;
  f.driver.setActive = async active => {
    await original(active);
    if (active) await wait;
  };
  await f.manager.start();
  const first = f.manager.setEnabled(true);
  await Promise.resolve();
  assert.deepEqual(f.requests, [true]);
  const disable = f.manager.setEnabled(false);
  finish();
  await Promise.all([first, disable]);
  assert.deepEqual(f.requests, [true, false]);

  f.setFail(true);
  await f.manager.setEnabled(true);
  assert.equal(f.manager.store.getState().error, true);
  f.setFail(false);
  await f.manager.setEnabled(true);
  assert.equal(f.manager.store.getState().error, false);
  f.denyStorage();
  await f.manager.setEnabled(false);
  assert.equal(f.manager.store.getState().enabled, false);
  assert.equal(f.manager.store.getState().storageAvailable, false);
  assert.equal(f.requests.at(-1), false);
});
