"""Exercise startup news against simulated GitHub and desktop commands. No real issues are filed."""
from pathlib import Path
from urllib.parse import urlparse, parse_qs
from functools import partial
from http.server import SimpleHTTPRequestHandler,ThreadingHTTPServer
from threading import Thread
import json,os
from playwright.sync_api import sync_playwright,expect
server=ThreadingHTTPServer(("127.0.0.1",0),partial(SimpleHTTPRequestHandler,directory="dist"))
Thread(target=server.serve_forever,daemon=True).start()
ipc=Path("tests/layout/recording-ipc.js").read_text()
point=ipc.index('      switch (cmd) {')
ipc=ipc[:point]+'''      if (cmd==='open_external_url') { window.communityOpened.push(args.url); return; }
'''+ipc[point:]
preview_tag='v3.3.59-android-preview.1'
preview_name='Monolith-Setup-3.3.59-android-preview.1-android.apk'
preview_url=f'https://github.com/youngtoaster/MONOLITH/releases/download/{preview_tag}/{preview_name}'
preview_apk=dict(name=preview_name, browser_download_url=preview_url,
                 size=31656054, digest='sha256:2f9cfc1d6461b1699d34ebc448bac53a7a56f6c783c9f521a624b4bc24e94ad0',
                 state='uploaded', content_type='application/vnd.android.package-archive')
preview=dict(tag_name=preview_tag, draft=False, prerelease=True, published_at='2026-12-19T18:00:00Z',
             assets=[preview_apk])

def decode_qr(qr):
 return qr.evaluate('''async svg => {
   const view = svg.viewBox.baseVal.width;
   if (view !== svg.viewBox.baseVal.height) throw Error('QR must be square');
   const img = new Image();
   const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(svg)],
                                            {type: 'image/svg+xml'}));
   try {
     img.src = url;
     await img.decode();
     const canvas = document.createElement('canvas');
     canvas.width = canvas.height = view * 8;
     const ctx = canvas.getContext('2d');
     ctx.imageSmoothingEnabled = false;
     ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
     const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
     const p = (x,y) => Array.from(pixels.slice(4*(y*canvas.width+x),4*(y*canvas.width+x)+4)).join(',');
     if (p(28,28) !== '255,255,255,255' || p(36,36) !== '0,0,0,255')
       throw Error('Quiet zone and finder contrast invalid');
     return window.jsQR(pixels, canvas.width, canvas.height).data;
   } finally { URL.revokeObjectURL(url); }
 }''')

