// FYI updates: Core closes a human UPDATE as soon as its Slack notice
// posts, so FYI (open items only) never showed it. FYI also lists the person's human updates from the last 7 days until they press
// Acknowledge or Hide, recorded on this Studio only (Core's row stays closed; no note). Quiet: no badge, no count, no reply box.
// Invented daemon, people and rows.
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {handle as needs,_resetNeedsCache} from '../server/places/needs.mjs';
import {_closeStores,_resetAgents} from '../server/places/lib/context.mjs';
const dirs=[];test.afterEach(()=>{_resetNeedsCache();_closeStores();_resetAgents();for(const d of dirs.splice(0))fs.rmSync(d,{recursive:true,force:true});});
const day=86_400_000,iso=(ms)=>new Date(Date.now()-ms).toISOString();
const U1='qitem-20261117012917-0000000000000005',U2='qitem-20261117133203-0000000000000006',OLD='qitem-20261101000000-cccccccc',DEC='qitem-20261117000000-dddddddd',SAM='qitem-20261117000001-eeeeeeee';
const upd=(id,summary,at,extra={})=>({qitemId:id,summary,body:`${summary}: details.`,state:'done',closureReason:'no-follow-on',humanIntent:'update',destinationSession:'maya@external',sourceSession:'helper@team',tags:[],tsCreated:at,tsUpdated:at,...extra});
function fake({compact=false}={}){
  const rows=new Map([[U1,upd(U1,'Bakery menu page is ready to look at',iso(day))],[U2,upd(U2,'Bakery menu page is ready again',iso(60_000))],[OLD,upd(OLD,'An old update',iso(9*day))],
    [DEC,{...upd(DEC,'A decision',iso(day)),humanIntent:'decision'}],[SAM,{...upd(SAM,"Sam's update",iso(day)),destinationSession:'sam@external'}]]);
  const posts=[],lists=[];
  const d=async(p)=>{const u=new URL(p,'http://d');
    if(u.pathname==='/api/team-operations/capabilities')return{status:200,body:{capabilities:{'needs-me.read':'supported'}}};
    if(u.pathname==='/api/attention')return{status:200,body:{readAt:'x',perspective:{basis:'chosen-here'},items:[],sources:[{source:'queue',state:'available'}]}};
    if(u.pathname==='/api/queue/list'){lists.push(Object.fromEntries(u.searchParams));let o=[...rows.values()];const dd=u.searchParams.get('destinationSession'),st=u.searchParams.get('state'),since=u.searchParams.get('updatedSince');
      if(dd)o=o.filter((r)=>r.destinationSession===dd);if(st)o=o.filter((r)=>st.split(',').includes(r.state));if(since)o=o.filter((r)=>r.tsUpdated>=since);
      if(u.searchParams.get('activeOnly'))o=o.filter((r)=>!['done','canceled','failed','denied','handed-off'].includes(r.state));
      if(u.searchParams.get('sort')==='updated')o.sort((a,b)=>b.tsUpdated.localeCompare(a.tsUpdated));o=o.slice(0,Number(u.searchParams.get('limit')??1000));
      return{status:200,body:compact?o.map(({body,...r})=>r):o};}
    const m=u.pathname.match(/^\/api\/queue\/([^/]+)$/);if(m){const r=rows.get(decodeURIComponent(m[1]));return r?{status:200,body:r}:{status:404,body:null};}
    return{status:404,body:null};};
  d.post=async(p,b)=>{posts.push(b);return{status:200,body:{ok:true}};};
  return{d,rows,posts,lists};}
const cfgOf=()=>{const x=fs.mkdtempSync(path.join(os.tmpdir(),'fyi-upd-'));dirs.push(x);return{daemon:`http://f-${path.basename(x)}`,dataDir:path.join(x,'data'),daemonId:'d-fyi',roots:{work:x}};};
async function call(d,cfg,p,{method='GET',body,who='maya'}={}){const r={};await needs({method,url:`http://x/api/places/needs/${p}`,body},{},{path:p.split('?')[0],viewer:{owner:true,entityId:who},daemon:d,cfg,json:(_r,c,b)=>{r.code=c;r.body=b;return true;},readBody:async(q)=>JSON.stringify(q.body??{})});return r;}
const fyi=async(d,cfg)=>(await call(d,cfg,'items?layer=fyi')).body;
const updIds=(b)=>b.items.filter((i)=>i.update).map((i)=>i.id).sort();

