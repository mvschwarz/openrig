import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createHost} from '../server/host.mjs';
const cfg={port:0,daemon:'http://fixture.invalid',bearer:'',terminalBearer:'',workspace:'Batch budget',lead:null,customer:null,owner:{name:'Fixture'},writes:false,appsRoot:null,roots:{},origins:[],dataDir:null};
const agents=['fast','slow'].map(n=>({key:n,seat:n+'@team',runtime:'codex',logicalId:'work.'+n,available:true,conversation:'c-'+n,state:'running'}));
test('latest shares one complete deadline across metadata and Chat; healthy data is returned despite an ignored abort',async t=>{
 let phase='metadata',slowCalls=0;const releases=[];
 const block=()=>new Promise(r=>releases.push(r));
 const chat={handle:async(_req,verb)=>{if(verb==='roster')return[200,{groups:[{agents}]}];if(verb==='slow'){slowCalls++;await block();}return[200,{messages:[{from:'agent',text:'Healthy reply'}]}];}};
 const fetchImpl=async input=>{const p=new URL(input).pathname;if(p.includes('/generation-record')){if(p.includes('slow')&&phase==='metadata')await block();return new Response(JSON.stringify({generationId:'g',totalBytes:100}));}return new Response('[]');};
 const localCfg={...cfg};const host=await createHost(localCfg,{boxChat:chat,fetchImpl});const server=http.createServer(host);await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>{for(const r of releases)r();host.close?.();server.closeAllConnections();server.close();});
 localCfg.port=server.address().port;const url='http://127.0.0.1:'+localCfg.port;assert.equal((await fetch(url+'/api/studio/agents')).status,200);
 // The slow seat's Chat read waits until the test releases it, so the first batch can't win it in the moments a
 // timer that fires early leaves (under load, timers fire early against performance.now).
 // When every metadata read is slow: a metadata timeout never waits a second Chat budget, but it STARTS the one bound read
 // behind the batch, and the next batch answers from it. (It used to start none, so with every metadata read that slow a tile was never read.)
 phase='metadata';let start=performance.now();let r=await(await fetch(url+'/api/studio/agents/latest?ids=fast%40team,slow%40team')).json();
 assert(performance.now()-start<2100,'one batch budget');assert.equal(r.agents[0].chat.messages[0].text,'Healthy reply');assert.equal(r.agents[1].chat.unavailable,'unreadable');
 assert.equal(slowCalls,1,'the bound read started behind the batch, not waited for');for(const x of releases.splice(0))x();
 await new Promise(x=>setTimeout(x,50));phase='chat';start=performance.now();r=await(await fetch(url+'/api/studio/agents/latest?ids=fast%40team,slow%40team')).json();
 assert(performance.now()-start<2100);assert.equal(r.agents[0].chat.messages[0].text,'Healthy reply');
 assert.equal(r.agents[1].chat.messages?.[0]?.text,'Healthy reply','answered from the read started behind the earlier batch');for(const x of releases.splice(0))x();
});
