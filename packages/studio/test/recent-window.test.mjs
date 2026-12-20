// Studio's queue history reads show a recent window by default
// (14 days, then 90, then all, on demand); open items are never windowed. Core's own updatedSince filter does the windowing. The
// recorded-projects scan is cached. Invented records and an invented daemon.
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {windowOf,windowed,STEPS} from '../server/places/lib/window.mjs';
import {handle as work,cachedProjects} from '../server/places/work.mjs';import {handle as needs} from '../server/places/needs.mjs';
import {windowLine} from '../web/shell/window.mjs';
import {_closeStores,_resetAgents} from '../server/places/lib/context.mjs';
const dirs=[];test.afterEach(()=>{_closeStores();_resetAgents();for(const d of dirs.splice(0))fs.rmSync(d,{recursive:true,force:true});});
const NOW=Date.parse('2026-11-17T04:00:00Z');

test('the window: 14 by default, then 90, then all; since is that many days back; all has no lower bound',()=>{
  assert.deepEqual(STEPS,[14,90,'all']);
  assert.deepEqual(windowOf(null,NOW),{days:14,since:'2026-11-03T04:00:00.000Z',next:90,limit:200});
  assert.deepEqual(windowOf('90',NOW),{days:90,since:'2026-08-19T04:00:00.000Z',next:'all',limit:1000});
  assert.deepEqual(windowOf('all',NOW),{days:'all',since:null,next:null,limit:2000});
  assert.equal(windowed(new URLSearchParams('limit=2000'),windowOf(null,NOW)).get('limit'),'200','14 days reads the newest 200 closed items');
  assert.equal(windowOf('7',NOW).days,14,'only the three steps');
  assert.equal(windowed(new URLSearchParams('state=done'),windowOf(null,NOW)).get('updatedSince'),'2026-11-03T04:00:00.000Z');
  assert.equal(windowed(new URLSearchParams('state=done'),windowOf('all',NOW)).has('updatedSince'),false);
});

const OLD_OPEN={qitemId:'qitem-20260101000000-aaaaaaaa',summary:'Old open item',state:'pending',tags:['mission:m1'],destinationSession:'qa@x',tsUpdated:'2026-01-01T00:00:00Z'};
const NEW_DONE={qitemId:'qitem-20261116000000-bbbbbbbb',summary:'Recent done item',state:'done',tags:['mission:m1'],destinationSession:'qa@x',tsUpdated:new Date(Date.now()-86_400_000).toISOString()};   // a day ago, whenever this runs
const OLD_DONE={qitemId:'qitem-20260201000000-cccccccc',summary:'Old done item',state:'done',tags:['mission:m1'],destinationSession:'qa@x',tsUpdated:'2026-02-01T00:00:00Z'};
function daemon(rows=[OLD_OPEN,NEW_DONE,OLD_DONE]){const seen=[];const d=async(p)=>{const u=new URL(p,'http://d');
  if(u.pathname==='/api/queue/list'){seen.push(u.searchParams);let r=rows;
    for(const t of u.searchParams.getAll('tag'))r=r.filter((x)=>x.tags.includes(t));
    const st=u.searchParams.get('state');if(st)r=r.filter((x)=>st.split(',').includes(x.state));
    if(u.searchParams.get('activeOnly')==='1')r=r.filter((x)=>['pending','in-progress','blocked'].includes(x.state));
    const since=u.searchParams.get('updatedSince');if(since)r=r.filter((x)=>x.tsUpdated>=since);
    const dest=u.searchParams.get('destinationSession');if(dest)r=r.filter((x)=>x.destinationSession===dest);
    return{status:200,body:r};}
  if(u.pathname==='/api/team-operations/capabilities')return{status:200,body:{capabilities:{'needs-me.read':'supported'}}};
  if(u.pathname==='/api/attention')return{status:200,body:{readAt:'x',perspective:{basis:'chosen-here'},items:[],sources:[{source:'queue',state:'available'}]}};
  return{status:404,body:null};};return{d,seen};}
const cfgOf=()=>{const x=fs.mkdtempSync(path.join(os.tmpdir(),'recent-window-'));dirs.push(x);return{daemon:`http://fake-${path.basename(x)}`,dataDir:path.join(x,'data'),daemonId:'daemon-rw-01',roots:{work:x}};};
async function get(h,url,d,cfg,p){let body;await h({method:'GET',url},{},{path:p,viewer:{owner:true,entityId:'maya'},daemon:d,cfg,json:(_r,_s,b)=>{body=b;return true;}});return body;}

