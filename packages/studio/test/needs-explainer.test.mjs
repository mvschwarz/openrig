// Needs you's path on the card (the server's bounded walk of the queue's own record), the owner's thread, focus while deciding
// and the session summary. Invented daemon and page context.
import test, { beforeEach, afterEach } from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {handle as needsHost,_resetPathCache} from '../server/places/needs.mjs';import {_closeStores,_resetAgents} from '../server/places/lib/context.mjs';
import needs, { ownerOf, askeeOf, threadOf, sessionWords, WITHDRAW, RESUMED_WORDS } from '../web/places/needs/index.mjs';
import { fakeEl } from './browser/tpl-string.mjs';

const dirs=[];
let saved;
beforeEach(()=>{_resetPathCache();saved={document:globalThis.document,location:globalThis.location,CSS:globalThis.CSS};
  globalThis.document={querySelector:()=>({})};globalThis.location={pathname:'/needs',search:''};globalThis.CSS={escape:(s)=>s};});
afterEach(()=>{_closeStores();_resetAgents();for(const d of dirs.splice(0))fs.rmSync(d,{recursive:true,force:true});
  for(const [k,v] of Object.entries(saved)) if(v===undefined) delete globalThis[k]; else globalThis[k]=v;});

const ASK='qitem-20261123050000-aaaaaaaa',PARK='qitem-20261123040000-bbbbbbbb',OLD='qitem-20261123030000-cccccccc';
const DIRECT='qitem-20261123050001-dddddddd',HELP='qitem-20261123030001-eeeeeeee',PLAIN='qitem-20261123050002-ffffffff',GONE='qitem-20261123020000-99999999';
const row=(id,x)=>({qitemId:id,summary:`Row ${id.slice(-4)}`,state:'pending',tags:[],tsUpdated:'2026-11-23T05:00:00Z',...x});
function fake(){
  const rows=new Map([
    // The payments lead parked its own row (PARK) on an ask to Maya (ASK). PARK came from the builder's row (OLD), already done.
    [ASK,row(ASK,{destinationSession:'maya@external',sourceSession:'lead@team',humanIntent:'decision',decisionRevision:'r1'})],
    [PARK,row(PARK,{destinationSession:'lead@team',sourceSession:'builder@team',state:'blocked',chainOfRecord:[OLD]})],
    [OLD,row(OLD,{destinationSession:'builder@team',sourceSession:'maya@external',state:'done'})],
    // An ask handed straight to Maya, whose own record names the support row before it; and a GONE ancestor no one can read.
    [DIRECT,row(DIRECT,{destinationSession:'maya@external',sourceSession:'lead@team',humanIntent:'decision',decisionRevision:'r1',handedOffFrom:HELP})],
    [HELP,row(HELP,{destinationSession:'support@team',sourceSession:'lead@team',state:'handed-off'})],
    [PLAIN,row(PLAIN,{destinationSession:'maya@external',sourceSession:'lead@team',humanIntent:'decision',decisionRevision:'r1',chainOfRecord:[GONE]})]]);
  const reads=[];
  const d=async(p)=>{const u=new URL(p,'http://d');
    if(u.pathname==='/api/team-operations/capabilities')return{status:200,body:{capabilities:{'needs-me.read':'supported'}}};
    if(u.pathname==='/api/attention')return{status:200,body:{readAt:'x',perspective:{basis:'chosen-here'},sources:[{source:'queue',state:'available'}],items:[
      {id:`queue:${ASK}`,kind:'action',asker:'lead@team',revision:'r1',about:[ASK,PARK]},
      {id:`queue:${DIRECT}`,kind:'action',asker:'lead@team',revision:'r1'},
      {id:`queue:${PLAIN}`,kind:'action',asker:'lead@team',revision:'r1'}]}};
    if(u.pathname==='/api/queue/list')return{status:200,body:[...rows.values()].filter((r)=>r.destinationSession==='maya@external')};
    const m=u.pathname.match(/^\/api\/queue\/([^/]+)$/);if(m){reads.push(decodeURIComponent(m[1]));const r=rows.get(decodeURIComponent(m[1]));return r?{status:200,body:r}:{status:404,body:null};}
    return{status:404,body:null};};
  return{d,reads};
}
async function items(d){
  const x=fs.mkdtempSync(path.join(os.tmpdir(),'needs-explainer-'));dirs.push(x);
  let body;await needsHost({method:'GET',url:'http://x/api/places/needs/items'},{},{path:'items',viewer:{owner:true,entityId:'maya'},daemon:d,
    cfg:{daemon:`http://f-${path.basename(x)}`,dataDir:path.join(x,'data'),daemonId:'d-explainer',roots:{work:x}},json:(_r,_s,b)=>{body=b;return true;}});
  return body;
}