test("FYI lists this person's human updates from the last 7 days, closed in Core, quietly",async()=>{
  const f=fake(),cfg=cfgOf();const b=await fyi(f.d,cfg);
  assert.deepEqual(updIds(b),[U1,U2].sort(),'recent updates only: not older than 7 days, not a decision, not another person');
  const q=f.lists.find((l)=>l.state==='done');assert.ok(q&&q.updatedSince&&q.destinationSession==='maya@external'&&q.limit==='200','one bounded read');
  const one=b.items.find((i)=>i.id===U2);assert.equal(one.open,false);assert.equal(one.layer,'fyi');assert.match(one.body,/details/);
  assert.equal(b.counts.fyi,0,'FYI counts what waits there (open updates); closed updates are listed, never counted');
  const src=fs.readFileSync(new URL('../web/places/needs/index.mjs',import.meta.url),'utf8');
  assert.ok(src.includes('row("fyi", NWORDS.fyi, d.counts?.fyi === undefined ? null :'),'the FYI view is on every Studio, with its count');
  const cur=(await call(f.d,cfg,'items')).body;assert.equal(cur.items.length,0,'not in Current');
  const badge=(await call(f.d,cfg,'badge')).body;assert.equal(badge.count,0,'no badge');
});

test('Acknowledge and Hide clear an update here only: no Core write, the row stays closed, and it is each person\'s own view',async()=>{
  const f=fake(),cfg=cfgOf();
  let r=await call(f.d,cfg,'layer',{method:'POST',body:{viewKey:'maya',id:U1,layer:'later'}});assert.equal(r.code,200,JSON.stringify(r.body));assert.equal(r.body.record.layer,'acknowledged');
  r=await call(f.d,cfg,'layer',{method:'POST',body:{viewKey:'maya',id:U2,layer:'withdrawn'}});assert.equal(r.code,200,JSON.stringify(r.body));assert.equal(r.body.record.layer,'hidden','Hide needs no reason');
  assert.equal(f.posts.length,0,'no Core note or state change');assert.equal(f.rows.get(U1).state,'done');
  assert.deepEqual(updIds(await fyi(f.d,cfg)),[],'both cleared');
  r=await call(f.d,cfg,'layer',{method:'POST',body:{viewKey:'maya',id:U1,layer:'withdrawn'}});assert.equal(r.body.record.layer,'acknowledged','a repeat keeps the first choice');
  // Sam acknowledges Maya's update in his own view: allowed (no walls inside), and Maya's view is untouched.
  r=await call(f.d,cfg,'layer',{method:'POST',body:{viewKey:'sam',id:U1,layer:'later'},who:'sam'});assert.equal(r.code,200,JSON.stringify(r.body));assert.equal(r.body.record.layer,'acknowledged');
});

test('a list without bodies is completed from each row; a failed read says so, never an empty FYI',async()=>{
  let f=fake({compact:true}),cfg=cfgOf();let b=await fyi(f.d,cfg);
  assert.match(b.items.find((i)=>i.id===U1).body,/details/,'body read from the row');
  f=fake();cfg=cfgOf();const d=f.d,broken=Object.assign(async(p)=>(p.includes('state=done')?{status:503,body:null}:d(p)),{post:d.post});
  b=await fyi(broken,cfg);assert.equal(b.updatesWhy,"Recent updates couldn't be read.");
  const src=fs.readFileSync(new URL('../web/places/needs/index.mjs',import.meta.url),'utf8');
  assert.ok(src.includes('r.layer === "fyi" && d.updatesWhy'),'the page shows it');
  assert.ok(src.includes('>Acknowledge</button>')&&src.includes('>Hide</button>')&&src.includes('i.update ? updateButtons(i'),'Acknowledge and Hide on an update card');
});



test('FYI reads one 200-row candidate pool, not fifty decisions, and distinguishes its two bounds',async()=>{
  const f=fake(),cfg=cfgOf();f.rows.clear();
  for(let i=0;i<60;i++){const id=`qitem-mixed-decision-${i}`;f.rows.set(id,upd(id,'A newer decision',iso(i*1000),{humanIntent:'decision'}));}
  f.rows.set(U1,upd(U1,'An update behind sixty decisions',iso(day)));
  let b=await fyi(f.d,cfg);assert.deepEqual(updIds(b),[U1]);assert.equal(b.updatesBounded,undefined);assert.equal(b.updatesPoolBounded,undefined);
  assert.equal(f.lists.filter(x=>x.state==='done').length,1);
  for(let i=0;i<170;i++){const id=`qitem-more-decisions-${i}`;f.rows.set(id,upd(id,'Another decision',iso((i+61)*1000),{humanIntent:'decision'}));}
  b=await fyi(f.d,cfg);assert.equal(b.updatesPoolBounded,true);assert.equal(b.updatesBounded,undefined,'not a fifty-update limit');
  f.rows.clear();for(let i=0;i<51;i++){const id=`qitem-many-updates-${i}`;f.rows.set(id,upd(id,'An update',iso(i*1000)));}
  b=await fyi(f.d,cfg);assert.equal(updIds(b).length,50);assert.equal(b.updatesBounded,true);assert.equal(b.updatesPoolBounded,undefined);
});

