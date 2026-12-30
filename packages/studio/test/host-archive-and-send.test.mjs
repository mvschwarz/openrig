// Independent HTTP/lifecycle regressions for the host's archive and send routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHost} from '../server/host.mjs';
async function world(t,extra={},opts={}){
 const cfg={port:0,daemon:'http://127.0.0.1:1',owner:{name:'QA person'},lead:'lead@qa',customer:'owner@qa',writes:true,origins:[],roots:{},apps:[],...extra};
 const h=await createHost(cfg,opts);const server=http.createServer(h);server.on('upgrade',h.upgrade);await new Promise(r=>server.listen(0,'127.0.0.1',r));cfg.port=server.address().port;t.after(()=>server.close());const origin='http://127.0.0.1:'+cfg.port;
 return {h,cfg,origin,get:(p,init={})=>fetch(origin+p,{...init,headers:{...(init.method?{Origin:origin,'Content-Type':'application/json'}:{}),...init.headers}})};
}
function dir(t){const p=fs.mkdtempSync(path.join(os.tmpdir(),'sui-v36-'));t.after(()=>fs.rmSync(p,{recursive:true,force:true}));return p;}
test('a mounted place wins over an installed SDK and receives only the host-resolved principal',async t=>{
 let proxied=0;const sdk=http.createServer((q,r)=>{proxied++;r.writeHead(200,{'Content-Type':'application/json'});r.end('{"from":"SDK"}')});await new Promise(r=>sdk.listen(0,'127.0.0.1',r));t.after(()=>sdk.close());
 const w=await world(t,{sdkRuntime:'http://127.0.0.1:'+sdk.address().port,person:'human-from-config'},{places:{needs:async(req,res,x)=>{x.json(200,{from:'place',person:x.viewer.entityId});return true}}});
 const r=await(await w.get('/api/places/needs/read?person=forged')).json();assert.deepEqual(r,{from:'place',person:'human-from-config',});assert.equal(proxied,0);
});
test('Restore overrides a legacy config archive seed and survives restart without changing unrelated metadata',async t=>{
 const dataDir=dir(t),apps=[{id:'old-app',name:'An installed app',archived:true}];let w=await world(t,{dataDir,apps});assert.equal((await(await w.get('/api/studio/apps')).json()).apps[0].archived,true);
 assert.equal((await w.get('/api/studio/apps/old-app/restore',{method:'POST',body:'{}'})).status,200);assert.equal((await(await w.get('/api/studio/apps')).json()).apps[0].archived,false);
 let doc=JSON.parse(fs.readFileSync(path.join(dataDir,'apps.json')));doc.unrelated={retained:42};fs.writeFileSync(path.join(dataDir,'apps.json'),JSON.stringify(doc));w=await world(t,{dataDir,apps});assert.equal((await(await w.get('/api/studio/apps')).json()).apps[0].archived,false);assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir,'apps.json'))).unrelated,{retained:42});
});
test('a broken archive read is unknown with a reason, never a fabricated empty archive',async t=>{
 const dataDir=dir(t);fs.writeFileSync(path.join(dataDir,'apps.json'),'{broken');const w=await world(t,{dataDir,apps:[{id:'calc',name:'Calculator'}]});const r=await(await w.get('/api/studio/apps')).json();assert.equal(r.archive?.state,'unknown');assert.ok(r.archive.why);assert.equal(r.apps[0].archived,null);assert.equal(fs.readFileSync(path.join(dataDir,'apps.json'),'utf8'),'{broken');
});
test('an uncertain network send answer is not converted to a definite refusal',async t=>{const w=await world(t,{}, {network:{send:async()=>{throw Error('answer lost after fixture write')},agents:async()=>({agents:[]})}});const r=await(await w.get('/api/studio/network/agent-one/requests',{method:'POST',body:'{"text":"One ask"}'})).json();assert.equal(r.unknown,true);assert.notEqual(r.ok,false);});

test('an incomplete network send answer is unknown, while an explicit refusal stays refused',async t=>{let answer={ok:true};const w=await world(t,{}, {network:{send:async()=>answer}});const send=async()=>await(await w.get('/api/studio/network/agent-one/requests',{method:'POST',body:'{"text":"One ask"}'})).json();assert.equal((await send()).unknown,true);answer={ok:false,why:'Stopped before sending.'};assert.deepEqual(await send(),answer);});
test('a first archive write keeps other legacy seeds, and a valid file is authoritative',async t=>{const dataDir=dir(t);const apps=[{id:'a',name:'A',archived:true},{id:'b',name:'B',archived:true}];const w=await world(t,{dataDir,apps});await w.get('/api/studio/apps/a/restore',{method:'POST',body:'{}'});assert.deepEqual((await(await w.get('/api/studio/apps')).json()).apps.map(a=>a.archived),[false,true]);});

test('the Host allowlist also covers the app page, place reloads and static assets',async t=>{const w=await world(t);const raw=p=>new Promise((resolve,reject)=>{const q=http.request(w.origin+p,{headers:{Host:'not-this-studio.example'}},r=>{r.resume();resolve(r.statusCode)});q.on('error',reject);q.end()});for(const p of ['/','/agents/lead%40qa','/shell/app.mjs'])assert.equal(await raw(p),403,p);});
