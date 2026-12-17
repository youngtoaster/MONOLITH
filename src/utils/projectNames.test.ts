import test from 'node:test';
import assert from 'node:assert/strict';
import { projectFolderSlug, suggestProjectName } from './projectNames';

test('project folder preview follows native punctuation, whitespace, Unicode and truncation rules', () => {
  assert.equal(projectFolderSlug('  Café.2026 / Alt #1  '), 'Caf__2026 _ Alt _1');
  assert.equal(projectFolderSlug('🎙 - 合唱'), '_ - __');
  assert.equal(projectFolderSlug(' A  B-C_3 '), 'A  B-C_3');
  assert.equal(projectFolderSlug(' '), 'Untitled Session');
  assert.equal(projectFolderSlug('🎙'.repeat(62) + '-AB'), '_'.repeat(62) + '-A');
});

test('suggested version and copy suffixes survive the native folder limit', () => {
  const base = 'A'.repeat(64);
  const source = 'C:\\Studio\\Projects\\' + base + '.mono';
  assert.equal(suggestProjectName(base, 'save-as', source), 'A'.repeat(61) + ' v2');
  assert.equal(suggestProjectName(base, 'save-copy', source), 'A'.repeat(59) + ' Copy');
  assert.equal(suggestProjectName(base + ' encore', 'first-save', null), base + ' encore');
  assert.equal(suggestProjectName('Empty Studio Session', 'first-save', null), 'Untitled Session');
  assert.equal(suggestProjectName('🎙'.repeat(63), 'save-as', null), '🎙'.repeat(61) + ' v2');
});

test('a long title that already ends with its default suffix suggests a different destination', () => {
  const first = 'V'.repeat(61) + ' v2';
  const next = suggestProjectName(first, 'save-as', 'Projects/' + first + '.mono');
  assert.equal(next, 'V'.repeat(61) + ' v3');
  const copy = 'A'.repeat(59) + ' Copy';
  assert.equal(suggestProjectName(copy, 'save-copy', 'Projects/' + copy + '.mono'), 'A'.repeat(57) + ' Copy 2');
});