test('Work: a tag list reads every open item plus the closed ones inside the window; Show everything drops the bound',async()=>{
  const {d,seen}=daemon(),cfg=cfgOf();
  const b=await get(work,'http://x/api/places/work/list?mission=m1',d,cfg,'/list');
  assert.deepEqual(b.items.map((i)=>i.id).sort(),[OLD_OPEN.qitemId,NEW_DONE.qitemId].sort(),'old open stays; old closed is outside the window');
  assert.equal(b.window.days,14);assert.equal(b.window.next,90);
  assert.ok(seen.some((q)=>q.get('activeOnly')==='1'&&!q.has('updatedSince')),'open items: never windowed');
  assert.ok(seen.some((q)=>q.has('updatedSince')),'closed: Core\'s own updatedSince');
  seen.length=0;const all=await get(work,'http://x/api/places/work/list?mission=m1&window=all',d,cfg,'/list');
  assert.equal(all.items.length,3);assert.equal(all.window.days,'all');assert.equal(all.window.next,null);assert.ok(seen.every((q)=>!q.has('updatedSince')));
  assert.ok(seen.some((q)=>q.get('activeOnly')==='1'),'Show everything keeps the separate open read');
});

test('Work: Done is windowed; In flight and the tree are open-only and carry no window',async()=>{
  const {d,seen}=daemon(),cfg=cfgOf();
  const done=await get(work,'http://x/api/places/work/list?view=done',d,cfg,'/list');
  assert.deepEqual(done.items.map((i)=>i.id),[NEW_DONE.qitemId]);assert.equal(done.window.days,14);
  const fl=await get(work,'http://x/api/places/work/list?view=in-flight',d,cfg,'/list');assert.equal(fl.window,undefined);
  const tr=await get(work,'http://x/api/places/work/tree',d,cfg,'/tree');assert.equal(tr.window,undefined);
  assert.ok(!seen.slice(1).some((q)=>q.has('updatedSince')),'only Done asked for a window');
});

test('Needs you: Decided and Withdrawn read inside the window and say which',async()=>{
  const {d,seen}=daemon([]),cfg=cfgOf();
  const w=await get(needs,'http://x/api/places/needs/items?layer=withdrawn&window=90',d,cfg,'items');
  assert.equal(w.window.days,90);assert.ok(seen.some((q)=>q.get('state')==='canceled'&&q.has('updatedSince')));
  const dd=await get(needs,'http://x/api/places/needs/items?layer=decided',d,cfg,'items');
  assert.equal(dd.window.days,14);assert.ok(seen.some((q)=>q.get('state')==='done'&&q.has('updatedSince')));
  const cur=await get(needs,'http://x/api/places/needs/items',d,cfg,'items');assert.equal(cur.window,undefined,'what waits on you is never windowed');
});

test('the projects scan is served from the last answer, refreshed behind after 60 s; a failed refresh keeps it',async()=>{
  let scans=0;const ok=async()=>{scans++;return['nwx'];};const roots={work:`/r-${Math.random()}`};
  assert.deepEqual(await cachedProjects(roots,Date.now(),ok),['nwx']);assert.deepEqual(await cachedProjects(roots,Date.now(),ok),['nwx']);assert.equal(scans,1);
  const fail=async()=>{scans++;throw new Error('slow disk');};
  assert.deepEqual(await cachedProjects(roots,Date.now()+61_000,fail),['nwx'],'stale answer at once');
  await new Promise((r)=>setTimeout(r,0));assert.deepEqual(await cachedProjects(roots,Date.now(),ok),['nwx'],'the last answer survives a failed refresh');
});

test('the pages draw the shared line from the server\'s window, and the bounded shape matches it',()=>{
  assert.ok(windowLine({days:14,since:'x',next:90,bounded:null}).includes('Showing the last 14 days.'));
  assert.ok(windowLine({days:'all',since:null,next:null,bounded:{limit:2000}}).includes("Showing the newest 2,000. Older ones aren&#39;t listed here."));
  assert.ok(windowLine({days:14,since:'x',next:90,bounded:{limit:50}}).includes('Showing the newest 50.'));
  for(const f of ['../web/places/work/index.mjs','../web/places/needs/index.mjs']){const src=fs.readFileSync(new URL(f,import.meta.url),'utf8');
    assert.ok(src.includes('windowLine(d.window)'),f);assert.ok(!src.includes('windowHtml'),f+': one home for the words');}
});

