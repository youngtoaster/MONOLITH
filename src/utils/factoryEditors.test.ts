import assert from 'node:assert/strict';
import test from 'node:test';
import { FACTORY_PANELS, factoryValue, signed } from '../components/FactoryPanel';
import { STOCK_PLUGIN_CATALOG, createStockPlugin } from '../data/defaultSession';

test('every shipped stock insert has a distinct factory faceplate, no vendor editor can bypass this inventory', () => {
  const keys = STOCK_PLUGIN_CATALOG.map(entry => entry.kind);
  assert.equal(new Set(keys).size, keys.length);
  assert.deepEqual(Object.keys(FACTORY_PANELS).sort(), [...keys].sort());
  assert.equal(new Set(Object.values(FACTORY_PANELS).map(panel => panel[0])).size, keys.length);
  for (const kind of keys) {
    const insert = createStockPlugin(kind, 'editor-test-' + kind);
    assert.equal(insert.id, 'editor-test-' + kind);
    assert.equal(insert.kind, kind);
    assert.equal(insert.vendor, 'Monolith DSP');
    assert.equal(insert.bypass, false);
  }
});

test('factory labels preserve numeric units, signs and fractional values', () => {
  assert.equal(factoryValue(0.1, 'ms'), '0.1 ms');
  assert.equal(factoryValue(6.85, 'kHz'), '6.85 kHz');
  assert.equal(factoryValue(3, ':1'), '3:1');
  assert.equal(factoryValue(30, '°'), '30°');
  assert.equal(signed(4, 'smp'), '+4 smp');
  assert.equal(signed(-0.25, 'dB'), '-0.25 dB');
});
