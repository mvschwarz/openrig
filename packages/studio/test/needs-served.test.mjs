// Needs you at once (the first Needs read can take seconds, and a Core before 0.7.19 ignores
// kind=action). The server pattern for the OPEN waiting read: a quick Core is simply the answer; a slow one is answered from the last
// good read, marked with its read time, while the live read finishes behind; a failed refresh says so; an answer drops the served read;
// it's kept warm only while someone looks. Invented daemon and people.
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {handle as needs,needsClock,_resetNeedsCache,NEEDS_WARM_FOR_MS,NEEDS_IDLE_EVERY_MS,NEEDS_IDLE_FOR_MS,NEEDS_STALE_MS} from '../server/places/needs.mjs';
import {storeFor} from '../server/places/lib/context.mjs';
/** Who the store records as having looked (only that they looked). */
const recentViewers=(cfg)=>Object.keys(storeFor(cfg).read('attention').data?.recentViewers??{});
import {handle as home} from '../server/places/home.mjs';
import {_closeStores,_resetAgents,agentsOf} from '../server/places/lib/context.mjs';
const real={...needsClock},dirs=[];
test.afterEach(()=>{Object.assign(needsClock,real);_resetNeedsCache();_closeStores();_resetAgents();for(const d of dirs.splice(0))fs.rmSync(d,{recursive:true,force:true});});
const A='qitem-20261117000000-aaaaaaaa',B='qitem-20261117000001-bbbbbbbb';
const row=(id,summary,extra={})=>({qitemId:id,summary,state:'pending',destinationSession:'maya@external',sourceSession:'lead@team',tags:[],tsUpdated:'2026-11-17T07:00:00Z',decisionRevision:'r1',humanIntent:'decision',...extra});
function fake(){const rows=new Map([[A,row(A,'Approve the plan')]]);let gate=null,fail=false,queueDown=false,queueSources=null,attention=0;
  const d=async(p)=>{const u=new URL(p,'http://d');
    if(u.pathname==='/api/team-operations/capabilities')return{status:200,body:{capabilities:{'needs-me.read':'supported'}}};
    if(u.pathname==='/api/attention'){attention++;if(gate)await gate;if(fail)return{status:503,body:null};
      if(queueSources)return{status:200,body:{readAt:'x',perspective:{basis:'chosen-here'},items:queueSources.some((s)=>s.state==='unavailable')?[]:[...rows.values()].filter((r)=>r.state==='pending').map((r)=>({id:`queue:${r.qitemId}`,kind:'action',revision:r.decisionRevision})),sources:queueSources}};
      // Core's attention.ts: a queue read that threw is a 200 with the queue source 'unavailable' and no queue items.
      if(queueDown)return{status:200,body:{readAt:'x',perspective:{basis:'chosen-here'},items:[],sources:[{source:'queue',state:'unavailable',detail:'The queue could not be read.'}]}};
      return{status:200,body:{readAt:'x',perspective:{basis:'chosen-here'},items:[...rows.values()].filter((r)=>r.state==='pending').map((r)=>({id:`queue:${r.qitemId}`,kind:'action',asker:r.sourceSession,revision:r.decisionRevision})),sources:[{source:'queue',state:'available'}]}};}
    if(u.pathname==='/api/queue/list')return{status:200,body:[...rows.values()]};
    const m=u.pathname.match(/^\/api\/queue\/([^/]+)$/);if(m){const r=rows.get(decodeURIComponent(m[1]));return r?{status:200,body:r}:{status:404,body:null};}
    return{status:404,body:null};};
  d.post=async(_p,b)=>{if(b.verb==='answer'){const r=rows.get(b.qitemId);rows.set(r.qitemId,{...r,state:'done',decisionRevision:'r2'});}return{status:200,body:{ok:true}};};
  return{d,rows,set:(o)=>{if('gate' in o)gate=o.gate;if('fail' in o)fail=o.fail;if('queueDown' in o)queueDown=o.queueDown;if('sources' in o)queueSources=o.sources;},attention:()=>attention};}