test('the path comes from the queue\'s own record: the parked row, its chain, then the asker; the person and repeats dropped',async()=>{
  const {d,reads}=fake();const b=await items(d);
  const by=(id)=>b.items.find((i)=>i.id===id);
  assert.deepEqual(by(ASK).path.through.map((w)=>w.address),['builder@team','lead@team'],'builder → payments lead; Maya, who started it, is never on her own path');
  assert.equal(by(ASK).path.settled,1,'the builder\'s row is done: settled below her');
  assert.deepEqual(by(DIRECT).path.through.map((w)=>w.address),['support@team','lead@team'],'handedOffFrom counts as the record when the chain is empty');
  assert.equal(by(DIRECT).path.settled,0,'handed on is passed along, not settled');
  assert.equal(by(PLAIN).path,null,'an unreadable ancestor ends the walk; one seat is no line (the card already says who asked)');
  const again=reads.length;await items(d);
  assert.ok(reads.filter((id)=>id===OLD).length===1&&reads.length>again,'a closed row is read once and kept; open rows are read again');
});

test('helpers: the owner is the agent holding the item (as Ask always chose), and the thread is this item\'s questions and the agent\'s answers after them',()=>{
  const lead={kind:'agent',name:'lead',address:'lead@team'},impl={kind:'agent',name:'impl',address:'impl@team'};
  assert.equal(ownerOf({assignee:{kind:'you'},asker:lead}),lead);
  assert.equal(ownerOf({assignee:impl,asker:lead}),impl,'a parked row: the agent whose row waits');
  assert.equal(ownerOf({assignee:{kind:'you'},from:{kind:'person',name:'Sam'}}),null,'no agent: no inline thread');
  const m=[{from:'agent',text:'earlier'},{from:'me',text:'Other?',about:{item:'q2'}},{from:'me',text:'Is US$200 safe?',about:{item:'q1'}},
    {from:'other',text:'notice'},{from:'agent',text:'Fraud checks pass up to US$250.'},{from:'me',text:'unrelated'}];
  assert.deepEqual(threadOf(m,'q1').map((x)=>x.text),['Is US$200 safe?','Fraud checks pass up to US$250.']);
  assert.deepEqual(threadOf(m,'q9'),[],'never asked: an empty thread, not the whole conversation');
});

test('words: N decisions · M minutes · 0 waiting on you, only after a decision here',()=>{
  assert.equal(sessionWords({start:0,decided:[],last:null}),null);
  assert.equal(sessionWords({start:0,decided:['a'],last:20_000}),'1 decision · 1 minute · 0 waiting on you');
  assert.equal(sessionWords({start:0,decided:['a','b','c','d','e','f'],last:4*60_000}),'6 decisions · 4 minutes · 0 waiting on you');
});

const q1={id:'q1',question:'Approve?',options:[{id:'yes',label:'Yes'},{id:'no',label:'No'}]};
const itemOf=(id,extra={})=>({id,title:`Plan ${id}`,revision:'dr-1',layer:'current',open:true,assignee:{kind:'you',address:'maya@external'},
  asker:{kind:'agent',name:'lead',address:'lead@team'},reference:{ref:'GEN-0001'},ask:{intent:'decision',questions:[q1],answers:null},...extra});
