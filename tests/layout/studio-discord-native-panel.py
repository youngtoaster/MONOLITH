"""Real browser, production native-join panel/controller, synthetic IPC and Studio room only."""
import json
import os
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

from playwright.sync_api import expect, sync_playwright

source = r"""
import { build } from 'esbuild';
const studio = `
import { create } from 'zustand';
const peers=[{id:'host',name:'Host',isHost:true},{id:'guest',name:'Guest',isHost:false}];
export const useDawStore=create(()=>({collabStatus:'connected',collabSelfPeerId:'host',collabPeers:peers,
  collabRoomCode:'private-synthetic-room',collabInviteUrl:'https://studio.example.invalid/#session=legacy',
  collabDisplayName:'Host',collabMultiplayerView:true,collabError:null,regions:[],
  joinDiscordMultiplayerSession:async request=>{if(!request.canAdopt())throw Error('Not allowed');
    window.fixture.joined.push({url:request.socketUrl,validTicket:request.ticket===fixture.expected});},
  showToast:()=>{}}));
window.fixture.leave=()=>useDawStore.setState({collabStatus:'disconnected',collabRoomCode:null,collabPeers:[]});
`;
const core = `
export const isTauri=()=>true;
export async function invoke(name,args){
  const f=window.fixture;
  f.native.push([name,args||null]);
  switch(name){
    case 'get_discord_social_capability':return true;
    case 'is_discord_social_launch':return false;
    case 'poll_discord_social_status':return 'ready';
    case 'poll_discord_social_activity_status':return f.ack;
    case 'take_discord_social_join':{const ticket=f.incoming;f.incoming=null;return ticket;}
    default:return null;
  }
}
`;
const collab = `
export const collabClient={
 requestDiscordGuestTicket:async()=>{fixture.mints++;const now=Date.now();return {ticket:fixture.expected,issuedAt:now,expiresAt:now+90_000};},
 revokeDiscordGuestTickets:()=>{fixture.revocations++;},
};
`;
const parts={studio,core,collab,features:"export const MULTIPLAYER_ENABLED=true; export const STUDIO_WAV_ENABLED=false;"};
const result=await build({write:false,bundle:true,outdir:'fixture',jsx:'automatic',platform:'browser',
  stdin:{loader:'tsx',resolveDir:process.cwd(),contents:`
import {createRoot} from 'react-dom/client';
import React from 'react';
import {StudioSessionPanel} from './src/components/StudioSessionPanel';
import {DiscordStudioJoinConfirmation} from './src/components/DiscordStudioJoinConfirmation';
import {startDiscordStudioIntegration,subscribeDiscordSocialInvite,useDiscordSocialStudio} from './src/engine/discordSocialStudio';
function Test(){
 const {status}=useDiscordSocialStudio();
 React.useEffect(startDiscordStudioIntegration,[]);
 return <><StudioSessionPanel/><DiscordStudioJoinConfirmation configuredOrigin="https://studio.example.invalid"
  optedIn={status==='waiting'||status==='ready'} blocked={false} subscribe={subscribeDiscordSocialInvite}/></>;
}
createRoot(document.getElementById('root')).render(<Test/>);
`},
  plugins:[{name:'synthetic-local-fixture',setup(b){
    for(const [filter,path] of [[/store\/useDawStore$/,'studio'],[/^@tauri-apps\/api\/core$/,'core'],
      [/collabClient$/,'collab'],[/utils\/features$/,'features']]){
      b.onResolve({filter},()=>({path,namespace:'discord-fixture'}));
    }
    b.onLoad({filter:/.*/,namespace:'discord-fixture'},args=>({contents:parts[args.path],resolveDir:process.cwd(),loader:'js'}));
  }}]});
console.log(JSON.stringify(Object.fromEntries(result.outputFiles.map(f=>[f.path.split('.').pop(),f.text]))));
"""
run = subprocess.run(["node", "--input-type=module"], input=source, text=True, capture_output=True)
if run.returncode:
    raise RuntimeError(run.stderr)
assets = json.loads(run.stdout)
markup = """<!doctype html><html><head><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div>
<script>window.fixture={native:[],joined:[],incoming:null,ack:'pending',mints:0,revocations:0,expected:'dj1.'+'A'.repeat(32)}</script>
<script src="/app.js"></script></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        assets_by_path = {"/": ("text/html", markup), "/style.css": ("text/css", assets["css"]),
                          "/app.js": ("text/javascript", assets["js"])}
        if self.path not in assets_by_path:
            self.send_error(404)
            return
        mime, value = assets_by_path[self.path]
        self.send_response(200)
        self.send_header("Content-Type", mime + "; charset=UTF-8")
        self.end_headers()
        self.wfile.write(value.encode())

    def log_message(self, *_args):
        pass


server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
thread = Thread(target=server.serve_forever, daemon=True)
thread.start()
try:
    with sync_playwright() as api:
        executable = os.getenv("MONOLITH_CHROMIUM")
        browser = api.chromium.launch(executable_path=executable) if executable else api.chromium.launch(channel="msedge")
        page = browser.new_page()
        page.goto(f"http://127.0.0.1:{server.server_port}/")
        native = page.get_by_role("region", name="Native Discord Studio")
        consent = native.get_by_role("checkbox", name="Connect Discord for this app run")
        expect(consent).not_to_be_checked()
        assert not page.evaluate("fixture.native.some(([n])=>n==='begin_discord_social_connect')")
        consent.check()
        expect(native.get_by_text("Discord connected.")).to_be_visible()
        assert page.evaluate("fixture.mints") == 0
        expect(native.get_by_text("The one-time Join button", exact=False)).to_be_visible()
        native.get_by_role("button", name="Show Join in Discord").click()
        expect(native.get_by_role("button", name="Cancel pending Discord invite")).to_be_visible()
        page.wait_for_function("fixture.native.some(([n])=>n==='set_discord_social_activity')")
        assert page.evaluate("fixture.mints") == 1
        assert page.evaluate("""fixture.native.some(([n,a])=>n==='set_discord_social_presence'&&
            Object.keys(a).join('')==='occupancy'&&a.occupancy===2)""")
        page.evaluate("fixture.ack='published'")
        expect(native.get_by_role("button",name="Stop showing Join in Discord")).to_be_visible()
        page.evaluate("fixture.leave()")
        expect(native.get_by_role("button",name="Stop showing Join in Discord")).to_have_count(0)
        page.wait_for_function("fixture.revocations===1 && fixture.native.some(([n])=>n==='clear_discord_social_activity')")
        page.evaluate("fixture.incoming=fixture.expected")
        dialog = page.get_by_role("dialog", name="Review Discord Studio Invite")
        expect(dialog).to_be_visible()
        assert page.evaluate("fixture.joined.length") == 0
        assert not page.evaluate("document.body.innerText.includes(fixture.expected)")
        dialog.get_by_role("button", name="Join Studio Session").click()
        page.wait_for_function("fixture.joined.length===1")
        assert page.evaluate("fixture.joined") == [{"url":"wss://studio.example.invalid/ws/collab", "validTicket":True}]
        consent.uncheck()
        page.wait_for_function("fixture.native.some(([n])=>n==='end_discord_social_connect')")
        browser.close()
        print("PASS Chromium native Discord Studio UI: opt-in, explicit host publish, SDK ACK, revoke, token-free guest review, exact confirmed WSS.")
finally:
    server.shutdown()
    server.server_close()
    thread.join()