const cfgOf=()=>{const x=fs.mkdtempSync(path.join(os.tmpdir(),'needs-served-'));dirs.push(x);return{daemon:`http://f-${path.basename(x)}`,dataDir:path.join(x,'data'),daemonId:'d-served',roots:{work:x}};};
let lastHeaders={};
async function call(handler,d,cfg,p,{method='GET',body,headers={},viewer={owner:true,entityId:'maya'}}={}){const r={},res={headers:{},setHeader(k,v){this.headers[k]=v;}};await handler({method,headers,url:`http://x/api/places/${handler===home?'home':'needs'}/${p}`,body},res,{path:p,viewer,daemon:d,cfg,json:(_r,c,b)=>{r.code=c;r.body=b;return true;},readBody:async(q)=>JSON.stringify(q.body??{})});lastHeaders=res.headers;return r.body;}

test('items return the server-resolved address for registered and unregistered people',async()=>{
  const f=fake(),cfg=cfgOf();
  assert.equal((await call(needs,f.d,cfg,'items')).viewAddress,'maya@external');
  assert.equal((await call(needs,f.d,cfg,'items',{viewer:{owner:true,entityId:'human',unattributed:true}})).viewAddress,'human@host');
});
const ids=(b)=>b.items.map((i)=>i.id).sort();
let release;const held=()=>new Promise((r)=>{release=r;});
needsClock.schedule=null;   // the warm timer is tested on its own below

test('a quick Core is simply the answer: a change shows at once, unmarked, with what it cost',async()=>{
  needsClock.schedule=null;const f=fake(),cfg=cfgOf();
  let b=await call(needs,f.d,cfg,'items');assert.deepEqual(ids(b),[A]);assert.equal(b.servedFrom,undefined);
  assert.match(lastHeaders['Server-Timing']??'',/^ctx;dur=\d+, needs;dur=\d+, core;dur=\d+, waiting;dur=\d+, rec;dur=\d+$/,'what it cost, as Server-Timing (never in the body the shell compares), with the request context apart and when each read it waits on arrived');
  assert.equal(b.tookMs,undefined);
  f.rows.set(B,row(B,'Second ask'));
  b=await call(needs,f.d,cfg,'items');assert.deepEqual(ids(b),[A,B],'no cache in front of a quick Core');assert.equal(b.servedFrom,undefined);
});

test('a slow Core answers from the last good read, marked with its read time, and the live read lands for the next view',async()=>{
  needsClock.schedule=null;needsClock.wait=()=>Promise.resolve();   // the grace is over at once
  const f=fake(),cfg=cfgOf();const first=Date.now();
  await call(needs,f.d,cfg,'items');
  f.rows.set(B,row(B,'Second ask'));f.set({gate:held()});
  let b=await call(needs,f.d,cfg,'items');
  assert.deepEqual(ids(b),[A],'the last good read, at once');assert.equal(b.refresh,'running');assert.match(lastHeaders['Server-Timing'],/served;desc="running"/);
  assert.ok(Date.parse(b.servedFrom)>=first-1000&&Date.parse(b.servedFrom)<=Date.now(),'servedFrom is when that read was made');
  const badge=await call(needs,f.d,cfg,'badge');assert.equal(badge.count,1);assert.equal(badge.partial,undefined,'running, not failed: a plain count');
  const n=f.attention();f.set({gate:null});release();await new Promise((r)=>setTimeout(r,20));
  assert.equal(n,2,'one live read behind both views (shared in flight)');
  needsClock.wait=real.wait;
  b=await call(needs,f.d,cfg,'items');assert.deepEqual(ids(b),[A,B]);assert.equal(b.servedFrom,undefined);
});

test('a failed refresh says so (never a sure count or a stale all-clear), and the page words say it too',async()=>{
  needsClock.schedule=null;const f=fake(),cfg=cfgOf();
  f.rows.clear();await call(needs,f.d,cfg,'items');   // a good read with nothing waiting
  f.set({fail:true});
  const b=await call(needs,f.d,cfg,'items');
  assert.equal(b.known,true);assert.deepEqual(b.items,[]);assert.equal(b.refresh,'failed');assert.ok(b.servedFrom);
  const badge=await call(needs,f.d,cfg,'badge');assert.equal(badge.partial,true,"'0+', never a sure 0");
  const src=fs.readFileSync(new URL('../web/places/needs/index.mjs',import.meta.url),'utf8');
  assert.ok(src.includes('Nothing waiting on you, as of ${hhmm(d.servedFrom)}.'),'an empty served list is dated (the reader\'s clock), not all-clear');
  assert.ok(src.includes('The latest check failed, so this may be out of date.'));
  // Home's needs line, which read this served list too, was retired when Home became the Press.
});