test('a compact FYI detail that changes person, state or intent is dropped; unread details are said',async()=>{
  for(const delta of [{destinationSession:'sam@external'},{state:'pending'},{humanIntent:'decision'}]){
    const f=fake({compact:true}),cfg=cfgOf(),old=f.d;
    const d=Object.assign(async(p)=>p===`/api/queue/${U1}`?{status:200,body:{...f.rows.get(U1),...delta}}:old(p),{post:old.post});
    const b=await fyi(d,cfg);assert(!updIds(b).includes(U1));assert(updIds(b).includes(U2));
  }
  const f=fake({compact:true}),cfg=cfgOf(),old=f.d;
  const d=Object.assign(async(p)=>p===`/api/queue/${U1}`?{status:503,body:null}:old(p),{post:old.post});
  const b=await fyi(d,cfg);assert(!updIds(b).includes(U1));assert.equal(b.updatesWhy,"Some recent updates couldn't be read.");
});

// An open update's only button was Later, which the server refused (409) with nothing said. An open update now lists under
// FYI as an update, with Acknowledge and Hide, and either clears it here only, as for a closed one.
test('an OPEN update lists under FYI with Acknowledge and Hide, counted there; Acknowledge clears it here only',async()=>{
  const f=fake(),cfg=cfgOf(),OPN='qitem-20261215000000-0pen0pen';
  f.rows.set(OPN,{...upd(OPN,'The deploy is running',iso(60_000)),state:'pending'});
  let b=await fyi(f.d,cfg);const one=b.items.find((i)=>i.id===OPN);
  assert.ok(one,'listed under FYI');assert.equal(one.update,true,'its buttons are Acknowledge and Hide');assert.equal(b.counts.fyi,1,'counted where it waits');
  const r=await call(f.d,cfg,'layer',{method:'POST',body:{viewKey:'maya',id:OPN,layer:'later'}});
  assert.equal(r.code,200,JSON.stringify(r.body));assert.equal(r.body.record.layer,'acknowledged');
  b=await fyi(f.d,cfg);assert.ok(!b.items.some((i)=>i.id===OPN),'acknowledged: gone from FYI');assert.equal(f.posts.length,0,'no Core write');
});

// History's count is one list read, never hydrated (on a primary with paired machines every read crosses a relay); closed updates aren't counted.
test('History counts from one list read, without reading each row; closed updates are not History',async()=>{
  const f=fake(),cfg=cfgOf();
  const r=await call(f.d,cfg,'items?layer=decided&count=1');
  assert.equal(r.body.known,true);assert.deepEqual(r.body.items,[]);
  assert.equal(r.body.count,1,'the closed ask only: the closed updates are FYI\'s');
  assert.equal(r.body.countScope,'closed-items','the quick count names what its one read can actually count');
  assert.equal(f.lists.filter(x=>x.state==='done').length,1,'the quick count makes one bounded list read');
  const history=await call(f.d,cfg,'items?layer=decided');
  assert.equal(history.body.items.length,0,'closing an ask without an answer does not create a History card');
  assert.equal(history.body.count,0,'the opened History count matches the cards it lists');
});

test('one answered item and one merely closed item have distinct quick and opened History counts',async()=>{
  const f=fake(),cfg=cfgOf(),closed='qitem-20261117000002-ffffffff';
  f.rows.set(DEC,{...f.rows.get(DEC),answers:[{text:'Yes',by:'maya@external',at:iso(day)}]});
  f.rows.set(closed,{...upd(closed,'Closed without an answer',iso(day)),humanIntent:'decision'});
  const quick=(await call(f.d,cfg,'items?layer=decided&count=1')).body;
  assert.equal(quick.count,2);assert.equal(quick.countScope,'closed-items');
  const opened=(await call(f.d,cfg,'items?layer=decided')).body;
  assert.deepEqual(opened.items.map((i)=>i.id),[DEC]);
  assert.equal(opened.count,1);
});

test('History count stays a floor when answers for others exceed the follow-read budget',async()=>{
  const f=fake(),cfg=cfgOf();
  for(let i=0;i<21;i++){
    const id=`qitem-20261220000000-${String(i).padStart(8,'0')}`;
    f.rows.set(id,{...upd(id,'Answer for another person',iso(i*1000)),humanIntent:'decision',
      sourceSession:'maya@external',destinationSession:'builder@team',tags:['human-answer'],
      replyTo:`qitem-20261220000000-${String(i+100).padStart(8,'0')}`});
  }
  const history=(await call(f.d,cfg,'items?layer=decided')).body;
  assert.equal(history.answeredForBounded,true);
  assert.equal(history.count,history.items.length);
  assert.equal(history.bounded,true,'unread answers keep the visible count a lower bound');
});
