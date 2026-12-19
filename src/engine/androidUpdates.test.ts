import test from 'node:test';
import assert from 'node:assert/strict';
import { androidApkDownload, androidApkName, readAndroidRelease } from './androidUpdates';

const version = '3.3.60';
const base = 'https://github.com/youngtoaster/MONOLITH/releases';
const apk = androidApkName(version);
const download = base + '/download/v' + version + '/' + apk;
const asset = { name: apk, browser_download_url: download, state: 'uploaded', digest: 'sha256:' + 'a'.repeat(64), size: 20_000_000 };
const exe = { ...asset, name: 'Monolith-Setup-3.3.60.exe' };
const payload = { tag_name: 'v' + version, html_url: base + '/tag/v' + version, draft: false, prerelease: false, published_at: '2026-12-19T15:01:20Z', name: 'MONOLITH 3.3.60', body: '- A change', assets: [exe, asset] };

test('Android picks only the exact signed-release APK URL while preserving changelog metadata', () => {
  const info = readAndroidRelease('3.3.9', payload);
  assert.equal(info.update_available, true);
  assert.equal(info.release_notes, '- A change');
  assert.equal(info.installer_size_bytes, 20_000_000);
  assert.equal(androidApkDownload(info), download);
  assert.equal(androidApkDownload({ ...info, installer_url: download + '?anything' }), null);
  assert.equal(androidApkDownload({ ...info, installer_name: exe.name }), null);
});

test('Windows-only, duplicate, incomplete and off-repository APK candidates fail closed', () => {
  for (const assets of [[exe], [asset, asset], [{ ...asset, size: 0 }], [{ ...asset, digest: null }], [
    { ...asset, browser_download_url: 'https://example.invalid/' + apk },
  ]]) assert.throws(() => readAndroidRelease('3.3.59', { ...payload, assets }), /verified Android APK/);
});

test('drafts, prereleases, forged release pages and noncanonical versions fail closed', () => {
  for (const patched of [{ prerelease: true }, { draft: true }, { html_url: 'https://example.invalid/' }, {
    tag_name: 'v3.03.60',
  }, { tag_name: 'v3.3.60-preview.1' }]) {
    assert.throws(() => readAndroidRelease('3.3.59', { ...payload, ...patched }), /stable MONOLITH release/);
  }
});

test('historical Windows-only asset does not announce an Android downgrade', () => {
  assert.equal(readAndroidRelease('3.3.60', { ...payload, assets: [exe] }).update_available, false);
  assert.equal(readAndroidRelease('3.3.61', { ...payload, assets: [exe] }).installer_url, null);
});