test('a badge read that fails across an answer keeps the patched count partial',async()=>{
  needsClock.schedule=null;needsClock.wait=()=>new Promise(()=>{});   // the read finishes within grace
  const f=fake(),cfg=cfgOf(),it=(await call(needs,f.d,cfg,'items')).items[0];
  const started=Promise.withResolvers(),gate=held();
  const d=async(p)=>{if(p!=='/api/attention?kind=action')return f.d(p);
    started.resolve();await gate;return{status:503,body:null};};
  const pending=call(needs,d,cfg,'badge');await started.promise;
  try{
    const a=await call(needs,f.d,cfg,'answer',{method:'POST',body:{viewKey:'maya',id:A,revision:it.revision,operationId:'op-served-000005',text:'Yes'}});
    assert.ok(a.ok,JSON.stringify(a));
  }finally{release();}
  const badge=await pending;assert.equal(badge.count,0);assert.equal(badge.partial,true);
});

test('an answer patches the served read: the decided item is gone at once, even while Core is slow',async()=>{
  needsClock.schedule=null;needsClock.wait=()=>Promise.resolve();
  const f=fake(),cfg=cfgOf();
  const b0=await call(needs,f.d,cfg,'items');assert.deepEqual(ids(b0),[A]);
  const it=b0.items[0],q=it.ask.questions[0];
  const a=await call(needs,f.d,cfg,'answer',{method:'POST',body:{viewKey:'maya',id:A,revision:it.revision,operationId:'op-served-000001',...(q?{choices:{[q.id]:q.options[0].id}}:{text:'Yes'})}});
  assert.ok(a.ok,JSON.stringify(a));
  f.set({gate:held()});const p=call(needs,f.d,cfg,'items');await new Promise((r)=>setTimeout(r,20));
  release();f.set({gate:null});const b=await p;
  assert.deepEqual(ids(b),[],'the answered item is gone at once, from the patched served read');assert.ok(b.servedFrom,'served, not a cold wait');
});

// Recorded/already isn't completion; only an item Core holds closed after the write leaves the served read.
const twoQ=(extra={})=>({humanQuestions:[{id:'q1',question:'Approve?',options:[{id:'yes',label:'Yes'},{id:'no',label:'No'}]},{id:'q2',question:'When?',options:[{id:'now',label:'Now'},{id:'later',label:'Later'}]}],...extra});
const servedIds=async(f,cfg,d=f.d)=>{f.set({gate:held()});const p=call(needs,d,cfg,'items');await new Promise((r)=>setTimeout(r,20));release();f.set({gate:null});const b=await p;return{ids:ids(b),served:!!b.servedFrom};};

test('selecting an already-answered question again keeps the open two-question item while q2 waits',async()=>{
  needsClock.schedule=null;needsClock.wait=()=>Promise.resolve();
  const f=fake(),cfg=cfgOf();f.rows.set(A,row(A,'Approve the plan',twoQ({humanAnswers:{q1:'yes'}})));
  const b0=await call(needs,f.d,cfg,'items');assert.deepEqual(ids(b0),[A]);
  const a=await call(needs,f.d,cfg,'answer',{method:'POST',body:{viewKey:'maya',id:A,revision:b0.items[0].revision,operationId:'op-served-000002',choices:{q1:'yes'}}});
  assert.equal(a.outcome,'already',JSON.stringify(a));assert.equal(a.item.open,true);
  const s=await servedIds(f,cfg);assert.deepEqual(s.ids,[A],'still waiting on q2: kept in the served read');assert.ok(s.served,'served at once: nothing changed in Core');
});

