import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHost} from '../server/host.mjs';
import createNetwork,{STUDIO_CAVEAT} from '../modules/network/server.mjs';
import {readBatch,exchangeMessages,tileMessages as tileMessagesTpl,netStatus,needsSeats,filterAgents} from '../web/places/agents/wall.mjs';
import { toHtml } from './browser/tpl-string.mjs';
const tileMessages=(...a)=>toHtml(tileMessagesTpl(...a));   // The tile rows are a template; read as the HTML lit-html draws

const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const cfg={port:0,daemon:'http://fixture.invalid',bearer:'',terminalBearer:'',workspace:'Recovery test',lead:null,customer:null,owner:{name:'Fixture'},writes:false,appsRoot:null,roots:{},origins:[],dataDir:null,person:'ana'};
async function serve(t,options={}){const c={...cfg};const h=await createHost(c,options);const s=http.createServer(h);await new Promise(r=>s.listen(0,'127.0.0.1',r));c.port=s.address().port;t.after(()=>{h.close?.();s.closeAllConnections();s.close();});return 'http://127.0.0.1:'+c.port;}
const agent=i=>({key:'k-'+i,seat:'agent'+i+'@team',runtime:'codex',logicalId:'work.agent'+i,available:true,conversation:'c-'+i,state:'running'});

test('failed authoritative roster reports unreadable, never gone; a later successful empty roster is a removal',async t=>{
 let failed=false,partial=false,removed=false,clock=Date.now();const chat={handle:async(_q,v)=>v==='roster'?failed?[503,{reason:'Recorded roster failure'}]:[200,{...(partial?{partial:true}:{}),groups:[{agents:removed?[]:[agent(0)]}]}]:[200,{messages:[{from:'agent',text:'Kept reply'}]}]};
 const url=await serve(t,{boxChat:chat,now:()=>clock,fetchImpl:async input=>new Response(JSON.stringify(new URL(input).pathname.includes('generation-record')?{generationId:'g',totalBytes:1}:[]))});
 assert.equal((await(await fetch(url+'/api/studio/agents/latest?ids=agent0%40team')).json()).agents[0].chat.messages[0].text,'Kept reply');
 failed=true;clock+=6000;await fetch(url+'/api/studio/agents');await sleep(10);const cachedFailure=await(await fetch(url+'/api/studio/agents')).json();assert.equal(cachedFailure.why,'Recorded roster failure');assert.equal(cachedFailure.agents.length,1);clock+=11*60_000;const bad=await(await fetch(url+'/api/studio/agents/latest?ids=agent0%40team')).json();assert.equal(bad.roster.why,'Recorded roster failure');assert.equal(bad.agents[0].gone,undefined);assert.equal(bad.agents[0].chat.unavailable,'unreadable');assert.equal(bad.agents[0].chat.messages,null);
 failed=false;partial=true;const incomplete=await(await fetch(url+'/api/studio/agents/latest?ids=agent0%40team')).json();assert(incomplete.roster.why);assert.equal(incomplete.agents[0].gone,undefined);partial=false;removed=true;const good=await(await fetch(url+'/api/studio/agents/latest?ids=agent0%40team')).json();assert.deepEqual(good.agents,[{id:'agent0@team',gone:true}]);
});

test('an open priority tile cannot exclude any of sixteen network IDs over repeated bounded reads',()=>{
 const list=Array.from({length:16},(_,i)=>({id:'net:'+i})),last=new Map(),seen=new Set();
 for(let i=0;i<8;i++){const batch=readBatch(list,8,new Set(['net:0']),new Set(list.map(a=>a.id)),last);assert.equal(batch[0].id,'net:0');assert.equal(batch.length,8);for(const a of batch)seen.add(a.id);}
 assert.equal(seen.size,16);
 const local=Array.from({length:48},(_,i)=>({id:'local:'+i})),localLast=new Map(),localSeen=new Set();
 for(let i=0;i<8;i++)for(const a of readBatch(local,24,new Set(['local:0','local:1']),new Set(local.map(a=>a.id)),localLast))localSeen.add(a.id);
 assert.equal(localSeen.size,48);
});

test('four stalled metadata reads cannot indefinitely exclude healthy fifth and sixth agents in identical requests',async t=>{
 const releases=[],attempts=[],agents=Array.from({length:6},(_,i)=>agent(i));
 const chat={handle:async(_q,v)=>v==='roster'?[200,{groups:[{agents}]}]:[200,{messages:[{from:'agent',text:'Healthy '+v}]}]};
 const fetchImpl=async input=>{const p=new URL(input).pathname;if(p.includes('generation-record')){const i=+decodeURIComponent(p.split('/')[3]).match(/agent(\d+)/)[1];attempts.push(i);if(i<4)await new Promise(r=>releases.push(r));return new Response(JSON.stringify({generationId:'g'+i,totalBytes:1}));}return new Response('[]');};
 const url=await serve(t,{boxChat:chat,fetchImpl});t.after(()=>releases.forEach(r=>r()));const ids=agents.map(a=>encodeURIComponent(a.seat)).join(',');await fetch(url+'/api/studio/agents');const seen=new Set();
 for(let round=0;round<3;round++){const start=performance.now(),r=await(await fetch(url+'/api/studio/agents/latest?ids='+ids)).json();assert(performance.now()-start<2150);for(const a of r.agents)if(a.chat?.messages?.length)seen.add(a.id);}
 assert(attempts.includes(4)&&attempts.includes(5));assert(seen.has('agent4@team')&&seen.has('agent5@team'));
});

