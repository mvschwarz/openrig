// Core's stuck-sweep findings ("Stuck sweep: unclaimed-obligation on qitem-…", tag
// stuck-sweep-finding, addressed to the stuck row's destination) showed on Home, Needs you and Work. They're OpenRig's housekeeping, never a
// person's work: no list shows them, and none counts them as unreadable. Invented daemon.
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {handle as needs} from '../server/places/needs.mjs';import {_closeStores,_resetAgents} from '../server/places/lib/context.mjs';
import {toItem,systemRow} from '../server/places/lib/items.mjs';
const dirs=[];test.afterEach(()=>{_closeStores();_resetAgents();for(const d of dirs.splice(0))fs.rmSync(d,{recursive:true,force:true});});
const REAL={qitemId:'qitem-20261122000000-aaaaaaaaaaaaaaaa',state:'pending',summary:'Beta price: $29 a month?',sourceSession:'lead@harbor',destinationSession:'maya@external',tags:['tour'],tsCreated:'2026-11-22T00:00:00Z',tsUpdated:'2026-11-22T00:00:00Z'};
const SWEEP={qitemId:'qitem-20261122000100-bbbbbbbbbbbbbbbb',state:'pending',summary:'Stuck sweep: unclaimed-obligation on qitem-20261121000000-cccccccccccccccc (75 min)',sourceSession:'daemon@kernel',destinationSession:'maya@external',tags:['stuck-sweep-finding','stuck-sweep:unclaimed-obligation:qitem-20261121000000-cccccccccccccccc'],tsCreated:'2026-11-22T00:01:00Z',tsUpdated:'2026-11-22T00:01:00Z'};
test('a stuck-sweep finding is a system row: toItem gives nothing for it; an ordinary row is unchanged',()=>{
  assert.equal(systemRow(SWEEP),true);assert.equal(systemRow(REAL),false);assert.equal(systemRow({}),false);
  assert.equal(toItem(SWEEP),null);assert.ok(toItem(REAL)?.title);
  // The tag alone hides nothing; all three of Core's markers must agree.
  assert.equal(systemRow({...REAL,tags:['stuck-sweep-finding']}),false,'a real request tagged by hand stays');
  assert.equal(systemRow({...SWEEP,summary:'Please ship the beta'}),false,'the summary must be the sweep\'s');
  assert.equal(systemRow({...SWEEP,tags:['stuck-sweep-finding','stuck-sweep:unclaimed-obligation:qitem-20261121999999-dddddddddddddddd']}),false,'the dedup tag must name the qitem the summary names');
});
test('Needs you leaves a stuck-sweep finding out and does not call it unreadable',async()=>{
  const d=async(p)=>{const u=new URL(p,'http://d');
    if(u.pathname==='/api/team-operations/capabilities')return{status:200,body:{capabilities:{'needs-me.read':'supported'}}};
    if(u.pathname==='/api/attention')return{status:200,body:{readAt:'x',perspective:{basis:'chosen-here'},sources:[{source:'queue',state:'available'}],
      items:[{kind:'action',id:`queue:${REAL.qitemId}`},{kind:'action',id:`queue:${SWEEP.qitemId}`}]}};
    if(u.pathname==='/api/queue/list')return{status:200,body:[REAL,SWEEP]};
    if(u.pathname.startsWith('/api/queue/'))return{status:200,body:u.pathname.endsWith(SWEEP.qitemId)?SWEEP:REAL};
    return{status:404,body:null};};
  const x=fs.mkdtempSync(path.join(os.tmpdir(),'sysrows-'));dirs.push(x);
  let body;await needs({method:'GET',url:'http://x/api/places/needs/items'},{},{path:'items',viewer:{owner:true,entityId:'maya'},daemon:d,
    cfg:{daemon:`http://f-${path.basename(x)}`,dataDir:path.join(x,'data'),daemonId:'d-sys',roots:{work:x}},json:(_r,_s,b)=>{body=b;return true;}});
  assert.equal(body.known,true);
  const titles=(body.items??[]).map((i)=>i.title);
  assert.ok(titles.some((t)=>/Beta price/.test(t)),JSON.stringify(titles));
  assert.ok(!titles.some((t)=>/Stuck sweep/.test(t)),'no stuck-sweep item');
  assert.equal(body.unreadable??0,0,'not counted as unreadable');
});
test('Work and Home skip system rows without counting them unreadable (one rule, items.mjs systemRow)',()=>{
  const w=fs.readFileSync(new URL('../server/places/work.mjs',import.meta.url),'utf8');
  assert.ok(w.includes('if (!i) { if (!systemRow(r)) unreadableRows++; return null; }'));
  assert.ok(w.includes('items.push(it); } else if (!systemRow(r)) unreadable++; }'));
});
// Core 0.7.21's titles (queue-stuck-sweep.ts findingTitle / custodyHeadline / backlogTitle). An answered ask's
// 'couldn't be woken' finding, filed from the person to the person, showed in Studio's Needs you, hence the fallback.
const ID='qitem-20261121000000-cccccccccccccccc';
const F=(summary,dedup=`stuck-sweep:undelivered-wake:${ID}`)=>({...SWEEP,summary,sourceSession:'maya@external',tags:['stuck-sweep-finding',dedup,`recovery-for:${ID}`]});
test("Core 0.7.21's retitled findings are system rows too, with the same three-marker rule",()=>{
  assert.equal(systemRow(F(`Checked on ${ID}: its owner couldn't be woken (12 minutes)`)),true,'the person-to-person wake finding');
  assert.equal(systemRow(F(`Checked on ${ID}: nobody has picked it up in 75 minutes`,`stuck-sweep:unclaimed-obligation:${ID}`)),true);
  assert.equal(systemRow(F(`Custody not checked: no successor of ${ID} in this store (0 min)`,`stuck-sweep:successor-verification-required:${ID}`)),true);
  assert.equal(systemRow(F(`Custody not checked on host station-b-vm for ${ID} (3 min)`,`stuck-sweep:successor-verification-required:${ID}`)),true);
  assert.equal(toItem(F(`Checked on ${ID}: its owner couldn't be woken (12 minutes)`)),null);
  // near-misses stay visible
  assert.equal(systemRow(F(`Checked on qitem-20261121999999-dddddddddddddddd: its owner couldn't be woken (1 minute)`)),false,'the title must name the dedup tag\'s qitem');
  assert.equal(systemRow({...F(`Checked on ${ID}: its owner couldn't be woken (1 minute)`),tags:[`stuck-sweep:undelivered-wake:${ID}`]}),false,'no finding tag, no hiding');
  assert.equal(systemRow(F(`Checked on the staging site: looks fine`)),false,'a person\'s own "Checked on …" row stays');
});
test('the standing unclaimed-backlog notice is a system row; anything else under that tag is not',()=>{
  const B=(summary)=>({...SWEEP,summary,tags:['stuck-sweep-finding','stuck-sweep:unclaimed-backlog:maya@external']});
  assert.equal(systemRow(B('Checked on maya@external: 3 items nobody has picked up')),true);
  assert.equal(systemRow(B('Checked on maya@external: 1 item nobody has picked up')),true);
  assert.equal(systemRow(B('Please look at the backlog')),false);
  assert.equal(systemRow({...B('Checked on maya@external: 3 items nobody has picked up'),tags:['stuck-sweep:unclaimed-backlog:maya@external']}),false,'no finding tag');
});
test("an older Core's backlog notice ('Stuck sweep: unclaimed-backlog on <seat> (…)') is a system row only when the title names the tag's seat",()=>{
  const B=(summary,seat='seat-lead@fernwood')=>({...SWEEP,summary,tags:['stuck-sweep-finding',`stuck-sweep:unclaimed-backlog:${seat}`]});
  assert.equal(systemRow(B('Stuck sweep: unclaimed-backlog on seat-lead@fernwood (1 row, 42 min)')),true,'a backlog finding on its own seat');
  assert.equal(systemRow(B('Stuck sweep: unclaimed-backlog on other@fernwood (1 row, 42 min)')),false,'a different seat than the tag stays');
  assert.equal(systemRow({...B('Stuck sweep: unclaimed-backlog on seat-lead@fernwood (1 row)'),tags:['stuck-sweep:unclaimed-backlog:seat-lead@fernwood']}),false,'no finding tag');
});