test('Work: no network module, no Sent read at all (the host says network only when set up)',async()=>{
  const src=fs.readFileSync(new URL('../web/places/work/index.mjs',import.meta.url),'utf8');
  assert.ok(src.includes('if (ctx.has && !ctx.has("network")) return Promise.resolve({ ok: false, status: 404 });'));
});

test('a big Done stays small: 200 at 14 days with the cap said, more on Show older; open items keep their own full read',async()=>{
  const many=Array.from({length:250},(_,i)=>({qitemId:`qitem-20261116${String(i).padStart(6,'0')}-dddddddd`,summary:`Done ${i}`,state:'done',tags:['mission:m1'],destinationSession:'qa@x',tsUpdated:new Date(Date.now()-3_600_000-i*1000).toISOString()}));
  const {d,seen}=(()=>{const seen=[];return{seen,d:async(p)=>{const u=new URL(p,'http://d');if(u.pathname!=='/api/queue/list')return{status:404,body:null};seen.push(u.searchParams);
    let r=[OLD_OPEN,...many];if(u.searchParams.get('state'))r=r.filter((x)=>x.state===u.searchParams.get('state'));if(u.searchParams.get('activeOnly')==='1')r=r.filter((x)=>x.state==='pending');
    for(const t of u.searchParams.getAll('tag'))r=r.filter((x)=>x.tags.includes(t));return{status:200,body:r.slice(0,Number(u.searchParams.get('limit')))};}};})();
  const cfg=cfgOf();
  const done=await get(work,'http://x/api/places/work/list?view=done',d,cfg,'/list');
  assert.equal(done.items.length,200);assert.deepEqual(done.window.bounded,{limit:200});assert.equal(seen.at(-1).get('limit'),'200');
  const more=await get(work,'http://x/api/places/work/list?view=done&window=90',d,cfg,'/list');assert.equal(more.items.length,250);assert.equal(more.window.bounded,null);
  const tag=await get(work,'http://x/api/places/work/list?mission=m1',d,cfg,'/list');
  assert.ok(tag.items.some((i)=>i.id===OLD_OPEN.qitemId),'the old open item');assert.ok(seen.some((q)=>q.get('activeOnly')==='1'&&q.get('limit')==='2000'),'open: the full read');
  const src=fs.readFileSync(new URL('../web/places/work/index.mjs',import.meta.url),'utf8');assert.ok(src.includes('Reading the work…'));
});

test('a tag list\'s history read is closed-only before its cap, so 200 newer open rows never push out a recent Done',async()=>{
  const opens=Array.from({length:200},(_,i)=>({qitemId:`qitem-20261117${String(i).padStart(6,'0')}-eeeeeeee`,summary:`Open ${i}`,state:'pending',tags:['mission:m9'],destinationSession:'qa@x',tsUpdated:new Date(Date.now()-60_000-i).toISOString()}));
  const done={qitemId:'qitem-20261117999999-ffffffff',summary:'Recent done',state:'done',tags:['mission:m9'],destinationSession:'qa@x',tsUpdated:new Date(Date.now()-3_600_000).toISOString()};
  const seen=[];const d=async(p)=>{const u=new URL(p,'http://d');if(u.pathname!=='/api/queue/list')return{status:404,body:null};seen.push(u.searchParams);
    let r=[...opens,done];const st=u.searchParams.get('state');if(st)r=r.filter((x)=>st.split(',').includes(x.state));if(u.searchParams.get('activeOnly')==='1')r=r.filter((x)=>x.state==='pending');
    r=r.sort((a,b)=>b.tsUpdated.localeCompare(a.tsUpdated));return{status:200,body:r.slice(0,Number(u.searchParams.get('limit')))};};
  const b=await get(work,'http://x/api/places/work/list?mission=m9',d,cfgOf(),'/list');
  assert.ok(b.items.some((i)=>i.id===done.qitemId),'the recent Done is listed');assert.equal(b.items.length,201);
  assert.ok(seen.some((q)=>q.get('state')==='done,handed-off,canceled,failed,denied'&&q.get('limit')==='200'),'closed-only history, capped');
});
