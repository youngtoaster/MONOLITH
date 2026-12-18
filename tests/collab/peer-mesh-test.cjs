const assert = require('node:assert/strict'); const { stripTypeScriptTypes } = require('node:module');
const source = require('node:fs').readFileSync(process.argv[2] ?? 'src/utils/collabPeerMesh.ts','utf8').replace(/^import [^\r\n]*\r?\n/,'').replace('export class','class');
const sanitizeCursorPayload=x=>typeof x?.viewportX==='number' && typeof x?.viewportY==='number' ? x:null;
const Mesh=new Function('sanitizeCursorPayload',stripTypeScriptTypes(source)+'\nreturn CollabPeerMesh;')(sanitizeCursorPayload);
const ids=['A','B','C','D','E','F'], nodes=new Map(), events=[];
class Channel {
  constructor(label) { this.label=label;this.readyState='open';this.bufferedAmount=0; }
  send(data) { this.other?.onmessage?.({data}); }
  close() { this.readyState='closed'; }
}
class PC {
  constructor(cfg) { this.cfg=cfg;this.localDescription=this.remoteDescription=null;this.signalingState='stable';this.connectionState='new';this.candidates=[]; }
  createDataChannel(label, options) { this.ch=new Channel(label);assert.deepEqual(options,{ordered:false,maxRetransmits:0});return this.ch; }
  async createOffer(){return {type:'offer',sdp:'test-offer'}};
  async createAnswer(){return {type:'answer',sdp:'test-answer'}};
  async setLocalDescription(d){this.localDescription=d;this.onicecandidate?.({candidate:{toJSON:()=>({candidate:'test-ice'})}});}
  async setRemoteDescription(d){this.remoteDescription=d;}
  async addIceCandidate(c){assert.ok(this.remoteDescription);this.candidates.push(c);}
  close(){this.signalingState='closed'}
}
const stun=[{urls:'stun:example.test:3478'}];
for(const id of ids){const rem=ids.filter(r=>r!==id);const pc=new Map(), received=[];let pos=0;
const mesh=new Mesh({peerId:id,iceServers:stun,createConnection:cfg=>{const p=new PC(cfg);pc.set(rem[pos++],p);return p;},sendSignal:(to,signal)=>{events.push(Object.keys(signal)[0]);nodes.get(to).mesh.receiveSignal(id,signal);},onCursor:(from,value)=>received.push({from,value})});nodes.set(id,{mesh,pc,received});}
(async()=>{
for(const v of nodes.values())v.mesh.updatePeers(ids);
await new Promise(resolve=>setImmediate(resolve));
assert.equal(events.filter(x=>x==='description').length,30);
assert.equal(events.filter(x=>x==='candidate').length,30);
assert.equal(events[0],'candidate');
for(let i=0;i<ids.length;i++)for(let j=i+1;j<ids.length;j++){
const a=nodes.get(ids[i]).pc.get(ids[j]),b=nodes.get(ids[j]).pc.get(ids[i]);assert.equal(a.localDescription.type,'offer');assert.equal(b.localDescription.type,'answer');assert.equal(a.candidates.length,1);assert.equal(b.candidates.length,1);assert.deepEqual(a.cfg.iceServers,stun);
b.ch=new Channel(a.ch.label);b.ondatachannel({channel:b.ch});a.ch.other=b.ch;b.ch.other=a.ch;a.connectionState=b.connectionState='connected';
}
const a=nodes.get('A'),b=nodes.get('B');const cursor={viewportX:.5,viewportY:.5,viewArea:'timeline'};
assert.deepEqual(a.mesh.sendCursor(cursor,'track',5),ids.slice(1));assert.equal(b.received.length,1);assert.equal(b.received[0].from,'A');assert.equal(b.received[0].value.selectedTrackId,'track');a.mesh.sendCursor(cursor,'track',4);assert.equal(b.received.length,1);
a.pc.get('B').ch.bufferedAmount=16384;assert.deepEqual(a.mesh.sendCursor(cursor,'track',8),ids.slice(2));a.pc.get('B').ch.bufferedAmount=0;a.pc.get('B').ch.send=()=>{throw Error('ready race')};assert.deepEqual(a.mesh.sendCursor(cursor,'track',9),ids.slice(2));
a.mesh.updatePeers(ids.slice(0,5));assert.equal(a.pc.get('F').signalingState,'closed');a.mesh.close();assert.deepEqual(a.mesh.sendCursor(cursor,null,10),[]);
const wrong=new Mesh({peerId:'A',iceServers:[],createConnection:()=>{throw Error('unsupported')},sendSignal:()=>assert.fail(),onCursor:()=>assert.fail()});wrong.updatePeers(ids);assert.deepEqual(wrong.sendCursor(cursor,null,1),[]);
console.log('Mesh passed: mocked six-participant/15-pair negotiation, early ICE, relay config, stale cursor, backpressure, close, unsupported RTC');})();
