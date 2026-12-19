import assert from 'node:assert/strict';
import test from 'node:test';
import { canSendHostDiscoveryAction as canSend, isSafeComparisonDisplay, liveDiscoveryRequest, type LanHostDiscoveryState } from './lanHostDiscovery';
import { publicStudioHint } from '../utils/lanDiscoveryHint';

const pending = { id: 'pending-1', displayName: 'Fold phone', comparisonCode: '080125', expiresAt: 4_000 };
const on: LanHostDiscoveryState = {
  supported: true, enabled: true, status: 'advertising', interfaceId: 'wifi-1',
  interfaces: [{ id: 'wifi-1', label: 'Wi-Fi', address: '192.168.1.8' }],
  pending, trustedDevices: [{ id: 'phone-1', displayName: 'Galaxy' }],
};

test('discovery hint has only service type, random suffix and version', () => {
  assert.deepEqual(publicStudioHint('ab1cd23'), {
    serviceType: '_monolink._tcp', instance: 'MONOLITH Studio AB1CD23', txt: { v: '1' },
  });
  for (const value of ['', 'secret-work', 'WIN-PC', 'abcdefghi', 'ＡBC123', 'name/12']) {
    assert.equal(publicStudioHint(value), null);
  }
});

test('host enable, first approval, opt out and trust removal require current native state', () => {
  assert.equal(canSend({ ...on, enabled: false }, { kind:'enable', interfaceId:'wifi-1' }, 1_000), true);
  assert.equal(canSend({ ...on, enabled: false }, { kind:'enable', interfaceId:'stale-if' }, 1_000), false);
  assert.equal(canSend(on, { kind:'enable', interfaceId:'wifi-1' }, 1_000), false);
  assert.equal(canSend(on, { kind:'disable' }, 1_000), true);
  assert.equal(canSend(on, { kind:'forget', deviceId:'phone-1' }, 1_000), true);
  assert.equal(canSend(on, { kind:'forget', deviceId:'other-phone' }, 1_000), false);
  assert.equal(canSend({ ...on, supported: false }, { kind:'disable' }, 1_000), false);
  assert.equal(canSend(on, { kind:'decide', requestId:'pending-1', approved:true, matchConfirmed:true }, 1_000), true);
  assert.equal(canSend(on, { kind:'decide', requestId:'old', approved:false }, 1_000), false);
  for (const state of [
    {...on, enabled: false}, {...on, status: 'waiting-project' as const}, {...on, status: 'network-loss' as const},
    {...on, interfaces: []}, {...on, pending:{...pending,comparisonCode:'hidden\u202Edisplay'}},
    {...on, pending:{...pending,expiresAt:Number.NaN}},
  ]) assert.equal(liveDiscoveryRequest(state, 1_000), undefined);
  assert.equal(liveDiscoveryRequest(on, 4_000), undefined);
});

test('comparison rendering accepts bounded native display formats, never derives or auto-approves a value', () => {
  for (const value of ['080125', '934 052', 'BLUE • RAIN • HILL', '信号 六']) {
    assert.equal(isSafeComparisonDisplay(value), true);
  }
  for (const value of [null, '', '  ', ' 4500 ', 'a'.repeat(97), 'abc\n', 'ab\u200bcd', 'abc\u202Edef']) {
    assert.equal(isSafeComparisonDisplay(value), false);
  }
  const unconfirmed = { kind:'decide', requestId:'pending-1', approved:true } as Parameters<typeof canSend>[1];
  assert.equal(canSend(on, unconfirmed, 1_000), false);
});