const body=(items,x={})=>({known:true,viewKey:'v-explainer',items,counts:{current:items.length},workstreams:[],unregistered:[],none:items.length,canWrite:true,canAnswer:true,...x});
const draw=async(items,r={},{store=null,x={},has=()=>true,agents=null,lead}={})=>{
  const kept=new Map(Object.entries(store??{}));
  const e=fakeEl({innerHTML:'',contains:()=>true,querySelector:()=>null,addEventListener(){}});
  const ac=new AbortController();
  await needs.main(e,{layer:'current',stream:'all',...r},{api:async(p)=>p==='/api/studio/agents'?agents:body(items,x),href:()=>'/needs',badge(){},go(){},has,lead,
    store:{get:(k,dflt=null)=>kept.has(k)?kept.get(k):dflt,set:(k,v)=>kept.set(k,v)}},ac.signal);
  await new Promise((res)=>setTimeout(res,0));   // the roster read lands after the first draw
  ac.abort();
  return {html:e.innerHTML,kept};
};

test('on the page, an open card dims the rest (visual only), shows its path, and Ask stays inside the card',async()=>{
  const path={through:[{kind:'agent',name:'builder',address:'builder@team'},{kind:'unknown',address:'lead@team'}],settled:2};
  const {html}=await draw([itemOf('a',{path}),itemOf('b')],{open:'a'});
  assert.match(html,/class="feed focus"/);
  assert.match(html,/Came up through builder → lead · 2 already settled below you/);
  assert.match(html,/data-tstart="a"[^>]*>Ask lead</,'the owner is asked here, not in another tab (the owner\'s name, no "about this")');
  assert.doesNotMatch(html,/data-ask="a"/);
  const closed=(await draw([itemOf('a',{path}),itemOf('b')])).html;
  assert.doesNotMatch(closed,/feed focus/,'nothing open: nothing dimmed');
  assert.match(closed,/Came up through builder → lead</,'a closed card says the path without the count');
  assert.doesNotMatch(closed,/already settled/);
  // A Studio-in-Core desk has no network module but does serve conversations, so the thread is
  // offered there too; Ask checks the conversation on click and opens the card's note only where it can't be read.
  const desk=(await draw([itemOf('a')],{open:'a'},{has:(k)=>k!=='network'})).html;
  assert.match(desk,/data-tstart="a"/,'a desk without the network module still offers the thread');
});

test('on the page, the session line when nothing waits, never over a failed or partial read',async()=>{
  const s={session:{start:Date.now()-3*60_000,decided:['x','y'],last:Date.now()}};
  const {html}=await draw([],{},{store:s});
  assert.match(html,/2 decisions · 3 minutes · 0 waiting on you/);
  assert.match(html,/See past days on Home →/);
  assert.doesNotMatch((await draw([],{},{store:s,x:{refresh:'failed',servedFrom:new Date().toISOString()}})).html,/0 waiting on you/);
  assert.doesNotMatch((await draw([],{},{store:s,x:{partial:'Only part of the list.'}})).html,/0 waiting on you/);
  assert.doesNotMatch((await draw([],{stream:'ws1'},{store:s})).html,/0 waiting on you/,'one workstream empty is not nothing waiting');
  const first=await draw([itemOf('a')]);
  assert.equal(typeof first.kept.get('session')?.start,'number','the session starts at the first view of Needs you');
});

test('no Work strip; the header says work keeps moving (· N agents working), only from a whole roster',async()=>{
  const roster=(x={})=>({agents:[{id:'a@r',state:'running',about:{activity:'working'}},{id:'b@r',state:'working'},{id:'c@r',state:'idle'}],...x});
  assert.match((await draw([itemOf('a')],{},{agents:roster()})).html,/1 waiting · 1 holding up other work · 2 agents working|1 waiting · 2 agents working/);
  assert.doesNotMatch((await draw([itemOf('a')],{},{agents:roster({unread:[{rig:'x',why:'down'}]})})).html,/agents working/,'a partial roster says nothing');
  assert.doesNotMatch((await draw([itemOf('a')],{},{agents:{agents:[{id:'c@r',state:'idle'}]}})).html,/agents working/,'none working: not said');
});

