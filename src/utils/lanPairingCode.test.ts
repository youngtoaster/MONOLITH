import assert from 'node:assert/strict';
import test from 'node:test';
import { looksLikeLanPairingCode } from './lanPairingCode';

const payload = `${'A'.repeat(43)}|${'B'.repeat(42)}A`;
const code = `ML1|192.168.101.234:65535|${payload}`;

test('Studio Link invitation shape accepts native ML1 framing', () => {
  assert.equal(looksLikeLanPairingCode(code), true);
});

test('Studio Link invitation shape rejects URL, non-IPv4 framing, padding and unbounded or injected text', () => {
  for (const malformed of [
    `https://somewhere.invalid/?invite=${code}`, code.replace('ML1', 'ML2'),
    `ML1|::1:123|${payload}`, code + '=', code + '|extra', code + '\nextra',
    code.slice(0, -1), code.replace('192.168', '192.１６８'), 'A'.repeat(10_000),
  ]) assert.equal(looksLikeLanPairingCode(malformed), false);
});
