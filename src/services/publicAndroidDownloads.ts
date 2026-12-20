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
const PREVIEW_2 = { tag: 'v3.3.60-android-preview.2' };
const MONOLINK = { tag: 'monolink-v0.1.0-preview.1', asset: 'MONOLINK-0.1.0-preview.1-android.apk' };
const PREVIEW_1 = {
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

type NamedPreview = { tag: string; asset?: string; sha256?: string; bytes?: number };

function validate(release: unknown, product: VerifiedPublicApk['product'], channel: VerifiedPublicApk['channel'],
  preview?: NamedPreview): Verdict {
  const row = record(release);
  if (!row || row.draft !== false || row.prerelease !== (channel === 'preview') ||
      typeof row.published_at !== 'string' || !Number.isFinite(Date.parse(row.published_at)) ||
      typeof row.tag_name !== 'string' || !Array.isArray(row.assets) || row.assets.length > 100 ||
      (channel === 'preview' ? row.tag_name !== preview?.tag : !STABLE_TAG.test(row.tag_name))) {
    return 'invalid';
  }
  const tag = row.tag_name;
  const name = preview?.asset ?? `Monolith-Setup-${tag.slice(1)}-android.apk`;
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
  if (!digest || (preview?.sha256 && (digest[1] !== preview.sha256 || asset.size !== preview.bytes))) {
    return 'invalid';
  }
  return { product, version: tag, channel, url, sha256: digest[1], bytes: asset.size };
}

const notFound = Symbol('not found');
async function readRelease(fetchImpl: typeof fetch, path: string, signal?: AbortSignal): Promise<unknown> {
  const endpoint = `${API}/${path}`;
  const response = await fetchImpl(endpoint, {
    method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store',
    headers: { Accept: 'application/vnd.github+json' }, signal,
  });
  if (response.redirected || response.url !== endpoint) return null;
  if (response.status === 404) return notFound;
  if (!response.ok) return null;
  const body = await response.text();
  if (body.length > 512_000) return null;
  return JSON.parse(body) as unknown;
}

async function resolveDaw(fetchImpl: typeof fetch, signal?: AbortSignal): Promise<VerifiedPublicApk | null> {
  const stable = validate(await readRelease(fetchImpl, 'latest', signal), 'MONOLITH', 'stable');
  if (typeof stable !== 'string') return stable;
  if (stable !== 'absent' || signal?.aborted) return null;
  let selected = await readRelease(fetchImpl, `tags/${PREVIEW_2.tag}`, signal);
  let pin: NamedPreview = PREVIEW_2;
  // Only a genuine 404 permits downgrade to the immutable, previously pinned APK.
  if (selected === notFound && !signal?.aborted) {
    pin = PREVIEW_1;
    selected = await readRelease(fetchImpl, `tags/${pin.tag}`, signal);
  }
  const found = validate(selected, 'MONOLITH', 'preview', pin);
  return typeof found === 'string' ? null : found;
}

async function resolveCompanion(fetchImpl: typeof fetch, signal?: AbortSignal): Promise<VerifiedPublicApk | null> {
  const candidate = validate(await readRelease(fetchImpl, `tags/${MONOLINK.tag}`, signal), 'MONOLINK', 'preview', MONOLINK);
  return typeof candidate === 'string' ? null : candidate;
}

export async function resolvePublicAndroidDownloads(
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<{ monolith: VerifiedPublicApk | null; monolink: VerifiedPublicApk | null }> {
  const [monolith, monolink] = await Promise.all([
    resolveDaw(fetchImpl, signal).catch(() => null),
    resolveCompanion(fetchImpl, signal).catch(() => null),
  ]);
  return signal?.aborted ? { monolith: null, monolink: null } : { monolith, monolink };
}