test('a recorded answer whose item can\'t be read after the write drops the served read instead of deleting the item',async()=>{
  needsClock.schedule=null;needsClock.wait=()=>Promise.resolve();
  const f=fake(),cfg=cfgOf();
  const b0=await call(needs,f.d,cfg,'items');const it=b0.items[0];
  // Core takes the answer, but the item can't be read after it (recorded, item:null); Core's list still has it waiting.
  let after=false;const d=async(p)=>(after&&/^\/api\/queue\/qitem-/.test(new URL(p,'http://d').pathname)?{status:503,body:null}:f.d(p));
  d.post=async()=>{after=true;return{status:200,body:{ok:true}};};
  const a=await call(needs,d,cfg,'answer',{method:'POST',body:{viewKey:'maya',id:A,revision:it.revision,operationId:'op-served-000003',text:'Yes'}});
  assert.equal(a.outcome,'recorded',JSON.stringify(a));assert.equal(a.item,null);
  after=false;const s=await servedIds(f,cfg,d);
  assert.equal(s.served,false,'the served read was dropped: Core\'s read decides');assert.deepEqual(s.ids,[A],'still waiting in Core, so still shown');
});

test('a refusal after an earlier question was taken drops the served read and says part was recorded',async()=>{
  needsClock.schedule=null;needsClock.wait=()=>Promise.resolve();
  const f=fake(),cfg=cfgOf();f.rows.set(A,row(A,'Approve the plan',twoQ()));
  const b0=await call(needs,f.d,cfg,'items');
  let n=0;const d=async(p)=>f.d(p);d.post=async(_p,b)=>{if(b.verb!=='answer')return{status:200,body:{ok:true}};n++;
    if(n===1){const r=f.rows.get(A);f.rows.set(A,{...r,humanAnswers:{q1:'yes'},decisionRevision:'r2'});return{status:200,body:{ok:true}};}
    return{status:400,body:{message:'That option is no longer offered.'}};};
  const a=await call(needs,d,cfg,'answer',{method:'POST',body:{viewKey:'maya',id:A,revision:b0.items[0].revision,operationId:'op-served-000004',choices:{q1:'yes',q2:'now'}}});
  assert.equal(a.outcome,'refused',JSON.stringify(a));assert.equal(a.partlySent,true);assert.match(a.why,/^Part of your answer was recorded/);
  const s=await servedIds(f,cfg,d);assert.equal(s.served,false,'dropped: Core\'s read decides');assert.deepEqual(s.ids,[A]);
});

test('a Later patches that item\'s layer in the served read; an update acknowledgement leaves the served read alone',async()=>{
  needsClock.schedule=null;needsClock.wait=()=>Promise.resolve();
  const f=fake(),cfg=cfgOf();await call(needs,f.d,cfg,'items');
  const r=await call(needs,f.d,cfg,'layer',{method:'POST',body:{viewKey:'maya',id:A,layer:'later'}});assert.ok(r.ok,JSON.stringify(r));
  f.set({gate:held()});const p=call(needs,f.d,cfg,'items?layer=later'.split('?')[0]);await new Promise((x)=>setTimeout(x,20));release();f.set({gate:null});
  const cur=await p;assert.deepEqual(ids(cur),[],'not in Current any more');assert.ok(cur.servedFrom,'served at once');
});

test('kept warm while someone looks: one refresh per tick, none in flight twice; idle it slows down, and it stops after a quiet day',async()=>{
  let tick=null,stopped=false,t=1_000_000;needsClock.now=()=>t;needsClock.schedule=(fn)=>{tick=fn;return()=>{stopped=true;};};
  const f=fake(),cfg=cfgOf();
  await call(needs,f.d,cfg,'items');assert.ok(tick,'a view starts the warm timer');
  const n=f.attention();t+=60_000;tick();await new Promise((r)=>setTimeout(r,20));assert.equal(f.attention(),n+1,'one warm read');
  f.set({gate:held()});t+=60_000;tick();tick();await new Promise((r)=>setTimeout(r,20));assert.equal(f.attention(),n+2,'never two in flight');
  release();f.set({gate:null});await new Promise((r)=>setTimeout(r,20));
  t+=NEEDS_WARM_FOR_MS+1;tick();assert.equal(stopped,false,'idle after 10 minutes: still warm, more slowly');
  t+=NEEDS_IDLE_FOR_MS;tick();assert.equal(stopped,true,'nobody looked for a day: it stops');
});

