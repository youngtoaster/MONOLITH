/** Public, pinned-repository Android APK destinations for QR and copy actions.
 * GitHub's release digest is metadata, not a substitute for locally verifying
 * the downloaded APK or its Android package signer. This resolver does not install.
 */
export interface VerifiedPublicApk {
  product: 'MONOLITH' | 'MONOLINK';
  version: string;
  channel: 'stable' | 'preview';
  url: string;
  sha256: string;
  bytes: number;
}

const REPO = 'youngtoaster/MONOLITH';
const API = `https://api.github.com/repos/${REPO}/releases`;
const DOWNLOAD = `https://github.com/${REPO}/releases/download`;
const PREVIEW = {
  tag: 'v3.3.59-android-preview.1',
  sha256: '2f9cfc1d6461b1699d34ebc448bac53a7a56f6c783c9f521a624b4bc24e94ad0',
  bytes: 31656054,
};
const STABLE_TAG = /^v(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})$/;
const DIGEST = /^sha256:([0-9a-f]{64})$/;
const APK_MIME = 'application/vnd.android.package-archive';
const MAX_APK_BYTES = 512 * 1024 * 1024;

function record(input: unknown): Record<string, unknown> | null {
  return input !== null && typeof input === 'object' && !Array.isArray(input)
    ? input as Record<string, unknown>
    : null;
}

type Verdict = VerifiedPublicApk | 'absent' | 'invalid';

function validate(release: unknown, channel: VerifiedPublicApk['channel']): Verdict {
  const row = record(release);
  if (!row || row.draft !== false || row.prerelease !== (channel === 'preview') ||
      typeof row.published_at !== 'string' || !Number.isFinite(Date.parse(row.published_at)) ||
      typeof row.tag_name !== 'string' || !Array.isArray(row.assets) || row.assets.length > 100 ||
      (channel === 'preview' ? row.tag_name !== PREVIEW.tag : !STABLE_TAG.test(row.tag_name))) {
    return 'invalid';
  }
  const tag = row.tag_name;
  const name = `Monolith-Setup-${tag.slice(1)}-android.apk`;
  const matches = row.assets.map(record).filter(asset => asset?.name === name);
  if (matches.length === 0) return 'absent';
  const asset = matches[0];
  const url = `${DOWNLOAD}/${tag}/${name}`;
  if (matches.length !== 1 || !asset || asset.state !== 'uploaded' ||
      (asset.content_type !== APK_MIME && asset.content_type !== 'application/octet-stream') ||
      asset.browser_download_url !== url || typeof asset.size !== 'number' ||
      !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > MAX_APK_BYTES ||
      typeof asset.digest !== 'string') return 'invalid';
  const digest = DIGEST.exec(asset.digest);
  if (!digest || (channel === 'preview' && (digest[1] !== PREVIEW.sha256 || asset.size !== PREVIEW.bytes))) {
    return 'invalid';
  }
  return { product: 'MONOLITH', version: tag, channel, url, sha256: digest[1], bytes: asset.size };
}

async function readRelease(fetchImpl: typeof fetch, path: string, signal?: AbortSignal): Promise<unknown> {
  const endpoint = `${API}/${path}`;
  const response = await fetchImpl(endpoint, {
    method: 'GET',
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    headers: { Accept: 'application/vnd.github+json' },
    signal,
  });
  if (!response.ok || response.redirected || response.url !== endpoint) return null;
  const body = await response.text();
  if (body.length > 512_000) return null;
  return JSON.parse(body) as unknown;
}

export async function resolvePublicAndroidDownloads(
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<{ monolith: VerifiedPublicApk | null; monolink: VerifiedPublicApk | null }> {
  const unavailable = { monolith: null, monolink: null };
  try {
    const stable = validate(await readRelease(fetchImpl, 'latest', signal), 'stable');
    if (typeof stable !== 'string') return { monolith: stable, monolink: null };
    // Only a valid stable release without a named APK permits the reviewed
    // preview fallback. A malformed matching stable entry never downgrades.
    if (stable !== 'absent' || signal?.aborted) return unavailable;
    const preview = validate(await readRelease(fetchImpl, `tags/${PREVIEW.tag}`, signal), 'preview');
    if (typeof preview !== 'string') return { monolith: preview, monolink: null };
  } catch {
    // Removed release, bad response, rate-limit, offline and cancellation:
    // no persisted QR and no alternate/QA package destinations.
  }
  return unavailable;
}
