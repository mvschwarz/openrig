import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createHash} from 'node:crypto';
import {createHost} from '../server/host.mjs';
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const cursor=(g,n=1)=>createHash('sha256').update(JSON.stringify([g,n])).digest('hex');
const reply=text=>[200,{messages:[{from:'agent',text}]}];
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return{promise,resolve};};
async function until(fn){const end=performance.now()+1200;while(!fn()){assert(performance.now()<end,'fixture read must actually start');await delay(5);}}
async function fixture(t){
 const state={clock:100000,g:'g1',key:'lead',binding:'c1',visible:true,calls:[],meta:0,gates:[],fn:()=>reply('fresh'),rosterCalls:0};
 const cfg={port:0,origins:[],daemon:'http://fixture.invalid',workspace:'Slow read control',lead:'lead@team',owner:{name:'Fixture'},writes:false,roots:{},apps:[],appsRoot:null,dataDir:null};
 const host=await createHost(cfg,{now:()=>state.clock,fetchImpl:async input=>{if(new URL(input).pathname.includes('/generation-record')){state.meta++;if(state.metaHold)await state.metaHold.promise;return state.metaFail?new Response("{}",{status:503}):new Response(JSON.stringify({generationId:state.g,totalBytes:1}));}return new Response('[]');},boxChat:{handle:async(req,verb)=>{
  if(verb==='roster'){state.rosterCalls++;if(state.rosterFail)return state.rosterFail;return[200,{groups:[{agents:state.visible?[{key:state.key,seat:'lead@team',runtime:'claude-code',logicalId:'work.lead',available:true,conversation:state.binding,state:'running'}]:[]}]}];}
  state.calls.push({key:verb,binding:req.headers['x-openrig-conversation'],g:state.g});return state.fn(req,verb);
 }}});
 const server=http.createServer(host);await new Promise(r=>server.listen(0,'127.0.0.1',r));cfg.port=server.address().port;const origin='http://127.0.0.1:'+cfg.port;
 t.after(()=>{for(const g of state.gates)g.resolve(reply('released fixture'));host.close?.();server.closeAllConnections();server.close();});
 state.get=async(had='')=>{const start=performance.now();const res=await fetch(origin+'/api/studio/agents/latest?ids=lead%40team&c='+had);const a=(await res.json()).agents[0];return{chat:a.chat,gone:a.gone,ms:performance.now()-start};};
 state.origin=origin;
 state.gate=()=>{const g=deferred();state.gates.push(g);return g;};
 state.refreshRoster=async()=>{state.clock+=6000;await fetch(origin+'/api/studio/agents');const end=performance.now()+1200;for(;;){const r=await(await fetch(origin+'/api/studio/agents')).json();if(!r.why&&(state.visible?r.agents[0]?.key===state.key:r.agents.length===0))return;assert(performance.now()<end,'fixture roster refresh must finish');await delay(5);}};
 return state;
}
test('slow read: joining an older flight uses its original cursor, then reads the newer record',async t=>{
 const s=await fixture(t),old=s.gate();s.fn=()=>old.promise;
 const first=await s.get();assert.equal(first.chat.unavailable,'unreadable');assert(first.ms<2100);
 s.g='g2';const joined=s.get();await until(()=>s.meta>=2);old.resolve(reply('old body'));
 const second=await joined;assert.equal(s.calls.length,1,'join must not duplicate the bound read');assert.equal(second.chat.cursor,cursor('g1'));assert.equal(second.chat.messages[0].text,'old body');
 s.fn=()=>reply('new body');const next=await s.get(second.chat.cursor);assert.equal(next.chat.messages[0].text,'new body');assert.equal(next.chat.cursor,cursor('g2'));assert.equal(s.calls.length,2);
});
test('slow read: two overlapping requests share one flight',async t=>{
 const s=await fixture(t),gate=s.gate();s.fn=()=>gate.promise;
 const a=s.get();await until(()=>s.calls.length===1);const b=s.get();await until(()=>s.meta>=2);gate.resolve(reply('shared body'));
 const both=await Promise.all([a,b]);assert.equal(s.calls.length,1);assert(both.every(x=>x.chat.messages[0].text==='shared body'));
});
test('slow read: a removed binding that reappears cannot overlap or reuse its invalidated pending read',async t=>{
 const s=await fixture(t),old=s.gate();s.fn=()=>old.promise;assert.equal((await s.get()).chat.unavailable,'unreadable');
 s.visible=false;await s.refreshRoster();assert.equal((await s.get()).gone,true);
 s.visible=true;await s.refreshRoster();assert.equal((await s.get()).chat.unavailable,'unreadable');assert.equal(s.calls.length,1);
 old.resolve(reply('invalidated body'));await delay(15);s.fn=()=>reply('fresh after return');assert.equal((await s.get()).chat.messages[0].text,'fresh after return');assert.equal(s.calls.length,2);
});
test('slow read: a completed result cannot cross a recorded conversation/key change',async t=>{
 const s=await fixture(t),old=s.gate();s.fn=()=>old.promise;
 assert.equal((await s.get()).chat.unavailable,'unreadable');old.resolve(reply('old binding'));await delay(15);
 s.key='replacement';s.binding='c2';s.g='g2';s.fn=()=>reply('new binding');await s.refreshRoster();
 const r=await s.get();assert.equal(r.chat.messages[0].text,'new binding');assert.equal(s.calls.length,2);assert.equal(s.calls[1].binding,'c2');
});
test('slow read: changing binding during a flight starts the new binding without deleting its flight',async t=>{
 const s=await fixture(t),a=s.gate(),b=s.gate();s.fn=(_req,key)=>key==='lead'?a.promise:b.promise;
 const old=s.get();await until(()=>s.calls.length===1);
 s.key='replacement';s.binding='c2';s.g='g2';await s.refreshRoster();const fresh=s.get();await until(()=>s.calls.some(x=>x.key==='replacement'));
 a.resolve(reply('old binding'));await old;const join=s.get();await until(()=>s.meta>=3);assert.equal(s.calls.filter(x=>x.key==='replacement').length,1);
 b.resolve(reply('new binding'));const results=await Promise.all([fresh,join]);assert(results.every(x=>x.chat.messages[0].text==='new binding'));assert.equal(s.calls.filter(x=>x.key==='replacement').length,1);
});
for(const [name,result] of [['409',[409,{reason:'Invented identity refusal'}]],['failed200',[200,{why:'Invented failure',messages:[]}]],['partial',[200,{partial:true,messages:[]}]],['malformed',[200,{messages:'not an array'}]]]){
 test('slow read: late '+name+' is not retained as a successful Chat',async t=>{
  const s=await fixture(t),gate=s.gate();s.fn=()=>gate.promise;assert.equal((await s.get()).chat.unavailable,'unreadable');gate.resolve(result);await delay(15);s.fn=()=>reply('recovered');
  const r=await s.get();assert.equal(r.chat.messages[0].text,'recovered');assert.equal(s.calls.length,2);
 });
}
test('slow read: a completed result expires after 60 seconds and a fresh read replaces it',async t=>{
 const s=await fixture(t),gate=s.gate();s.fn=()=>gate.promise;assert.equal((await s.get()).chat.unavailable,'unreadable');gate.resolve(reply('expired body'));await delay(15);
 s.clock+=60001;s.fn=()=>reply('fresh after expiry');const r=await s.get();assert.equal(r.chat.messages[0].text,'fresh after expiry');assert.equal(s.calls.length,2);
});
test('slow read: ten-second host bound discards success without overlapping a still-pending SDK call',async t=>{
 const s=await fixture(t),gate=s.gate();s.fn=()=>gate.promise;const start=performance.now();assert.equal((await s.get()).chat.unavailable,'unreadable');
 await delay(Math.max(0,10100-(performance.now()-start)));s.fn=()=>reply('new bounded attempt');
 assert.equal((await s.get()).chat.unavailable,'unreadable');assert.equal(s.calls.length,1,'expired but still-pending SDK call must not overlap');
 gate.resolve(reply('too late'));await delay(15);const r=await s.get();assert.equal(r.chat.messages[0].text,'new bounded attempt');assert.equal(s.calls.length,2);
});

