import assert from 'node:assert/strict';
import test from 'node:test';
import { resolvePublicAndroidDownloads } from './publicAndroidDownloads';

const API = 'https://api.github.com/repos/youngtoaster/MONOLITH/releases';
const DOWNLOAD = 'https://github.com/youngtoaster/MONOLITH/releases/download';
const PREVIEW = 'v3.3.59-android-preview.1';
const HASH = '2f9cfc1d6461b1699d34ebc448bac53a7a56f6c783c9f521a624b4bc24e94ad0';
const stableTag = 'v3.4.0';
const apk = (tag: string) => {
  const name = `Monolith-Setup-${tag.slice(1)}-android.apk`;
  return {
    name, state: 'uploaded', content_type: 'application/vnd.android.package-archive',
    size: 31656054, digest: `sha256:${HASH}`, browser_download_url: `${DOWNLOAD}/${tag}/${name}`,
  };
};
const release = (tag: string, assets: unknown[], prerelease = false) =>
  ({ tag_name: tag, draft: false, prerelease, assets, published_at: '2026-12-19T18:00:00Z' });
const fallback = release(PREVIEW, [apk(PREVIEW)], true);
const noApk = release('v3.3.58', []);
const fetcher = (releases: unknown[], urls: string[] = [], responseURL?: string) =>
  (async (input: RequestInfo | URL, options?: RequestInit) => {
    urls.push(String(input));
    assert.equal(options?.credentials, 'omit');
    assert.equal(options?.redirect, 'error');
    assert.equal(options?.cache, 'no-store');
    return {
      ok: true, redirected: false, url: responseURL ?? String(input),
      text: async () => JSON.stringify(releases.shift()),
    } as Response;
  }) as typeof fetch;

test('no public MONOLINK, and stable APK is preferred only on exact repository route', async () => {
  const seen: string[] = [];
  const { monolith, monolink } = await resolvePublicAndroidDownloads(fetcher([
    release(stableTag, [apk(stableTag)]),
  ], seen));
  assert.equal(monolith?.channel, 'stable');
  assert.equal(monolith?.url, apk(stableTag).browser_download_url);
  assert.equal(monolith?.sha256, HASH);
  assert.equal(monolink, null);
  assert.deepEqual(seen, [`${API}/latest`]);
});

test('stable release without Android falls back only to the exact published preview', async () => {
  const seen: string[] = [];
  const { monolith, monolink } = await resolvePublicAndroidDownloads(fetcher([noApk, fallback], seen));
  assert.equal(monolith?.channel, 'preview');
  assert.equal(monolith?.version, PREVIEW);
  assert.equal(monolith?.url, apk(PREVIEW).browser_download_url);
  assert.equal(monolink, null);
  assert.deepEqual(seen, [`${API}/latest`, `${API}/tags/${PREVIEW}`]);
});

test('does not expose off-repository URLs, weak digests, duplicates or invalid role identities', async () => {
  const good = apk(stableTag);
  for (const bad of [
    { ...good, browser_download_url: 'https://github.com/youngtoaster/MONOLITH/actions/artifacts/123' },
    { ...good, browser_download_url: good.browser_download_url + '?another=source' },
    { ...good, digest: `sha1:${HASH}` },
    { ...good, size: 0 },
    { ...good, state: 'new' },
    { ...good, content_type: 'text/html' },
  ]) {
    assert.deepEqual(await resolvePublicAndroidDownloads(fetcher([release(stableTag, [bad]), fallback])),
      { monolith: null, monolink: null });
  }
  for (const bad of [
    release(stableTag, [good, good]),
    release(stableTag, [good], true),
    { ...release(stableTag, [good]), draft: true },
    { ...release(stableTag, [good]), published_at: null },
    release('v3.4.0/other', [good]),
  ]) {
    assert.equal((await resolvePublicAndroidDownloads(fetcher([bad, fallback]))).monolith, null);
  }
});

test('changed preview metadata, redirect and offline do not yield stale or private APKs', async () => {
  const wrong = { ...apk(PREVIEW), digest: `sha256:${'3'.repeat(64)}` };
  assert.equal((await resolvePublicAndroidDownloads(fetcher([noApk, release(PREVIEW, [wrong], true)]))).monolith, null);
  assert.equal((await resolvePublicAndroidDownloads(fetcher([noApk, fallback], [], 'https://invalid.test'))).monolith, null);
  assert.deepEqual(await resolvePublicAndroidDownloads((async () => { throw Error('offline'); }) as typeof fetch),
    { monolith: null, monolink: null });
});


test('companion and lookalike asset names cannot supply a second QR or replace the DAW', async () => {
  const impostor = { ...apk(stableTag), name: 'MonoLink-Setup-3.4.0-android.apk' };
  const privateBuild = { ...apk(stableTag), name: 'Monolith-Setup-3.4.0-android-QA.apk' };
  const result = await resolvePublicAndroidDownloads(fetcher([
    release(stableTag, [impostor, privateBuild]), fallback,
  ]));
  assert.equal(result.monolith?.url, apk(PREVIEW).browser_download_url);
  assert.equal(result.monolink, null);
});
