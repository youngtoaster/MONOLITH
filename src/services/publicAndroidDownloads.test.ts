import assert from 'node:assert/strict';
import test from 'node:test';
import { resolvePublicAndroidDownloads } from './publicAndroidDownloads';

const api = 'https://api.github.com/repos/youngtoaster/MONOLITH/releases';
const base = 'https://github.com/youngtoaster/MONOLITH/releases/download';
const old = 'v3.3.59-android-preview.1';
const fresh = 'v3.3.60-android-preview.2';
const companion = 'monolink-v0.1.0-preview.1';
const hash = '2f9cfc1d6461b1699d34ebc448bac53a7a56f6c783c9f521a624b4bc24e94ad0';
const tag = (id: string) => `tags/${id}`;
const stable = 'v3.3.58';
const apk = (id: string, name = `Monolith-Setup-${id.slice(1)}-android.apk`) => ({
  name, state: 'uploaded', size: 31656054, digest: `sha256:${hash}`,
  content_type:'application/vnd.android.package-archive', browser_download_url:`${base}/${id}/${name}`,
});
const release = (id: string, assets: unknown[], prerelease = false) =>
  ({ tag_name:id, draft:false, prerelease, assets, published_at:'2026-12-19T18:00:00Z' });
const oldRelease = release(old,[apk(old)],true);
const freshRelease = release(fresh,[apk(fresh)],true);
const linkApk = apk(companion,'MONOLINK-0.1.0-preview.1-android.apk');
const noDaw = release(stable,[]);

function fake(routes: Record<string, unknown>, seen: string[] = [], redirected = false): typeof fetch {
  return (async (input: RequestInfo | URL, options?: RequestInit) => {
    const url = String(input);
    assert.ok(url.startsWith(api+'/'));
    const path = url.slice(api.length+1);
    seen.push(path);
    assert.equal(options?.credentials,'omit');
    assert.equal(options?.redirect,'error');
    assert.equal(options?.cache,'no-store');
    const data = routes[path];
    const status = typeof data === 'number' ? data : data === undefined ? 404 : 200;
    return {ok:status===200,status,url,redirected,text:async()=>JSON.stringify(data)} as Response;
  }) as typeof fetch;
}

test('stable DAW APK wins without accepting a companion or scanning arbitrary releases', async () => {
  const seen: string[] = [];
  const result = await resolvePublicAndroidDownloads(fake({latest:release(stable,[apk(stable)])},seen));
  assert.equal(result.monolith?.url,apk(stable).browser_download_url);
  assert.equal(result.monolith?.channel,'stable');
  assert.equal(result.monolink,null);
  assert.deepEqual(new Set(seen),new Set(['latest',tag(companion)]));
});

test('exact preview.2 supersedes preview.1 and exact public companion has independent slot', async () => {
  const seen:string[] = [];
  const result = await resolvePublicAndroidDownloads(fake({
    latest:noDaw,[tag(fresh)]:freshRelease,[tag(old)]:oldRelease,
    [tag(companion)]:release(companion,[linkApk],true),
  },seen));
  assert.equal(result.monolith?.version,fresh);
  assert.equal(result.monolith?.url,apk(fresh).browser_download_url);
  assert.equal(result.monolink?.product,'MONOLINK');
  assert.equal(result.monolink?.url,linkApk.browser_download_url);
  assert.ok(!seen.includes(tag(old)));
});

test('fallback is exact preview.1 only on genuine preview.2 404, never on errors or wrong assets', async () => {
  const seen: string[] = [];
  assert.equal((await resolvePublicAndroidDownloads(fake({latest:noDaw,[tag(old)]:oldRelease},seen))).monolith?.version,old);
  assert.ok(seen.includes(tag(old)));
  for (const wrong of [403,429,500,{...freshRelease,draft:true},release(fresh,[],true),
    release(fresh,[{...apk(fresh),browser_download_url:'https://github.com/youngtoaster/MONOLITH/actions/artifacts/123'}],true),
    release(fresh,[{...apk(fresh),digest:'sha1:'+hash}],true)]) {
    const paths: string[] = [];
    assert.equal((await resolvePublicAndroidDownloads(fake({
      latest:noDaw,[tag(fresh)]:wrong,[tag(old)]:oldRelease,
    },paths))).monolith,null);
    assert.ok(!paths.includes(tag(old)));
  }
  const wrongPin = release(old,[{...apk(old),size:42}],true);
  assert.equal((await resolvePublicAndroidDownloads(fake({latest:noDaw,[tag(old)]:wrongPin}))).monolith,null);
});

test('MONOLINK exact name, repo, prerelease, size and digest are mandatory; DAW unaffected', async () => {
  for (const wrong of [release(companion,[linkApk],false), release('monolink-v0.1.0-preview.3',[linkApk],true),
    {...release(companion,[linkApk],true),draft:true},release(companion,[linkApk,linkApk],true),
    ...['application/json','text/html'].map(content_type=>release(companion,[{...linkApk,content_type}],true)),
    ...[{name:'ON-PC.apk'},{state:'new'},{size:-1},{size:2**30},{digest:''},{browser_download_url:linkApk.browser_download_url+'?other=1'}]
      .map(patch=>release(companion,[{...linkApk,...patch}],true))]) {
    const found = await resolvePublicAndroidDownloads(fake({latest:noDaw,[tag(fresh)]:freshRelease,[tag(companion)]:wrong}));
    assert.equal(found.monolink,null);
    assert.equal(found.monolith?.version,fresh);
  }
});

test('redirect, offline and canceled requests never expose download links', async () => {
  const expected = {monolith:null,monolink:null};
  const options = {latest:noDaw,[tag(companion)]:release(companion,[linkApk],true)};
  assert.deepEqual(await resolvePublicAndroidDownloads(fake(options,[],true)),expected);
  assert.deepEqual(await resolvePublicAndroidDownloads((async()=>{throw Error('offline')}) as typeof fetch),expected);
  assert.deepEqual(await resolvePublicAndroidDownloads(fake(options),AbortSignal.abort()),expected);
});