// A completed read is shared by every lagging view, never single-consumer.
test('slow read: a completion another view received stays usable for a view whose batch already ended',async t=>{
 const s=await fixture(t),gate=s.gate();s.fn=()=>gate.promise;
 assert.equal((await s.get()).chat.unavailable,'unreadable');
 const b=s.get();await until(()=>s.meta>=2);gate.resolve(reply('shared late body'));assert.equal((await b).chat.messages[0].text,'shared late body');
 s.g='g2';const a=await s.get();assert.equal(a.chat.messages[0].text,'shared late body');assert.equal(a.chat.cursor,cursor('g1'));assert.equal(s.calls.length,1);
 s.fn=()=>reply('newer body');const next=await s.get(a.chat.cursor);assert.equal(next.chat.messages[0].text,'newer body');assert.equal(next.chat.cursor,cursor('g2'));assert.equal(s.calls.length,2);
});
test('slow read: the last completed read stays usable while a newer read is pending',async t=>{
 const s=await fixture(t);s.fn=()=>reply('first body');
 const a=await s.get();assert.equal(a.chat.messages[0].text,'first body');
 s.g='g2';const gate=s.gate();s.fn=()=>gate.promise;
 assert.equal((await s.get(a.chat.cursor)).chat.unavailable,'unreadable');assert.equal(s.calls.length,2);
 const b=await s.get();assert.equal(b.chat.messages[0].text,'first body');assert.equal(b.chat.cursor,cursor('g1'));assert.equal(s.calls.length,2,'serving the kept read starts nothing');
 gate.resolve(reply('second body'));await delay(15);
 const b2=await s.get(b.chat.cursor);assert.equal(b2.chat.messages[0].text,'second body');assert.equal(b2.chat.cursor,cursor('g2'));assert.equal(s.calls.length,2);
});
// A complete roster that no longer lists a binding drops its kept read, even with no wall read while it's away.
test('slow read: a roster-only removal and return drops a completed kept read',async t=>{
 const s=await fixture(t),gate=s.gate();s.fn=()=>gate.promise;assert.equal((await s.get()).chat.unavailable,'unreadable');
 gate.resolve(reply('pre-removal body'));await delay(15);
 s.visible=false;await s.refreshRoster();s.visible=true;s.g='g2';await s.refreshRoster();
 s.fn=()=>reply('after return');const r=await s.get();assert.equal(r.chat.messages[0].text,'after return');assert.equal(r.chat.cursor,cursor('g2'));assert.equal(s.calls.length,2);
});
test('slow read: a roster-only removal and return keeps a pending read owned but never serves it',async t=>{
 const s=await fixture(t),gate=s.gate();s.fn=()=>gate.promise;assert.equal((await s.get()).chat.unavailable,'unreadable');
 s.visible=false;await s.refreshRoster();s.visible=true;s.g='g2';await s.refreshRoster();
 assert.equal((await s.get()).chat.unavailable,'unreadable');assert.equal(s.calls.length,1,'no overlap with the invalidated pending call');
 gate.resolve(reply('pre-removal body'));await delay(15);
 s.fn=()=>reply('after return');const r=await s.get();assert.equal(r.chat.messages[0].text,'after return');assert.equal(s.calls.length,2);
});
test('slow read: a failed or partial roster read is not a removal',async t=>{
 const s=await fixture(t),gate=s.gate();s.fn=()=>gate.promise;assert.equal((await s.get()).chat.unavailable,'unreadable');
 gate.resolve(reply('kept body'));await delay(15);
 for(const fail of [[200,{partial:true,groups:[]}],[503,{reason:'Invented roster failure'}]]){s.rosterFail=fail;s.clock+=6000;const before=s.rosterCalls;await fetch(s.origin+'/api/studio/agents');await until(()=>s.rosterCalls>before);await delay(15);}
 s.rosterFail=null;s.g='g2';await s.refreshRoster();const r=await s.get();assert.equal(r.chat.messages[0].text,'kept body');assert.equal(r.chat.cursor,cursor('g1'));assert.equal(s.calls.length,1);
});