// A warm read takes about half a second; the first GET after about an hour idle can take several seconds.
test('idle: a read every IDLE_EVERY (any outcome), the agents on the same tick, and the first visit after an hour is served at once',async()=>{
  assert.ok(NEEDS_IDLE_EVERY_MS<NEEDS_STALE_MS,'an idle refresh lands before the served read expires');
  let tick=null,off=0,rigs=0;needsClock.now=()=>Date.now()+off;needsClock.schedule=(fn)=>{tick=fn;return()=>{};};needsClock.wait=()=>Promise.resolve();
  const f=fake(),cfg=cfgOf();const d=async(p)=>{if(new URL(p,'http://d').pathname==='/api/rigs')rigs++;return f.d(p);};
  await call(needs,d,cfg,'items');const n0=f.attention(),r0=rigs;
  const settle=()=>new Promise((r)=>setTimeout(r,20));
  off=NEEDS_WARM_FOR_MS+60_000;tick();await settle();
  assert.equal(f.attention(),n0+1,'idle: one read');assert.equal(rigs,r0+1,'and the agents, on the same tick');
  tick();await settle();assert.equal(f.attention(),n0+1,'not again within IDLE_EVERY');
  f.set({fail:true});off+=NEEDS_IDLE_EVERY_MS;tick();await settle();const nf=f.attention();
  off+=60_000;tick();await settle();assert.equal(f.attention(),nf,'a failed idle read waits IDLE_EVERY too, never every minute');
  f.set({fail:false});
  for(let m=0;m<60;m+=5){off+=NEEDS_IDLE_EVERY_MS;tick();await settle();}   // an hour idle
  f.set({gate:held()});const p=call(needs,d,cfg,'items');await settle();const b=await Promise.race([p,new Promise((r)=>setTimeout(()=>r(null),200))]);
  assert.ok(b,'answered without waiting for the slow Core');assert.deepEqual(ids(b),[A]);
  assert.ok(b.servedFrom,'served, and marked as served (never definite)');assert.equal(b.refresh,'running');
  assert.ok(Date.now()+off-Date.parse(b.servedFrom)<=NEEDS_IDLE_EVERY_MS+1000,'from a read under IDLE_EVERY old');
  release();f.set({gate:null});await settle();
});

test('agents: a good set answers at once while one refresh runs, and rigs are read side by side',async()=>{
  let active=0,peak=0,slow=null;const rigs=Array.from({length:12},(_,i)=>({id:`rig${i}`}));
  const d=async(p)=>{if(p==='/api/rigs')return{status:200,body:rigs};active++;peak=Math.max(peak,active);await new Promise((r)=>setTimeout(r,5));if(slow)await slow;active--;
    return{status:200,body:[{canonicalSessionName:`lead@${p.split('/')[3]}`}]};};
  const cfg={daemon:'http://agents-served'};
  const s1=await agentsOf(d,cfg,1_000);assert.equal(s1.size,12);assert.ok(peak>1&&peak<=8,`read side by side, at most 8 (peak ${peak})`);
  slow=new Promise(()=>{});   // the refresh never finishes in this test
  const s2=await agentsOf(d,cfg,1_000+40_000);assert.equal(s2,s1,'the good set answers at once while the refresh runs');
});


test('a failed refresh keeps populated evidence dated but never counts those asks as a current minimum',async()=>{
  needsClock.schedule=null;const f=fake(),cfg=cfgOf();
  await call(needs,f.d,cfg,'items');f.set({fail:true});
  const b=await call(needs,f.d,cfg,'items');assert.equal(b.refresh,'failed');assert.equal(b.items.length,1);assert.equal(b.counts.current,0);
  const badge=await call(needs,f.d,cfg,'badge');assert.equal(badge.count,0);assert.equal(badge.partial,true);
});

