// Regression boundaries found by the browser pass: an item reference survives readback; no plain reply inherits it.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createHost} from '../server/host.mjs';
async function world(t, messages=[],state="running"){
 const writes=[]; const cfg={port:0,daemon:'http://127.0.0.1:1',owner:{name:'QA'},writes:true,appsRoot:null,roots:{},origins:[],apps:[]};
 const a={key:'qa-lead',seat:'lead@qa',runtime:'claude-code',available:true,conversation:'same-conversation',state};
 const h=await createHost(cfg,{boxChat:{handle:async(req,verb,body)=>{
  if(verb==='roster')return [200,{groups:[{agents:[a]}]}];
  if(req.method==='POST'){writes.push(body);return [200,{delivery:'verified'}]}
  return [200,{messages}];
 }}});
 const s=http.createServer(h);await new Promise(r=>s.listen(0,'127.0.0.1',r));cfg.port=s.address().port;t.after(()=>s.close());
 const origin='http://127.0.0.1:'+cfg.port;
 return {writes,roster:()=>fetch(origin+'/api/studio/agents',{}).then(r=>r.json()),get:()=>fetch(origin+'/api/studio/agents/lead%40qa/conversation',{}).then(r=>r.json()),send:b=>fetch(origin+'/api/studio/agents/lead%40qa/send',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(b)})};
}
test('readback links only the explicit item on the person’s own message, preserving reply text',async t=>{
 const ref='About QA-42 (qitem-20261115000000-aaaaaaaa): Checkout\n\nPlease check it.';
 const w=await world(t,[{from:'user',text:ref},{from:'agent',text:ref},{from:'user',text:'We talked about QA-42 before.'}]);
 const r=await w.get();assert.equal(r.messages[0].text,'Please check it.');assert.deepEqual(r.messages[0].about,{item:'qitem-20261115000000-aaaaaaaa',ref:'QA-42',title:'Checkout'});assert.equal(r.messages[1].text,ref);assert.equal(r.messages[1].about,undefined);assert.equal(r.messages[2].about,undefined);
});
test('a send keeps the existing conversation and includes the complete item reference',async t=>{
 const w=await world(t);const r=await w.send({text:'Please check it.',about:{item:'qitem-20261115000000-aaaaaaaa',ref:'QA-42',title:'Checkout'}});assert.equal(r.status,200);assert.equal(w.writes.length,1);assert.equal(w.writes[0].conversation,'same-conversation');assert.equal(w.writes[0].text,'About QA-42 (qitem-20261115000000-aaaaaaaa): Checkout\n\nPlease check it.');
});
test('SDK proxy forwards from an allowlist: never a cookie or a client identity header',async t=>{
 const seen=[];const backend=http.createServer((req,res)=>{seen.push(req.headers);res.writeHead(200,{'content-type':'text/html'});res.end('ok')});await new Promise(r=>backend.listen(0,'127.0.0.1',r));t.after(()=>backend.close());
 const cfg={port:0,sdkRuntime:'http://127.0.0.1:'+backend.address().port,owner:{name:'QA'},roots:{},apps:[{id:'files',name:'Files',frame:'/surfaces/files.html'}],origins:[]};
 const h=await createHost(cfg,{});const host=http.createServer(h);await new Promise(r=>host.listen(0,'127.0.0.1',r));cfg.port=host.address().port;t.after(()=>host.close());
 const origin='http://127.0.0.1:'+cfg.port;
 for(const token of [null,'forged']){
  const r=await fetch(origin+'/surfaces/files.html',{headers:{Origin:origin,'x-openrig-conversation':'opaque-read-binding','x-openrig-identity':'{"owner":true}',cookie:'edge-cookie=1; private-cookie=not-for-sdk',...(token?{'x-forwarded-email':token}:{})}});
  assert.equal(r.status,200,String(token));const got=seen.at(-1);
  assert.equal(got.cookie,undefined,'no cookie is ever forwarded');assert.equal(got['x-openrig-identity'],undefined,'no client x-openrig identity');
  assert.equal(got['x-openrig-conversation'],'opaque-read-binding');assert.equal(got.origin,origin);
  assert.equal(got['x-forwarded-email'],undefined,'an identity header a client sends is never passed on');
 }
});

test('messages longer than the provider limit are refused whole, including an About reference, without sending a truncated ask',async t=>{const w=await world(t);for(const b of [{text:'x'.repeat(4001)},{text:'x'.repeat(3990),about:{item:'qitem-20261115000000-aaaaaaaa',ref:'QA-42'}}])assert.equal((await w.send(b)).status,400);assert.equal(w.writes.length,0);assert.equal((await w.send({text:'x'.repeat(4000)})).status,200);assert.equal(w.writes[0].text.length,4000)});

test('an available process is Running rather than guessed Working; an unknown source status stays Unknown',async t=>{for(const [source,want]of [['running','running'],['idle','idle'],['waiting','waiting'],['unrecognized','unknown']]){const w=await world(t,[],source);const r=await w.roster();assert.equal(r.agents[0].state,want)}});