test('slow read: a fresh prior snapshot survives a newer timed-out call and its eventual settlement',async t=>{
 const s=await fixture(t);s.fn=()=>reply('prior body');const first=await s.get();
 s.g='g2';const gate=s.gate();s.fn=()=>gate.promise;const start=performance.now();assert.equal((await s.get(first.chat.cursor)).chat.unavailable,'unreadable');
 await delay(Math.max(0,10100-(performance.now()-start)));
 const lag=await s.get();assert.equal(lag.chat.messages[0].text,'prior body');assert.equal(lag.chat.cursor,first.chat.cursor);assert.equal(s.calls.length,2);
 gate.resolve(reply('expired new body'));await delay(15);
 assert.equal((await s.get()).chat.messages[0].text,'prior body');assert.equal(s.calls.length,2);
 s.fn=()=>reply('new retry body');const retried=await s.get(first.chat.cursor);assert.equal(retried.chat.messages[0].text,'new retry body');assert.equal(s.calls.length,3);
});
test('slow read: metadata-unavailable snapshots are shared, acknowledged and superseded by a newer read',async t=>{
 const s=await fixture(t);s.metaFail=true;const gate=s.gate();s.fn=()=>gate.promise;
 assert.equal((await s.get()).chat.unavailable,'unreadable');gate.resolve(reply('first body'));await delay(15);
 const a=await s.get(),b=await s.get();assert.match(a.chat.cursor,/^[a-f0-9]{64}$/);assert.equal(b.chat.cursor,a.chat.cursor);assert.equal(s.calls.length,1);
 const next=s.gate();s.fn=()=>next.promise;const current=s.get(a.chat.cursor);await until(()=>s.calls.length===2);
 const lag=await s.get();assert.equal(lag.chat.messages[0].text,'first body');assert.equal(lag.chat.cursor,a.chat.cursor);assert.equal(s.calls.length,2);
 next.resolve(reply('second body'));const r=await current;assert.equal(r.chat.messages[0].text,'second body');assert.notEqual(r.chat.cursor,a.chat.cursor);
 assert.equal((await s.get(a.chat.cursor)).chat.messages[0].text,'second body');assert.equal(s.calls.length,2);
});

