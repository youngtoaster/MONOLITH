#!/usr/bin/env python3
"""Production asset protocol over two real browser RTC/OPFS contexts.

Run from repository root:
  python tests/collab/asset-channel-browser.py --channel msedge
  python tests/collab/asset-channel-browser.py --executable /usr/bin/chromium

This is direct host ICE on one runner, not TURN, installed WebView2 or native disk IO.
Requires Playwright and Node >= 22. Anonymous fixture bytes only.
"""
import argparse
import os
import subprocess
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2] if "__file__" in globals() and __file__ != "<stdin>" else Path.cwd()
INPUT = ROOT / "src/utils/collabAssetChannel.ts"
SETUP = r"""
async ({code, side}) => {
  const t = window.t = {};
  const { CollabAssetChannel, ASSET_FRAME_BYTES } = new Function(code +
    '\nreturn { CollabAssetChannel, ASSET_FRAME_BYTES };')();
  t.pc = new RTCPeerConnection({iceServers: [], iceTransportPolicy:'all'});
  t.receipts = []; t.errors = []; t.writes = []; t.binaryFrames = 0;
  t.binaries = []; t.offerWire = []; t.acks = []; t.closed = 0; t.aborted = 0;
  t.digest = async (buffer) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',buffer)),
    byte => byte.toString(16).padStart(2,'0')).join('');
  t.assert = (value, msg) => { if (!value) throw Error(msg); };
  t.bytes = new Uint8Array(44 + 96_000 * 2);
  const bytes = t.bytes;
  const dv = new DataView(bytes.buffer);
  const ascii = (offset, s) => bytes.set([...s].map(c=>c.charCodeAt(0)),offset);
  ascii(0,'RIFF'); dv.setUint32(4, bytes.length-8, true);
  ascii(8,'WAVE'); ascii(12,'fmt '); dv.setUint32(16,16,true);
  dv.setUint16(20,1,true); dv.setUint16(22,2,true);
  dv.setUint32(24,48000,true); dv.setUint32(28,288000,true);
  dv.setUint16(32,6,true); dv.setUint16(34,24,true);
  ascii(36,'data'); dv.setUint32(40,bytes.length-44,true);
  for(let i=0; i<64_000; i++) {
    const sample=((i*521)%1048576)-524288;
    const at=44+3*i;
    bytes[at]=sample; bytes[at+1]=sample>>8; bytes[at+2]=sample>>16;
  }
  t.hash = await t.digest(bytes);
  t.offerId = '0123456789abcdef0123456789abcdee';
  t.stageName = 'asset-stage';
  t.finalName = 'accepted-audio';
  t.fs = await navigator.storage.getDirectory();
  t.exists = async name => {
    try { await t.fs.getFileHandle(name); return true; }
    catch(e) { if(e.name==='NotFoundError')return false; throw e; }
  };
  t.read = async name => (await (await t.fs.getFileHandle(name)).getFile()).arrayBuffer();
  t.commit = async (name, data) => {
    const handle = await t.fs.getFileHandle(name,{create:true});
    const writer = await handle.createWritable();
    await writer.write(data); await writer.close();
  };
  t.stall = new Promise(resolve => { t.releaseWrite=resolve; });
  t.gather = async desc => {
    await t.pc.setLocalDescription(desc);
    const deadline = performance.now()+12000;
    while(!t.pc.localDescription.sdp.includes('a=candidate:') &&
         t.pc.iceGatheringState!=='complete' && performance.now()<deadline)
      await new Promise(r=>setTimeout(r,15));
    t.assert(t.pc.localDescription.sdp.includes('a=candidate:'),
      'No local host ICE candidate ('+t.pc.iceGatheringState+')');
    return t.pc.localDescription.toJSON();
  };
  const attach = dc => {
    t.dc = dc;
    t.assert(dc.ordered && dc.maxRetransmits===null && dc.maxPacketLifeTime===null,
      'must use real reliable ordered channel');
    t.api = new CollabAssetChannel(dc,{
      timeoutMs: 12_000,
      maxMessageSize: () => t.pc.sctp?.maxMessageSize,
      beginReceive: async (offer, signal) => {
        t.assert(side==='receiver' && !signal.aborted,'wrong direction');
        t.assert(JSON.stringify(Object.keys(offer).sort())==='["byteLength","offerId","sha256"]',
          'path was provided to the sink');
        t.assert(offer.offerId===t.offerId && offer.sha256===t.hash && offer.byteLength===bytes.byteLength,'offer not authorized');
        const handle = await t.fs.getFileHandle(t.stageName,{create:true});
        return {
          write: async (offset, data, writeSignal) => {
            if(offset===0 && !t.receipts.length) await t.stall;
            writeSignal.throwIfAborted();
            const writer = await handle.createWritable({keepExistingData:true});
            await writer.write({type:'write',position:offset,data});
            await writer.close();
            t.writes.push(offset + data.byteLength);
          },
          finish: async finishSignal => {
            finishSignal.throwIfAborted();
            const staged = await t.read(t.stageName);
            const digest = await t.digest(staged);
            if(digest!==offer.sha256 || staged.byteLength!==offer.byteLength)
              throw Error('staged audio digest or bytes do not match');
            const ctx = new OfflineAudioContext(2,32000,48000);
            const decoded = await ctx.decodeAudioData(staged.slice(0));
            t.assert(decoded.numberOfChannels===2 && decoded.sampleRate===48000 && decoded.length===32000,
              'not a canonical stereo 24-bit 48 kHz WAV');
            finishSignal.throwIfAborted();
            await t.commit(t.finalName, staged);
            await t.fs.removeEntry(t.stageName);
            return {sha256:digest,length:staged.byteLength,frames:decoded.length};
          },
          abort: async () => {
            try { await t.fs.removeEntry(t.stageName); }
            finally { t.aborted++; }
          },
        };
      },
      onReceived: receipt => t.receipts.push(receipt),
      onReceiveError: error => t.errors.push(error.message),
    });
    dc.addEventListener('message', e => {
      if(e.data instanceof ArrayBuffer){
        t.binaryFrames++; t.binaries.push(e.data.byteLength);
      }else{
        const control = JSON.parse(e.data);
        if(control.type==='offer')t.offerWire.push(control);
        if(control.type==='ack')t.acks.push(control.offset);
      }
    });
  };
  if(side==='sender') attach(t.pc.createDataChannel('audio', {ordered:true}));
  else t.pc.addEventListener('datachannel', e => attach(e.channel),{once:true});
  t.start = corrupt => {
    const data=bytes.slice();
    if(corrupt)data[512]^=1;
    t.result=null;
    // Deliberately supply sender-path-looking metadata; never part of the wire offer.
    const offer={offerId:t.offerId,sha256:t.hash,byteLength:data.byteLength,path:'PRIVATE/SenderOnly.wav'};
    void t.api.send(offer,{
      read: async (offset,length,signal) => {
        signal.throwIfAborted(); return data.slice(offset,offset+length);
      },
      close: () => { t.closed++; },
    }).then(()=>{t.result='done';},err=>{t.result=err.message;});
  };
  t.path = async () => {
    const stats = await t.pc.getStats();
    const connection=[...stats.values()].find(x=>x.type==='transport' && x.selectedCandidatePairId);
    const pair=connection && stats.get(connection.selectedCandidatePairId);
    return pair && {local:stats.get(pair.localCandidateId)?.candidateType,
      remote:stats.get(pair.remoteCandidateId)?.candidateType,
      out:pair.bytesSent,in:pair.bytesReceived};
  };
  t.stop = () => { t.api?.close(); t.pc.close(); };
}
"""

