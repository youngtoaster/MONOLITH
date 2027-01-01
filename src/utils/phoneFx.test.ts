import test from 'node:test';
import assert from 'node:assert/strict';
import { PHONE_FX_PRESETS, phoneFxPreset } from './phoneFx';

test('phone FX presets keep the signature MONOLITH processors', () => {
  const kinds = new Set(PHONE_FX_PRESETS.flatMap(preset => preset.kinds));
  for (const kind of ['warmth', 'vocal-tune', 'horizon-reverb', 'echocraft-delay'] as const) {
    assert.equal(kinds.has(kind), true, kind);
  }
});

test('each phone FX preset has a plain-language name and at least one insert', () => {
  assert.ok(PHONE_FX_PRESETS.length >= 4);
  for (const preset of PHONE_FX_PRESETS) {
    assert.ok(preset.name.length > 2);
    assert.ok(preset.summary.length > 12);
    assert.ok(preset.accent.startsWith('#'));
    assert.ok(preset.kinds.length >= 1);
    assert.equal(phoneFxPreset(preset.id)?.id, preset.id);
  }
});
