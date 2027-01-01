import test from 'node:test';
import assert from 'node:assert/strict';
import { detectPhoneLayout, isPhoneStudio, readPhoneLayoutPreview } from './phoneLayout';

test('Windows desktop stays on the desktop studio layout', () => {
  assert.equal(detectPhoneLayout({
    android: false, coarsePointer: false, width: 1440, height: 900,
  }), 'desktop');
  assert.equal(isPhoneStudio({
    android: false, coarsePointer: false, width: 390, height: 844,
  }), false);
});

test('Android phones use the compact phone studio', () => {
  assert.equal(detectPhoneLayout({
    android: true, coarsePointer: true, width: 412, height: 915,
  }), 'phone');
  assert.equal(detectPhoneLayout({
    android: true, coarsePointer: true, width: 360, height: 780,
  }), 'phone');
});

test('fold cover stays compact and the inner display opens a split studio', () => {
  assert.equal(detectPhoneLayout({
    android: true, coarsePointer: true, width: 412, height: 915,
  }), 'phone');
  assert.equal(detectPhoneLayout({
    android: true, coarsePointer: true, width: 344, height: 882,
  }), 'phone');
  assert.equal(detectPhoneLayout({
    android: true, coarsePointer: true, width: 673, height: 841,
  }), 'inner');
  assert.equal(detectPhoneLayout({
    android: true, coarsePointer: true, width: 884, height: 1104,
  }), 'inner');
});

test('phone landscape stays compact instead of opening the fold split', () => {
  assert.equal(detectPhoneLayout({
    android: true, coarsePointer: true, width: 844, height: 390,
  }), 'phone');
  assert.equal(detectPhoneLayout({
    android: true, coarsePointer: true, width: 915, height: 412,
  }), 'phone');
});

test('folding changes layout from window size without requiring a device name', () => {
  const cover = detectPhoneLayout({ android: true, coarsePointer: true, width: 400, height: 880 });
  const inner = detectPhoneLayout({ android: true, coarsePointer: true, width: 840, height: 900 });
  assert.equal(cover, 'phone');
  assert.equal(inner, 'inner');
});

test('phone preview query enables the mobile studio in a desktop browser', () => {
  assert.equal(readPhoneLayoutPreview('?phone=1'), true);
  assert.equal(readPhoneLayoutPreview('phone=1'), true);
  assert.equal(readPhoneLayoutPreview(''), false);
  assert.equal(detectPhoneLayout({
    android: false, coarsePointer: false, width: 390, height: 844, previewPhone: true,
  }), 'phone');
});