@contextmanager
def loopback():
    class Page(BaseHTTPRequestHandler):
        def do_GET(self):
            body = b"<title>MONOLITH asset QA</title>"
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        def log_message(self, *_):
            pass
    with ThreadingHTTPServer(("127.0.0.1", 0), Page) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            thread.join()

def launch_options(args):
    if args.channel:
        return {"channel": args.channel}
    if args.executable:
        return {"executable_path": args.executable}
    return {}

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--channel")
    group.add_argument("--executable")
    args = parser.parse_args()
    source = subprocess.check_output(["node", "-e",
        """const fs=require('node:fs'),m=require('node:module');
        process.stdout.write(m.stripTypeScriptTypes(fs.readFileSync(process.argv[1],'utf8')).replace(/^export /gm,''));""",
        os.fspath(INPUT)], text=True, cwd=ROOT)
    with loopback() as origin, sync_playwright() as p:
        browser = p.chromium.launch(**launch_options(args))
        sender_context = browser.new_context()
        receiver_context = browser.new_context()
        try:
            sender, receiver = sender_context.new_page(), receiver_context.new_page()
            for page, side in ((sender,"sender"), (receiver,"receiver")):
                page.goto(origin)
                page.evaluate(SETUP, {"code": source, "side": side})
            offer = sender.evaluate("async () => await t.gather(await t.pc.createOffer())")
            answer = receiver.evaluate("async offer => { await t.pc.setRemoteDescription(offer); return t.gather(await t.pc.createAnswer()); }", offer)
            sender.evaluate("async answer => await t.pc.setRemoteDescription(answer)", answer)
            for page in (sender, receiver):
                page.wait_for_function("t.dc?.readyState==='open'", timeout=10000)
            sender.evaluate("() => t.start(false)")
            receiver.wait_for_function("t.binaryFrames===8", timeout=10000)
            receiver.wait_for_timeout(200)
            assert receiver.evaluate("t.binaryFrames===8 && t.writes.length===0"), "disk pause must cap outstanding chunks at eight"
            assert sender.evaluate("t.acks.length===0 && t.result===null"), "ACK or completion preceded committed disk write"
            receiver.evaluate("() => t.releaseWrite()")
            sender.wait_for_function("t.result!==null", timeout=12000)
            receiver.wait_for_function("t.receipts.length===1", timeout=12000)
            assert sender.evaluate("t.result==='done' && t.closed===1")
            assert sender.evaluate("t.acks.every((x,i,a)=>i===0||x>a[i-1]) && t.acks.at(-1)===t.bytes.length")
            assert receiver.evaluate("t.binaries.every(n=>n<=16384) && t.offerWire.length===1 && Object.keys(t.offerWire[0]).sort().join(',')==='byteLength,id,offerId,sha256,type' && t.offerWire[0].offerId===t.offerId && t.offerWire[0].offerId!==t.offerWire[0].id")
            assert receiver.evaluate("async () => JSON.stringify([...new Uint8Array(await t.read(t.finalName))])===JSON.stringify([...t.bytes])")
            assert receiver.evaluate("async () => !await t.exists(t.stageName)")
            proof = receiver.evaluate("t.receipts[0]")
            candidate = sender.evaluate("t.path()")
            assert candidate and candidate["local"] == "host" and candidate["remote"] == "host"
            assert candidate["out"] > proof["length"] and candidate["in"] > 0
            sender.evaluate("() => t.start(true)")
            sender.wait_for_function("t.result!==null", timeout=12000)
            receiver.wait_for_function("t.errors.length===1 && t.aborted===1", timeout=12000)
            assert sender.evaluate("t.result!=='done' && t.closed===2")
            assert receiver.evaluate("async () => t.receipts.length===1 && !await t.exists(t.stageName) && await t.digest(await t.read(t.finalName))===t.hash"), "corruption changed accepted bytes or leaked staging"
            assert receiver.evaluate("t.errors[0].includes('failed verification')")
            print(f"PASS real WebRTC {browser.version}, {proof['length']} PCM WAV bytes, SHA-256 {proof['sha256']}, eight chunks/no premature disk ACK, no wire path, corrupted retry left accepted digest intact")
        finally:
            sender_context.close()
            receiver_context.close()
            browser.close()

if __name__ == "__main__":
    main()