with sync_playwright() as p:
 exe=os.getenv('MONOLITH_CHROMIUM')
 browser=p.chromium.launch(executable_path=exe) if exe else p.chromium.launch(channel='msedge')
 for w,h in [(1440,900),(640,480),(390,520)]:
  page=browser.new_page(viewport={'width':w,'height':h},reduced_motion='reduce')
  page.set_default_timeout(6000)
  page.context.grant_permissions(['clipboard-read','clipboard-write'])
  page.clock.install()
  page.add_init_script('window.communityOpened=[];'+ipc)
  offline=False
  post=Path('ANNOUNCEMENTS.md').read_text()
  def route(r):
   if offline: return r.abort()
   path=urlparse(r.request.url).path
   if path.endswith('.md'): return r.fulfill(body=post,headers={'Access-Control-Allow-Origin':'*'})
   if path.endswith('/releases'):
    data=[preview, dict(tag_name='v3.3.58',published_at='2026-12-19',body='- View announcements and release notes.')]
   elif path.endswith('/releases/latest'):
    data=dict(tag_name='v3.3.58',draft=False,prerelease=False,published_at='2026-12-18T18:00:00Z',assets=[])
   elif path.endswith('/tags/'+preview_tag): data=preview
   elif '/releases/' in path: return r.fulfill(status=404,headers={'Access-Control-Allow-Origin':'*'})
   else: data=[dict(number=72,title='Logic import hangs while preparing audio',labels=[dict(name='bug')],state='open'),dict(number=74,title='[Bug] Meter level does not update',state='open')]
   r.fulfill(json=data,headers={'Access-Control-Allow-Origin':'*'})
  page.route('https://api.github.com/**',route)
  page.goto(f'http://127.0.0.1:{server.server_port}/')
  page.locator('.launch-stage').wait_for(state='detached')
  dialog=page.get_by_role('dialog',name='MONOLITH Projects & Templates')
  dialog.get_by_label('Name',exact=True).fill('Keep this')
  dialog.get_by_role('button',name='Announcements').click()
  news=dialog.locator('.studio-news')
  expect(news.get_by_text('Known · #72')).to_be_visible()
  expect(news.get_by_text('Reported · #74')).to_be_visible()
  expect(news.get_by_text('Welcome to the MONOLITH community')).to_be_visible()
  page.get_by_role('button',name='Refresh').wait_for()
  assert news.evaluate('el=>el.scrollWidth<=el.clientWidth+1')
  news.get_by_role('button',name='Join Discord').click()
  news.get_by_role('button',name='Report a bug').click()
  news.get_by_label('Summary').fill('A & B')
  news.get_by_label('Steps and result').fill('Test + #1')
  news.get_by_role('button',name='Review on GitHub').click()
  urls=page.evaluate('communityOpened')
  assert urls[0]=='https://discord.gg/h6K78GCAM'
  report=urlparse(urls[1])
  assert report.path=='/youngtoaster/MONOLITH/issues/new'
  fields=parse_qs(report.query)
  assert fields['title']==['[Bug] A & B'] and 'Test + #1' in fields['body'][0]
  downloads=news.get_by_role('region',name='Android apps')
  expect(downloads.get_by_text('Standalone Android DAW')).to_be_visible()
  expect(downloads.get_by_text('Android studio companion')).to_be_visible()
  trigger=downloads.get_by_role('button',name='MONOLITH download',exact=True)
  trigger.focus()
  page.keyboard.press('Enter')
  qr_dialog=page.get_by_role('dialog',name='MONOLITH Android download')
  expect(qr_dialog).to_be_visible()
  expect(qr_dialog.get_by_role('button',name='Close')).to_be_focused()
  qr=qr_dialog.get_by_role('img',name='QR code for the MONOLITH APK')
  expect(qr).to_be_visible()
  page.add_script_tag(path='node_modules/jsqr/dist/jsQR.js')
  assert decode_qr(qr)==preview_url
  assert qr.bounding_box()['width'] >= 155
  expect(qr_dialog.get_by_text('Android preview',exact=False)).to_be_visible()
  expect(qr_dialog.get_by_label('Direct GitHub APK link')).to_have_value(preview_url)
  qr_dialog.get_by_role('button',name='Copy link').click()
  expect(qr_dialog.get_by_text('Download link copied.')).to_be_visible()
  assert page.evaluate('navigator.clipboard.readText()') == preview_url
  direct = qr_dialog.get_by_role('link',name='Download MONOLITH Android APK from GitHub')
  expect(direct).to_have_attribute('href', preview_url)
  direct.click()
  assert page.evaluate('communityOpened').pop() == preview_url
  page.keyboard.press('Escape')
  expect(qr_dialog).to_have_count(0)
  expect(trigger).to_be_focused()
  trigger.click()
  expect(qr).to_be_visible()
  assert decode_qr(qr)==preview_url
  qr_dialog.get_by_role('button',name='Close').click()
  downloads.get_by_role('button',name='MONOLINK download',exact=True).click()
  link_dialog=page.get_by_role('dialog',name='MONOLINK Android download')
  expect(link_dialog.get_by_text('No verified public MONOLINK APK',exact=False)).to_be_visible()
  expect(link_dialog.get_by_role('img')).to_have_count(0)
  expect(link_dialog.get_by_role('button',name='Copy link')).to_have_count(0)
  expect(link_dialog.get_by_role('link')).to_have_count(0)
  link_dialog.get_by_role('button',name='Close').click()
  post='## Fresh news\n\nHello'
  page.clock.fast_forward(135000)
  expect(news.get_by_text('Fresh news')).to_be_visible()
  offline=True
  news.get_by_role('button',name='Refresh').click()
  expect(news.get_by_text('Could not refresh',exact=False)).to_be_visible()
  expect(news.get_by_text('Fresh news')).to_be_visible()
  trigger.click()
  expect(qr_dialog.get_by_text('No verified public MONOLITH APK',exact=False)).to_be_visible()
  expect(qr).to_have_count(0)
  expect(qr_dialog.get_by_role('link')).to_have_count(0)
  qr_dialog.get_by_role('button',name='Close').click()
  dialog.get_by_role('button',name='My studio').click()
  expect(dialog.get_by_label('Name',exact=True)).to_have_value('Keep this')
  print('PASS',w,flush=True)
  page.reload()
  dialog.get_by_role('button',name='Announcements').click()
  expect(news.get_by_text('Fresh news')).to_be_visible()
  page.close()
server.shutdown()