test('a 200 whose queue source is unavailable is a failed read, never an empty all-clear',async()=>{
  needsClock.schedule=null;const f=fake(),cfg=cfgOf();
  await call(needs,f.d,cfg,'items');f.set({queueDown:true});
  const b=await call(needs,f.d,cfg,'items');
  assert.deepEqual(ids(b),[A],'the last good read stays');assert.equal(b.refresh,'failed');assert.ok(b.servedFrom);
  const badge=await call(needs,f.d,cfg,'badge');assert.equal(badge.partial,true,'never a sure count');
  const cold=cfgOf();const c=await call(needs,f.d,cold,'items');assert.equal(c.known,false,'with no good read: unknown');
  assert.equal((await call(needs,f.d,cold,'badge')).count,null);
});

test('after a failed refresh, a recovery running behind is watched (refreshing) and lands',async()=>{
  needsClock.schedule=null;const f=fake(),cfg=cfgOf();
  needsClock.now=()=>1760000000000;   // the good read and the failure can finish in the same millisecond
  await call(needs,f.d,cfg,'items');f.set({fail:true});
  // The real grace: the failing read finishes within it, so this answer is the last good read, marked failed (and nothing runs behind it).
  let b=await call(needs,f.d,cfg,'items');assert.equal(b.refresh,'failed');assert.equal(b.refreshing,false);
  needsClock.wait=()=>Promise.resolve();   // from here a read never answers within the grace: a slow recovery
  f.set({fail:false,gate:held()});f.rows.set(B,row(B,'Second ask'));
  b=await call(needs,f.d,cfg,'items');assert.equal(b.refresh,'failed','the newest finished read failed: still said');assert.equal(b.refreshing,true,'and a recovery is running');
  release();f.set({gate:null});await new Promise((r)=>setTimeout(r,20));needsClock.wait=real.wait;
  b=await call(needs,f.d,cfg,'items');assert.deepEqual(ids(b),[A,B]);assert.equal(b.servedFrom,undefined);
  needsClock.wait=()=>Promise.resolve();f.set({gate:held()});
  try{b=await call(needs,f.d,cfg,'items');assert.equal(b.refresh,'running','a good recovery cleared the failure');}
  finally{release();}
  const src=fs.readFileSync(new URL('../web/places/needs/index.mjs',import.meta.url),'utf8');
  assert.ok(src.includes('return x?.refresh === "running" || x?.refreshing === true || x?.conditionsRefreshing === true;')&&src.includes('if (unfinished(d)) for (const ms of REREAD_MS)')&&src.includes('export const REREAD_MS = [4000, 9000, 15000];'),'the page polls a running recovery too (and the team conditions read behind), by the one unfinished() test');
});


test('the worst queue source state wins in either reported order',async()=>{
  needsClock.schedule=null;
  const source=(state)=>({source:'queue',state,detail:`Queue ${state}`});
  for(const states of [['available','unavailable'],['unavailable','available'],['available','partial'],['partial','available'],['partial','unavailable','available']]){
    const f=fake(),cfg=cfgOf();await call(needs,f.d,cfg,'items');f.set({sources:states.map(source)});
    const b=await call(needs,f.d,cfg,'items');
    if(states.includes('unavailable')){assert.equal(b.refresh,'failed',states.join(','));assert.equal(b.items.length,1,'keep dated prior evidence');assert.equal((await call(needs,f.d,cfg,'badge')).partial,true);}
    else{assert.equal(b.partial,'Queue partial',states.join(','));assert.equal(b.items.length,1);assert.equal(b.servedFrom,undefined);}
  }
});

test('who viewed Needs is kept (only that they looked), so the team\'s read keeps warm for a day after the last look',async()=>{
  needsClock.schedule=null;const f=fake(),cfg=cfgOf();
  assert.deepEqual(recentViewers(cfg),[],'nobody yet');
  await call(needs,f.d,cfg,'items');await new Promise((r)=>setTimeout(r,30));
  assert.deepEqual(recentViewers(cfg),['maya'],'the viewer');
});


