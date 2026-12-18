import os
from functools import partial
from pathlib import Path
from http.server import SimpleHTTPRequestHandler,ThreadingHTTPServer
from threading import Thread
from playwright.sync_api import sync_playwright,expect
server=ThreadingHTTPServer(("127.0.0.1",0),partial(SimpleHTTPRequestHandler,directory="dist"))
Thread(target=server.serve_forever,daemon=True).start()
ipc=Path("tests/layout/recording-ipc.js").read_text()
point=ipc.index('      switch (cmd) {')
ipc=ipc[:point]+'''      if (cmd==='open_external_url') { window.communityOpened.push(args.url); return; }
'''+ipc[point:]
with sync_playwright() as p:
 chromium=os.environ.get('MONOLITH_CHROMIUM')
 browser=p.chromium.launch(executable_path=chromium,args=['--no-sandbox']) if chromium else p.chromium.launch(channel='msedge')
 for w,h in [(640,480),(1440,900)]:
  page=browser.new_page(viewport={'width':w,'height':h},reduced_motion='reduce')
  page.add_init_script('window.communityOpened=[];'+ipc)
  page.goto(f'http://127.0.0.1:{server.server_port}/')
  page.locator('.launch-stage').wait_for(state='detached')
  dialog=page.get_by_role('dialog',name='MONOLITH Projects & Templates')
  card=dialog.get_by_role('region',name='RIFF and the MONOLITH community')
  expect(card.get_by_text('Let’s make some noise.')).to_be_visible()
  assert card.get_by_role('img').evaluate('(img)=>img.decode().then(()=>img.naturalWidth>0)')
  button=card.get_by_role('button',name='Join Discord')
  def tab_to(control, limit=24):
   for i in range(limit):
    if control.evaluate('(el)=>el===document.activeElement'): return i
    page.keyboard.press('Tab')
   expect(control).to_be_focused()
  tab_to(button)
  if os.getenv('MONOLITH_RIFF_SCREENSHOTS'): card.screenshot(path=f'../riff-welcome-{w}.png')
  button.press('Enter')
  dialog.get_by_role('button',name='Close modal').click()
  file=page.get_by_role('button',name='File',exact=True)
  steps=tab_to(file)
  page.keyboard.press('Enter')
  menu=page.get_by_role('menu',name='File menu')
  first=menu.get_by_role('menuitem',name='Project library…')
  option=menu.get_by_role('menuitem',name='MONOLITH Discord Community...')
  expect(first).to_be_focused()
  page.keyboard.press('ArrowUp');expect(option).to_be_focused()
  page.keyboard.press('ArrowDown');expect(first).to_be_focused()
  page.keyboard.press('End');expect(option).to_be_focused()
  page.keyboard.press('Home');expect(first).to_be_focused()
  page.keyboard.press('End')
  page.keyboard.press('Enter')
  expect(menu).to_be_hidden();expect(file).to_be_focused()
  assert page.evaluate('communityOpened')==['https://discord.gg/h6K78GCAM']*2
  page.keyboard.press('ArrowUp');expect(option).to_be_focused()
  page.keyboard.press('Escape');expect(menu).to_be_hidden();expect(file).to_be_focused()
  page.keyboard.press('ArrowDown');expect(first).to_be_focused()
  page.keyboard.press('Tab');expect(menu).to_be_hidden()
  assert not file.evaluate('(el)=>el===document.activeElement')
  page.keyboard.press('Shift+Tab');expect(file).to_be_focused()
  page.keyboard.press('ArrowDown');expect(first).to_be_focused()
  page.keyboard.press('Enter')
  expect(dialog).to_be_visible()
  assert dialog.evaluate('(el)=>el.contains(document.activeElement)')
  dialog.get_by_role('button',name='Close modal').click()
  file.click();expect(menu).to_be_visible()
  option.click();expect(menu).to_be_hidden();expect(file).to_be_focused()
  assert page.evaluate('communityOpened')==['https://discord.gg/h6K78GCAM']*3
  print(f'PASS {w}: File reached by {steps} Tabs; arrows/Home/End/Enter/Escape, pointer activation and modal focus verified')
  page.get_by_role('button',name='File',exact=True).click()
  page.get_by_role('menuitem',name='Change Projects Folder Location...').click()
  setup=page.get_by_role('dialog',name='MONOLITH Workspace Setup')
  expect(setup.get_by_role('region',name='RIFF and the MONOLITH community')).to_be_visible()
  setup.get_by_role('button',name='Close modal').click()
  if os.getenv('MONOLITH_RIFF_SCREENSHOTS'):
   page.get_by_role('button',name='File',exact=True).click()
   page.get_by_role('menuitem',name='MONOLITH Discord Community...').screenshot(path=f'../discord-menu-{w}.png')
   page.keyboard.press('Escape')
  expect(page.locator('.studio-arrange')).to_be_visible()
  print(f'PASS {w}x{h}: RIFF exact asset decoded; keyboard welcome and File open the one approved URL; timeline accessible')
  page.close()
 browser.close()
server.shutdown()