test('an answer to an older request reaches the newest six observed lines, and no answer age borrows request creation',()=>{
 const old={id:'old',direction:'sent',state:'pending',text:'Old question',at:'2026-11-18T00:00:00Z'};
 const later=Array.from({length:3},(_,i)=>({id:'later'+i,direction:'sent',state:'done',text:'Later '+i,answer:'Existing '+i,at:`2026-11-18T01:0${i}:00Z`}));
 const before=exchangeMessages([...later].reverse().concat(old));const answered={...old,state:'done',answer:'NEW LATE ANSWER'};const after=exchangeMessages([answered,...later.slice().reverse()],before);
 assert.match(tileMessages({name:'Research'},exchangeMessages([answered,...later.slice().reverse()])),/NEW LATE ANSWER/);assert.match(tileMessages({name:'Research'},after),/NEW LATE ANSWER/);assert.equal(after.at(-1).text,'NEW LATE ANSWER');assert.equal(after.at(-1).at,'');
 assert.equal(exchangeMessages([{...answered,answeredAt:'2026-11-18T03:00:00Z'}, {...later[0],answeredAt:'2026-11-18T02:00:00Z'}]).at(-1).text,'NEW LATE ANSWER','the answer timestamp wins over row update order'); assert.equal(netStatus({name:'Research'},[answered],Date.parse('2026-11-18T02:00:00Z')),'Done');assert.equal(netStatus({name:'Research'},[{...answered,answeredAt:'2026-11-18T01:59:00Z'}],Date.parse('2026-11-18T02:00:00Z')),'Done · 1 min');
});

test('actual network publisher joins recorded seats to opaque IDs without a hub call or raw sessions in the roster',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'wall-join-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const keyFile=path.join(root,'fixture.key');fs.writeFileSync(keyFile,'conn01.cus_AAAAAAAA01.invented-fixture-key-not-an-account-0123456789\n',{mode:0o600});
 const rig='n-cus-aaaaaaaa01',me='studio@'+rig,a='research@'+rig+'@host-1a2b3c4d',b='other@'+rig+'@host-1a2b3c4d';let calls=0,own=[];
 const fetchImpl=async(_u,init)=>{calls++;const q=JSON.parse(init.body);if(!('id'in q))return new Response(null,{status:202});const value=q.method==='initialize'?{protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'fixture'}}:{content:[],structuredContent:{rig:{name:rig},seats:[{session:me},{session:a,label:'Same name'},{session:b,label:'Same name'},{session:'own@'+rig,label:'Own'},{session:'otherstudio@'+rig,caveat:STUDIO_CAVEAT}]}};return new Response(JSON.stringify({jsonrpc:'2.0',id:q.id,result:value}),{headers:{'content-type':'application/json'}});};
 const net=createNetwork({}, {binding:{endpoint:'https://network-mcp.openrig.ai/n/example01/mcp',keyFile,expectNetwork:rig,seat:me},fetchImpl,ownSeats:()=>own,log:()=>{}});
 assert.equal(net.matchSeats([a]).known,false);const roster=await net.agents();assert(roster.agents.every(x=>/^[A-Za-z0-9_-]{22}$/.test(x.id)),'opaque ids');assert.deepEqual(roster.agents.map(x=>x.address),[a,b],'each shows its address');const id=roster.agents[0].id,n=calls;assert.deepEqual(net.matchSeats([a]),{known:true,ids:[id]});assert.equal(calls,n);
 const items=[{layer:'current',from:{kind:'agent',address:a}}],set=needsSeats(items,net.matchSeats([a]).ids),tiles=roster.agents.map(x=>({id:'net:'+x.id}));assert.deepEqual(filterAgents(tiles,'needs',[],set).map(x=>x.id)[0],'net:'+id);assert.deepEqual(filterAgents(tiles,'needs',[],set).filter(x=>set.has(x.id)).map(x=>x.id),['net:'+id]);/* 'Needs me first' sorts, it no longer hides the rest */assert.deepEqual(filterAgents(tiles,'follow',[],new Set(),new Set(['net:'+id])).map(x=>x.id),['net:'+id]);
 own=[a];assert.deepEqual(net.matchSeats([a]).ids,[]);assert.deepEqual(net.matchSeats([me,'otherstudio@'+rig,'foreign@another-network']).ids,[]);
 const invalid=createNetwork({}, {binding:null,log:()=>{}});assert.equal(invalid.matchSeats([a]).known,false);
});