test('multi-machine: another machine\'s card keys by <machine>/<id>, is asked through the lead (no in-card thread), and has no path line', async () => {
  const remote = itemOf('qitem-20261123000009-99999999', { machine: 'laptop', path: null });
  const { html } = await draw([remote, itemOf('b')], { open: 'laptop/qitem-20261123000009-99999999' });
  assert.match(html, /data-open="laptop\/qitem-20261123000009-99999999"/);
  assert.match(html, /class="feed focus"/, 'focus works on a remote card too');
  assert.doesNotMatch(html, /data-tstart="laptop\//, 'home\'s conversations can\'t reach another machine\'s agent');
  assert.match(html, /data-ask="laptop\/qitem-20261123000009-99999999"/);
  assert.doesNotMatch(html.split('data-open="b"')[0], /Came up through/);
});

test('two cards, one owner: each answer shows only in the card whose question came just before it',()=>{
  const m=[{from:'me',text:'Is 30 days safe?',about:{item:'refund'}},{from:'agent',text:'Likely yes.'},
    {from:'me',text:'Would waiving the fee cost much?',about:{item:'fee'}},{from:'agent',text:'FEE: no data.'},{from:'agent',text:'FEE: more.'},
    {from:'me',text:'And 45 days?',about:{item:'refund'}},{from:'agent',text:'45 is fine too.'},
    {from:'me',text:'hello from the agent page'},{from:'agent',text:'hi'}];
  assert.deepEqual(threadOf(m,'refund').map((x)=>x.text),['Is 30 days safe?','Likely yes.','And 45 days?','45 is fine too.']);
  assert.deepEqual(threadOf(m,'fee').map((x)=>x.text),['Would waiving the fee cost much?','FEE: no data.','FEE: more.']);
});

test('who Ask talks to: the owner, else the lead; another machine\'s card keeps the multi-machine route; no lead, no Ask on a desk',async()=>{
  const lead={kind:'agent',name:'lead',address:'lead@team'},impl={kind:'agent',name:'impl',address:'impl@team'};
  assert.deepEqual(askeeOf({assignee:{kind:'you'},from:{kind:'person',name:'Sam'}},'pay-lead@payrig'),{kind:'agent',name:'pay-lead',address:'pay-lead@payrig'});
  assert.equal(askeeOf({assignee:impl,asker:lead},'pay-lead@payrig'),impl,'an owner is asked first');
  assert.equal(askeeOf({machine:'laptop',asker:lead},'pay-lead@payrig'),null,'another machine: through the lead\'s conversation, as for multi-machine');
  assert.equal(askeeOf({from:{kind:'person'}},null),null);
  const noOwnerItem=itemOf('c',{asker:null,from:{kind:'unknown',address:'operator@payrig'}});
  assert.match((await draw([noOwnerItem],{open:'c'},{has:(k)=>k!=='network',lead:'pay-lead@payrig'})).html,/data-tstart="c"[^>]*>Ask pay-lead/);
  const noLead=(await draw([noOwnerItem],{open:'c'},{has:(k)=>k!=='network'})).html;
  assert.match(noLead,/data-focusreply="c"[^>]*>Add a note</);
  assert.doesNotMatch(noLead,/data-tstart="c"/);
  assert.match(noLead,/Add a note to this request/);
  assert.match(noLead,/data-send="c"[^>]*>Add note</);
});

test('a kernel card asks and declines the seat as people know it: Ask your Advisor, we\'ll tell your Advisor',async()=>{
  const adv={kind:'agent',name:'advisor-lead',address:'advisor-lead@kernel'};
  const card=itemOf('k',{asker:adv});
  const html=(await draw([card],{open:'k'},{has:(k)=>k!=='network',lead:'operator-agent@kernel'})).html;
  assert.match(html,/data-tstart="k"[^>]*>Ask your Advisor</,'the owning kernel seat by its role, never its address');
  assert.doesNotMatch(html,/advisor-lead|operator-agent/,'no kernel address anywhere on the page');
  assert.match(html,/we'll tell your Advisor\./,'Decline names it too');
  assert.equal(WITHDRAW.told('your Advisor'),"Your Advisor is told you won't answer it.",'a capital at the sentence start');
  assert.equal(WITHDRAW.done('your Advisor'),"Declined. Your Advisor is told you won't answer this.");
  assert.equal(WITHDRAW.told('Sam'),"Sam is told you won't answer it.",'any other name as it is');
  assert.equal(RESUMED_WORDS.done('your Advisor'),'Your Advisor finished it.','what happened next opens with it too');
  // The thread under an opened card: the agent's lines and the box below them.
  const e=fakeEl({innerHTML:'',contains:()=>true,querySelector:()=>null,addEventListener(){}}), ac=new AbortController();
  const api=async(p)=>p.startsWith('/api/studio/agents/advisor-lead%40kernel/conversation')
    ? {ok:true,canSend:true,messages:[{from:'me',text:'Which one?',about:{item:'k'}},{from:'agent',text:'The first.'}]}
    : p==='/api/studio/agents'?null:body([card]);
  await needs.main(e,{layer:'current',stream:'all',open:'k'},{api,href:()=>'/needs',badge(){},go(){},has:()=>true,lead:'operator-agent@kernel',
    store:{get:(k,d=null)=>d,set(){}}},ac.signal);
  for(let n=0;n<5;n++) await new Promise((res)=>setTimeout(res,0));
  ac.abort();
  assert.match(e.innerHTML,/<b>Your Advisor<\/b>/,'its answer is signed with its name, capitalised');
  assert.match(e.innerHTML,/Your questions for your Advisor about this/);
  assert.doesNotMatch(e.innerHTML,/advisor-lead|operator-agent/,'no kernel address in the thread either');
});

test('an ancestor that can\'t be read means no line, never a path with a silent gap',async()=>{
  const A='qitem-20261123050100-a1a1a1a1',P0='qitem-20261123040100-b0b0b0b0',P1='qitem-20261123040101-b1b1b1b1',HOLD='qitem-20261123040103-b3b3b3b3';
  const rows=new Map([[A,row(A,{destinationSession:'maya@external',sourceSession:'gap2@team',humanIntent:'decision',decisionRevision:'r1'})],
    [HOLD,row(HOLD,{destinationSession:'gap2@team',state:'blocked',chainOfRecord:[P0,P1],handedOffFrom:P1})],
    [P0,row(P0,{destinationSession:'gap0@team',state:'handed-off'})]]);   // P1 (the nearest ancestor) is gone
  const d=async(p)=>{const u=new URL(p,'http://d');
    if(u.pathname==='/api/team-operations/capabilities')return{status:200,body:{capabilities:{'needs-me.read':'supported'}}};
    if(u.pathname==='/api/attention')return{status:200,body:{readAt:'x',perspective:{basis:'chosen-here'},sources:[{source:'queue',state:'available'}],items:[{id:`queue:${A}`,kind:'action',asker:'gap2@team',revision:'r1',about:[A,HOLD]}]}};
    if(u.pathname==='/api/queue/list')return{status:200,body:[rows.get(A)]};
    const m=u.pathname.match(/^\/api\/queue\/([^/]+)$/);if(m){const r=rows.get(decodeURIComponent(m[1]));return r?{status:200,body:r}:{status:404,body:null};}
    return{status:404,body:null};};
  const b=await items(d);
  assert.equal(b.items[0].path,null,'gap0 → (gone) → gap2 is not shown as "gap0 → gap2"');
  rows.set(P1,row(P1,{destinationSession:'gap1@team',state:'handed-off'}));_resetPathCache();
  const ok=(await items(d)).items[0].path;
  assert.deepEqual(ok.through.map((w)=>w.address),['gap0@team','gap1@team','gap2@team']);
  assert.equal(ok.settled,0,'two handoffs are not two things settled');
});

test('on the page, a chain cut to its nearest rows says so',async()=>{
  const path={through:[{kind:'agent',name:'hop2',address:'hop2@team'},{kind:'agent',name:'hop10',address:'hop10@team'}],settled:0,bounded:true};
  const {html}=await draw([itemOf('a',{path})],{open:'a'});
  assert.match(html,/Came up through … → hop2 → hop10/);
  assert.doesNotMatch(html,/already settled/,'nothing settled: no clause');
});

test('a partial read never says a complete zero (the summary is n+ or says the count isn\'t known yet, the empty text says what could be read)',async()=>{
  const {html}=await draw([],{},{x:{partial:'Only part of the list could be read.'}});
  assert.doesNotMatch(html,/· 0 waiting|Nothing is waiting on you\./);
  assert.match(html,/· count not known yet/); assert.doesNotMatch(html,/\? waiting/);
  assert.match(html,/Nothing is waiting in the part of the list that could be read\./);
  assert.match((await draw([itemOf('a')],{},{x:{partial:'Only part of the list could be read.'}})).html,/· 1\+ waiting/);
  assert.match((await draw([])).html,/· 0 waiting/,'a whole read still says 0');
});

// A question asked from a card vanished after a reload; the thread lived only in the page's memory.
test('an opened card shows its thread again after a reload, read from the owner\'s conversation; a card never asked about stays as it was',async()=>{
  const convo={ok:true,canSend:true,messages:[{from:'me',text:'Which cover reads best on a phone?',about:{item:'a'}},{from:'agent',text:'The bold one.'}]};
  const run=async(open,messages)=>{
    const e=fakeEl({innerHTML:'',contains:()=>true,querySelector:()=>null,addEventListener(){}}), ac=new AbortController(), reads=[];
    const api=async(p)=>{ if(p.startsWith('/api/studio/agents/lead%40team/conversation')){reads.push(p);return {...convo,messages};}
      return p==='/api/studio/agents'?null:body([itemOf('a'),itemOf('b')]); };
    await needs.main(e,{layer:'current',stream:'all',open},{api,href:()=>'/needs',badge(){},go(){},has:()=>true,lead:'lead@team',
      store:{get:(k,d=null)=>d,set(){}}},ac.signal);
    for(let n=0;n<5;n++) await new Promise((res)=>setTimeout(res,0));
    ac.abort();
    return {html:e.innerHTML,reads:reads.length};
  };
  const back=await run('a',convo.messages);
  assert.match(back.html,/Which cover reads best on a phone\?/,'the asked question is back on the card');
  assert.match(back.html,/The bold one\./,'and the answer');
  const never=await run('b',convo.messages);
  assert.doesNotMatch(never.html,/Which cover reads best/,'another card never shows this thread');
  assert.equal(never.reads,1,'one read to find out, and no thread opened');
  assert.doesNotMatch(never.html,/data-tq="b"/,'no ask box opened by the read');
});


test("everyone empty is a team result, never the previous person's decision-session summary", async () => {
  const store = { session: { start: Date.now() - 60_000, decided: ["earlier"], last: Date.now() } };
  const { html } = await draw([], {}, { store, x: { everyone: true, viewKey: null, people: [{ id: "sam", name: "Sam" }, { id: "maya", name: "Maya" }] } });
  assert.match(html, /Nothing needs anyone right now\./);
  assert.doesNotMatch(html, /0 waiting on you/);
  assert.match(html, /Your team/);
});

test("an incomplete empty everyone read never says nobody needs anything", async () => {
  const { html } = await draw([], {}, { x: { everyone: true, viewKey: null, partial: "What waits on Maya couldn't be read just now." } });
  assert.match(html, /Nothing is waiting in the part of the list that could be read\./);
  assert.doesNotMatch(html, /Nothing needs anyone right now/);
  assert.match(html, /Maya/);
});
