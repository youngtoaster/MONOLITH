import test from 'node:test';
import assert from 'node:assert/strict';
import { probeNearbyListing } from '../monolink/nearbyListing';

const scanId = '12345678-1234-4abc-8123-1234567890ab';
const candidateId = '22345678-1234-4abc-8123-1234567890ab';
const command = (name: string) => 'plugin:studio-nearby|' + name;
const row = { candidateId, label: 'MONOLITH Studio AB12CD', ttlMs: 5000 };
const frame = { scanId, phase: 'scanning', rows: [row] };

test('nearby requires exact native true; false probes never list or dial', async () => {
  for (const ready of [false, undefined, { available: true }]) {
    const calls: string[] = [];
    const adapter = await probeNearbyListing(async name => { calls.push(name); return ready; });
    assert.equal(adapter, undefined);
    assert.deepEqual(calls, [command('nearby_capability')]);
  }
});

test('nearby displays exact safe rows and subtracts IPC elapsed time from native TTL', async () => {
  const events: string[] = [];
  let mono = 100;
  const adapter = await probeNearbyListing(async (name, args) => {
    events.push(name);
    if (name.endsWith('capability')) return true;
    assert.deepEqual(args, { scanId });
    mono = 350;
    return frame;
  }, { id: () => scanId, wall: () => 1_000_000, mono: () => mono, schedule: () => () => {} });
  assert.ok(adapter?.listingOnly);
  assert.deepEqual(adapter.getState(), { trusted: [], autoReconnect: false, phase: 'idle' });
  await adapter.search();
  assert.deepEqual(adapter.getState(), { trusted: [], autoReconnect: false, phase: 'results',
    candidates: [{ candidateId, label: row.label, expiresAt: 1_004_750 }] });
  await assert.rejects(adapter.select(candidateId));
  await assert.rejects(adapter.approve('anything'));
  await assert.rejects(adapter.setAutoReconnect(true));
  await adapter.stop();
  assert.deepEqual(adapter.getState(), { trusted: [], autoReconnect: false, phase: 'idle' });
  assert.deepEqual(events, ['nearby_capability', 'nearby_start', 'nearby_stop'].map(command));
});

test('nearby rejects stale, malformed, endpoint-carrying and excessive frames', async () => {
  for (const bad of [
    { ...frame, scanId: candidateId },
    { ...frame, rows: [{ ...row, address: '192.168.1.9' }] },
    { ...frame, rows: [{ ...row, label: 'Untrusted host as a project title' }] },
    { ...frame, rows: [{ ...row, ttlMs: 12001 }] },
    { ...frame, rows: [{ ...row, ttlMs: 0.5 }] },
    { ...frame, rows: Array.from({ length: 9 }, () => row) },
    { ...frame, rows: [row, row] },
    { ...frame, phase: 'stopped' },
    { ...frame, phase: 'trusted' },
  ]) {
    const calls: string[] = [];
    const d = await probeNearbyListing(async name => {
      calls.push(name);
      return name.endsWith('capability') ? true : bad;
    }, { id: () => scanId });
    assert.ok(d);
    await d.search();
    assert.equal(d.getState().phase, 'error');
    assert.equal(calls.at(-1), command('nearby_stop'));
  }
});

test('nearby stop invalidates a still-pending native start, no follow-up poll or accidental enrollment', async () => {
  const calls: string[] = [];
  let finish: ((value: unknown) => void) | undefined;
  const d = await probeNearbyListing(async name => {
    calls.push(name);
    if (name.endsWith('capability')) return true;
    if (name.endsWith('nearby_start')) return new Promise(resolve => { finish = resolve; });
    return null;
  }, { id: () => scanId });
  assert.ok(d);
  const starting = d.search();
  await Promise.resolve();
  await d.stop();
  finish?.(frame);
  await starting;
  assert.equal(d.getState().phase, 'idle');
  assert.deepEqual(calls, ['nearby_capability', 'nearby_start', 'nearby_stop'].map(command));
});

test('nearby stops on OS permission and foreground/network-loss terminal notifications', async () => {
  for (const [native, expected] of [['permission', 'permission'], ['unavailable', 'error'], ['stopped', 'none']]) {
    let tick: () => void = () => {};
    const stopped: string[] = [];
    const d = await probeNearbyListing(async name => {
      if (name.endsWith('capability')) return true;
      if (name.endsWith('nearby_start')) return frame;
      if (name.endsWith('nearby_poll')) return { scanId, phase: native, rows: [] };
      stopped.push(name); return null;
    }, { id: () => scanId, schedule: cb => { tick = cb; return () => {}; } });
    assert.ok(d);
    await d.search();
    tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(d.getState().phase, expected);
    assert.deepEqual(stopped, [command('nearby_stop')]);
  }
});