test('startup badge reads warm the answer without renewing human visits; an ordinary visit records normally',async()=>{
  needsClock.schedule=null;const f=fake(),cfg=cfgOf();
  const warm=await call(needs,f.d,cfg,'badge',{headers:{'x-studio-warm':'1'}});
  assert.equal(warm.count,1,'the startup request still reads the waiting answer');
  await new Promise(r=>setImmediate(r));assert.deepEqual(recentViewers(cfg),[],'no visit invented by startup');
  await call(needs,f.d,cfg,'items');await new Promise(r=>setImmediate(r));
  assert.deepEqual(recentViewers(cfg),['maya'],'the real visit still records the person');
});

test('a real visit right after a restart does not rewrite a viewer time recorded within 10 minutes',async()=>{
  needsClock.schedule=null;const f=fake(),cfg=cfgOf();
  const {storeFor}=await import('../server/places/lib/context.mjs');
  await call(needs,f.d,cfg,'items');await new Promise((r)=>setTimeout(r,30));
  const first=storeFor(cfg).read('attention').data.recentViewers.maya;assert.ok(first);
  _resetNeedsCache();   // as after a host restart: the in-memory throttle is empty
  await new Promise((r)=>setTimeout(r,15));await call(needs,f.d,cfg,'items');await new Promise((r)=>setTimeout(r,30));
  assert.equal(storeFor(cfg).read('attention').data.recentViewers.maya,first,'the persisted time is checked too');
});

// A startup warm keeps the saved visit time for the idle window, so a restart doesn't buy another day of warming.
test('a startup warm after a restart keeps the saved visit time; only a real view renews the idle day',async()=>{
  let tick=null,stopped=false,off=0;needsClock.now=()=>Date.now()+off;needsClock.schedule=(fn)=>{tick=fn;return()=>{stopped=true;};};
  const f=fake(),cfg=cfgOf();const {storeFor}=await import('../server/places/lib/context.mjs');
  const saved=new Date(Date.now()-23*3_600_000).toISOString();   // the person last looked 23 hours ago
  await storeFor(cfg).update('attention',(d)=>({data:{...d,recentViewers:{maya:saved}},result:null}));
  await call(needs,f.d,cfg,'badge',{headers:{'x-studio-warm':'1'}});assert.ok(tick,'the startup warm reads and starts the timer');
  off=2*3_600_000;tick();assert.equal(stopped,true,'25 h after the real visit: it stops (the restart bought no new day)');
  stopped=false;tick=null;off=0;
  await call(needs,f.d,cfg,'items');assert.ok(tick,'a real view starts it again');
  off=2*3_600_000;tick();assert.equal(stopped,false,'and a real view renews the idle day');
});

// A first visit about 10 minutes after a view built its context cold: the agents are refreshed on their own
// 5-minute clock on any tick, active or idle, so agentsOf's 10-minute set never runs out while warming runs.
test('the agents are refreshed every 5 min on active ticks too, so a context at T+10.5 min answers from a warm set',async()=>{
  let tick=null,off=0,rigs=0,gate=null;needsClock.now=()=>Date.now()+off;needsClock.schedule=(fn)=>{tick=fn;return()=>{};};
  const f=fake(),cfg=cfgOf();
  const d=async(p)=>{const u=new URL(p,'http://d').pathname;
    if(u==='/api/rigs'){rigs++;if(gate)await gate;return{status:200,body:[{id:'r1'}]};}
    if(u==='/api/rigs/r1/nodes')return{status:200,body:[{canonicalSessionName:'lead@team'}]};
    return f.d(p);};
  const settle=()=>new Promise((r)=>setTimeout(r,20));
  await call(needs,d,cfg,'items');await settle();const r0=rigs;assert.ok(r0>=1,'the view read the agents');
  off=60_000;tick();await settle();assert.equal(rigs,r0,'not every minute: the set is under 5 min old');
  off=5*60_000+1_000;tick();await settle();assert.equal(rigs,r0+1,'an ACTIVE tick (within 10 min of the view) refreshes the agents at 5 min');
  gate=new Promise(()=>{});   // the daemon's agents read now never answers
  const at=Date.now()+10.5*60_000,got=await Promise.race([agentsOf(d,cfg,at),new Promise((r)=>setTimeout(()=>r('waited'),200))]);
  assert.ok(got instanceof Set&&got.has('lead@team'),'at T+10.5 min the context answers from the warm set, never a cold read');
});