// A row read under a binding the CURRENT complete roster no longer lists carries
// no chat from it, whatever interleaving produced it (here: the roster changes while the row's record check is still waiting).
for(const [name,change] of [['changed',s=>{s.key='replacement';s.binding='c2';}],['removed',s=>{s.visible=false;}],['removed and returned identically',async s=>{s.visible=false;await s.refreshRoster();s.visible=true;}]]){
 test('slow read: a binding '+name+' by a complete roster during a read never reaches that response',async t=>{
  const s=await fixture(t);await s.get();s.fn=()=>reply('pre-change body');s.g='g2';
  s.metaHold=deferred();const pending=s.get(cursor('g1'));await until(()=>s.meta>=2);
  await change(s);await s.refreshRoster();s.metaHold.resolve();s.metaHold=null;
  const r=await pending;assert.equal(r.chat.messages,null);assert.equal(r.chat.changed,false);assert.equal(r.chat.why,"This agent's conversation changed. Checking again.");
 });
}

// A read started during a binding's absence carries that absence; after an identical return it
// is never served to a new row.
test('slow read: a read started while its binding was absent is not served after an identical return',async t=>{
 const s=await fixture(t);await s.get();s.g='g2';s.fn=()=>reply('absence body');
 s.metaHold=deferred();const pending=s.get(cursor('g1'));await until(()=>s.meta>=2);
 s.visible=false;await s.refreshRoster();s.metaHold.resolve();s.metaHold=null;
 assert.equal((await pending).chat.messages,null);await delay(15);
 s.visible=true;await s.refreshRoster();s.fn=()=>reply('fresh after return');const calls=s.calls.length;
 const r=await s.get();assert.equal(r.chat.messages[0].text,'fresh after return');assert.equal(s.calls.length,calls+1);
});

test('slow read: a new row cannot join and serve a pending read created during authority absence',async t=>{
 const s=await fixture(t);await s.get();s.g='g2';const old=s.gate();s.fn=()=>old.promise;
 s.metaHold=deferred();const first=s.get(cursor('g1'));await until(()=>s.meta>=2);
 s.visible=false;await s.refreshRoster();s.metaHold.resolve();s.metaHold=null;await until(()=>s.calls.length===2);
 s.visible=true;await s.refreshRoster();const joining=s.get();await until(()=>s.meta>=3);
 old.resolve(reply('created during absence'));const r=await Promise.all([first,joining]);assert(r.every(x=>x.chat.messages===null));
 s.fn=()=>reply('current incarnation');assert.equal((await s.get()).chat.messages[0].text,'current incarnation');
});
