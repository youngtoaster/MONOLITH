import type { AppUpdateInfo } from '../types/daw';

const repo = 'youngtoaster/MONOLITH';
const releaseBase = 'https://github.com/' + repo + '/releases';
const stableReleaseApi = 'https://api.github.com/repos/' + repo + '/releases/latest';
const versionPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const isoDatePattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

type Payload = Record<string, unknown>;

function isRecord(value: unknown): value is Payload {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function compareVersions(left: string, right: string): number {
  const lhs = left.split('.').map(Number);
  const rhs = right.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (lhs[i] !== rhs[i]) return lhs[i] > rhs[i] ? 1 : -1;
  }
  return 0;
}

function isStableVersion(value: string): boolean {
  return value.length <= 32 && versionPattern.test(value) &&
    value.split('.').every((part) => Number.isSafeInteger(Number(part)));
}

export function androidApkName(version: string): string {
  return 'Monolith-Setup-' + version + '-android.apk';
}

export function androidApkDownload(info: Pick<AppUpdateInfo, 'latest_version' | 'installer_url' | 'installer_name'>): string | null {
  if (!isStableVersion(info.latest_version)) return null;
  const name = androidApkName(info.latest_version);
  const expected = releaseBase + '/download/v' + info.latest_version + '/' + name;
  return info.installer_url === expected && info.installer_name === name ? expected : null;
}

export function readAndroidRelease(currentVersion: string, payload: unknown): AppUpdateInfo {
  const tag = isRecord(payload) && typeof payload.tag_name === 'string' ? payload.tag_name : '';
  const latest = tag.startsWith('v') ? tag.slice(1) : '';
  const releaseUrl = releaseBase + '/tag/' + tag;
  if (!isStableVersion(currentVersion) || !isStableVersion(latest) || !isRecord(payload) ||
      payload.prerelease !== false || payload.draft !== false || payload.html_url !== releaseUrl ||
      typeof payload.published_at !== 'string' || !isoDatePattern.test(payload.published_at)) {
    throw new Error('GitHub did not return a verified stable MONOLITH release.');
  }
  const apk = androidApkName(latest);
  const expected = releaseBase + '/download/' + tag + '/' + apk;
  const assets = Array.isArray(payload.assets) ? payload.assets.filter(isRecord) : [];
  const matches = assets.filter((asset) => asset.name === apk);
  const asset = matches.length === 1 ? matches[0] : null;
  const size = asset?.size;
  const validApk = !!asset && asset.browser_download_url === expected && asset.state === 'uploaded' &&
    typeof size === 'number' && Number.isSafeInteger(size) && size > 0 &&
    typeof asset.digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(asset.digest);
  const newer = compareVersions(latest, currentVersion) > 0;
  if (newer && !validApk) {
    throw new Error('The latest MONOLITH release does not yet include a verified Android APK.');
  }
  return {
    current_version: currentVersion,
    latest_version: latest,
    update_available: newer && validApk,
    release_name: typeof payload.name === 'string' && payload.name.trim() ? payload.name : 'MONOLITH ' + tag,
    release_notes: typeof payload.body === 'string' ? payload.body : '',
    release_url: releaseUrl,
    published_at: payload.published_at,
    installer_url: validApk ? expected : null,
    installer_name: validApk ? apk : null,
    installer_sha256: validApk ? String(asset?.digest).slice(7) : undefined,
    installer_size_bytes: validApk ? size : 0,
  };
}

export async function checkAndroidRelease(currentVersion: string, force: boolean): Promise<AppUpdateInfo> {
  const response = await fetch(stableReleaseApi, {
    cache: force ? 'no-cache' : 'default',
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(12_000),
    headers: { Accept: 'application/vnd.github+json' },
  });
  if (!response.ok) throw new Error('GitHub could not check for Android updates (' + response.status + ').');
  return readAndroidRelease(currentVersion, await response.json());
}
