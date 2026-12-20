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
with sync_playwright() as p:
 exe=os.getenv('MONOLITH_CHROMIUM')
 browser=p.chromium.launch(executable_path=exe) if exe else p.chromium.launch(channel='msedge')
 for w,h in [(1440,900),(640,480),(390,520)]:
  page=browser.new_page(viewport={'width':w,'height':h},reduced_motion='reduce')
  page.set_default_timeout(6000)
  page.clock.install()
  page.add_init_script('window.communityOpened=[];'+ipc+'''window.mockRecorder.projects=['Amber','Indigo'].map(title=>({
    title, name:title+'.mono', bundle_dir:'Studio/Projects/'+title+'.mono', is_template:false,
    key_root:'F',key_scale:'minor',bpm:110,track_count:4,region_count:6,saved_at:'2026-12-20T10:00:00Z'
  }));''')
  offline=False
  post=Path('ANNOUNCEMENTS.md').read_text()
  def route(r):
   if offline: return r.abort()
   path=urlparse(r.request.url).path
   if path.endswith('.md'): return r.fulfill(body=post,headers={'Access-Control-Allow-Origin':'*'})
   if path.endswith('releases'): data=[dict(tag_name='v3.3.58',published_at='2026-12-19',body='- View announcements and release notes in the project library.\n- Submit a bug report through GitHub without leaving your project.')]
   else: data=[dict(number=72,title='Logic import hangs while preparing audio',labels=[dict(name='bug')],state='open'),dict(number=74,title='[Bug] Meter level does not update',state='open')]
   r.fulfill(json=data,headers={'Access-Control-Allow-Origin':'*'})
  page.route('https://api.github.com/**',route)
  page.goto(f'http://127.0.0.1:{server.server_port}/')
  page.locator('.launch-stage').wait_for(state='detached')
  dialog=page.get_by_role('dialog',name='MONOLITH Projects & Templates')
  library=dialog.locator('.session-library')
  expect(library).to_be_visible()
  expect(dialog.get_by_role('region',name='Announcements')).to_be_visible()
  assert library.evaluate('el=>el.scrollWidth<=el.clientWidth+1')
  rows=library.locator('.session-row strong')
  expect(rows.first).to_have_text('Amber')
  library.get_by_role('button',name='Pin Indigo').click()
  expect(rows.first).to_have_text('Indigo')
  library.get_by_role('button',name='Card view').click()
  expect(rows.first).to_have_text('Indigo')
  library.get_by_role('button',name='List view').click()
  dialog.get_by_label('Name',exact=True).fill('Keep this')
  dialog.get_by_role('searchbox').fill('Untitled search')
  if w<1000: dialog.get_by_role('button',name='Announcements').click()
  news=dialog.locator('.studio-news')
  expect(news.get_by_text('Known · #72')).to_be_visible()
  expect(news.get_by_text('Reported · #74')).to_be_visible()
  expect(news.get_by_text('Welcome to the MONOLITH community')).to_be_visible()
  page.get_by_role('button',name='Refresh').wait_for()
  assert news.evaluate('el=>el.scrollWidth<=el.clientWidth+1')
  if w>1000:
   assert news.bounding_box()['x']>=library.bounding_box()['x']+library.bounding_box()['width']-1
  else:
   expect(news.get_by_role('heading',name='Announcements')).to_be_in_viewport()
  news.get_by_role('button',name='Visit website').click()
  assert page.evaluate('communityOpened.pop()')=='https://monolith.fatgoats.xyz'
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
  post='## Fresh news\n\nHello'
  page.clock.fast_forward(135000)
  expect(news.get_by_text('Fresh news')).to_be_visible()
  offline=True
  news.get_by_role('button',name='Refresh').click()
  expect(news.get_by_text('Could not refresh',exact=False)).to_be_visible()
  expect(news.get_by_text('Fresh news')).to_be_visible()
  if w<1000: dialog.get_by_role('button',name='My studio').click()
  expect(dialog.get_by_label('Name',exact=True)).to_have_value('Keep this')
  expect(dialog.get_by_role('searchbox')).to_have_value('Untitled search')
  expect(news.get_by_label('Summary')).to_have_value('A & B')
  print('PASS',w,flush=True)
  page.reload()
  expect(rows.first).to_have_text('Indigo')
  library.get_by_role('button',name='Pin Indigo').click()
  expect(rows.first).to_have_text('Amber')
  if w<1000: dialog.get_by_role('button',name='Announcements').click()
  expect(news.get_by_text('Fresh news')).to_be_visible()
  page.close()
server.shutdown()
