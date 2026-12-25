// An agent's own work parked on the person (Core: state blocked, blockedOn = the person, the row still the agent's): Needs you shows it,
// and the person's reply there is what the agent is waiting for. It goes as Core's resolve (the row back to in-progress with the person's
// words as its note, and the agent nudged with them), never an audit-only note that tells nobody. Any other open
// card's reply stays a note. Invented daemon.
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {handle as needs} from '../server/places/needs.mjs';import {_closeStores,_resetAgents} from '../server/places/lib/context.mjs';
import {PARK_WORDS} from '../web/places/needs/index.mjs';
const dirs=[];test.afterEach(()=>{_closeStores();_resetAgents();for(const d of dirs.splice(0))fs.rmSync(d,{recursive:true,force:true});});
const PARK='qitem-20261213054000-aaaaaaaa',FYI='qitem-20261213054001-bbbbbbbb',ELSE='qitem-20261213054002-cccccccc';
function fake(){const rows=new Map([
  // The shape Core holds for a seat that parked its own work on the person: destination the seat, blockedOn the person, no humanIntent.
  [PARK,{qitemId:PARK,summary:'Which region should the build use?',state:'blocked',blockedOn:'maya@external',destinationSession:'builder@team',sourceSession:'builder@team',tags:[],tsUpdated:'2026-12-13T05:40:00Z'}],
  [FYI,{qitemId:FYI,summary:'Disk is low',state:'pending',destinationSession:'maya@external',sourceSession:'ops@team',tags:[],tsUpdated:'2026-12-13T05:40:00Z',humanIntent:'update'}],
  [ELSE,{qitemId:ELSE,summary:'Parked on someone else',state:'blocked',blockedOn:'sam@external',destinationSession:'builder@team',sourceSession:'builder@team',tags:[],tsUpdated:'2026-12-13T05:40:00Z'}]]);
  const posts=[];
  const mine=(r)=>(r.destinationSession==='maya@external'&&r.state==='pending')||(r.state==='blocked'&&r.blockedOn==='maya@external');
  const d=async(p)=>{const u=new URL(p,'http://d');
    if(u.pathname==='/api/team-operations/capabilities')return{status:200,body:{capabilities:{'needs-me.read':'supported'}}};
    if(u.pathname==='/api/attention')return{status:200,body:{readAt:'x',perspective:{basis:'chosen-here'},items:[...rows.values()].filter(mine).map((r)=>({id:`queue:${r.qitemId}`,kind:'action',asker:r.sourceSession,revision:r.decisionRevision})),sources:[{source:'queue',state:'available'}]}};
    if(u.pathname==='/api/queue/list'){let o=[...rows.values()];const dd=u.searchParams.get('destinationSession');if(dd)o=o.filter((r)=>r.destinationSession===dd);return{status:200,body:o};}
    const m=u.pathname.match(/^\/api\/queue\/([^/]+)(\/transitions)?$/);if(m){const r=rows.get(decodeURIComponent(m[1]));if(!r)return{status:404,body:null};return m[2]?{status:200,body:[]}:{status:200,body:r};}
    return{status:404,body:null};};
  d.post=async(p,b)=>{posts.push(b);
    // Core's resolve: only a row blocked on a person (or a typed gate); it un-parks to in-progress and clears blockedOn.
    if(b.verb==='resolve'){const r=rows.get(b.qitemId);if(r.state!=='blocked')return{status:409,body:{error:'qitem_not_leg1_parked'}};rows.set(r.qitemId,{...r,state:'in-progress',blockedOn:null});}
    return{status:200,body:{ok:true}};};
  return{d,rows,posts};}
const cfgOf=()=>{const x=fs.mkdtempSync(path.join(os.tmpdir(),'park-reply-'));dirs.push(x);return{daemon:`http://f-${path.basename(x)}`,dataDir:path.join(x,'data'),daemonId:'d-park',roots:{work:x}};};
async function call(d,cfg,{method='GET',p,body}){const r={};await needs({method,url:`http://x/api/places/needs/${p}`,body},{},{path:p,viewer:{owner:true,entityId:'maya'},daemon:d,cfg,json:(_r,c,b)=>{r.code=c;r.body=b;return true;},readBody:async(q)=>JSON.stringify(q.body??{})});return r;}

test('a reply to work an agent parked on this person resumes it: Core resolve with the words, the row back in progress',async()=>{
  const {d,rows,posts}=fake(),cfg=cfgOf();
  const r=await call(d,cfg,{method:'POST',p:'reply',body:{viewKey:'maya',id:PARK,text:'Use eu-west.',operationId:'op-park-0123456789'}});
  assert.equal(r.code,200,JSON.stringify(r.body));assert.equal(r.body.ok,true);assert.equal(r.body.kind,'resumed');
  const p=posts.at(-1);assert.equal(p.verb,'resolve','never annotate, which tells nobody');assert.equal(p.decision,'Use eu-west.');assert.equal(p.qitemId,PARK);
  assert.equal(p.actorSession,'maya@external');assert.equal(p.auditNotes.operationId,'op-park-0123456789');assert.equal(p.hostId,undefined);
  assert.equal(rows.get(PARK).state,'in-progress');
  // The same operation again (a lost answer, a second tab): answered from Studio's receipt, never a second resolve.
  const again=await call(d,cfg,{method:'POST',p:'reply',body:{viewKey:'maya',id:PARK,text:'Use eu-west.',operationId:'op-park-0123456789'}});
  assert.equal(again.body.ok,true);assert.equal(again.body.kind,'resumed');assert.equal(posts.filter((x)=>x.verb==='resolve').length,1);
});

test('the park ended between the read and the send: the card changed, in words, and the words can be sent again',async()=>{
  const {d,rows,posts}=fake(),cfg=cfgOf(),post=d.post;
  // Core's own refusal (its error code and its developer sentence), as the action route answers it.
  d.post=async(p,b)=>{if(b.verb==='resolve'){posts.push(b);rows.set(PARK,{...rows.get(PARK),state:'in-progress',blockedOn:null});return{status:409,body:{error:'qitem_not_leg1_parked',message:'verb=resolve requires state=blocked on a human seat or a well-formed external:, fold: or auth: gate'}};}return post(p,b);};
  const r=await call(d,cfg,{method:'POST',p:'reply',body:{viewKey:'maya',id:PARK,text:'Use eu-west.',operationId:'op-park-late-012345'}});
  assert.equal(r.code,409);assert.equal(r.body.outcome,'changed');assert.equal(r.body.why,"This changed since you opened it, so your reply wasn't sent. Read it again, then send.");
  assert.ok(!/verb=|blocked on a human seat/.test(r.body.why),'never Core\'s own sentence');
});

test('every other open card still takes a note; a park on someone else takes this person\'s reply too (no walls inside)',async()=>{
  const {d,posts}=fake(),cfg=cfgOf();
  let r=await call(d,cfg,{method:'POST',p:'reply',body:{viewKey:'maya',id:FYI,text:'Thanks',operationId:'op-fyi-0123456789'}});
  assert.equal(r.body.kind,'note');assert.equal(posts.at(-1).verb,'annotate');
  r=await call(d,cfg,{method:'POST',p:'reply',body:{viewKey:'maya',id:ELSE,text:'hi',operationId:'op-else-012345678'}});
  assert.equal(r.code,200,JSON.stringify(r.body));assert.equal(posts.at(-1).verb,'resolve','it resumes the agent: Core records who answered, on whose park');assert.equal(posts.at(-1).actorSession,'maya@external');
});

test('an open update whose card carried no revision still takes a note, though Core now has one',async()=>{
  const {d,rows,posts}=fake(),cfg=cfgOf();
  rows.set(FYI,{...rows.get(FYI),decisionRevision:'rev-1'});
  const r=await call(d,cfg,{method:'POST',p:'reply',body:{viewKey:'maya',id:FYI,text:'Thanks',operationId:'op-fyi-norev-0123',revision:null}});
  assert.equal(r.code,200,JSON.stringify(r.body));assert.equal(r.body.kind,'note');assert.equal(posts.at(-1).verb,'annotate');
});

test('a null-revision reply to an update that is now a park on this person is refused as changed, and nothing is resolved',async()=>{
  const {d,rows,posts}=fake(),cfg=cfgOf();
  rows.set(FYI,{...rows.get(FYI),state:'blocked',blockedOn:'maya@external',destinationSession:'builder@team',decisionRevision:'rev-2'});
  const r=await call(d,cfg,{method:'POST',p:'reply',body:{viewKey:'maya',id:FYI,text:'Thanks',operationId:'op-fyi-park-0123456',revision:null}});
  assert.equal(r.code,409,JSON.stringify(r.body));assert.equal(r.body.outcome,'changed');
  assert.ok(!posts.some((x)=>x.verb==='resolve'||x.verb==='annotate'));
});

test('a null-revision reply to a card that is not an update is refused when Core has a revision',async()=>{
  const {d,rows,posts}=fake(),cfg=cfgOf();
  rows.set(ELSE,{...rows.get(ELSE),decisionRevision:'rev-9'});
  const r=await call(d,cfg,{method:'POST',p:'reply',body:{viewKey:'maya',id:ELSE,text:'hi',operationId:'op-else-norev-01234',revision:null}});
  assert.equal(r.code,409,JSON.stringify(r.body));assert.equal(r.body.outcome,'changed');
  assert.equal(posts.length,0);
});

test('the words: the card says the reply reaches the agent, and the sent line says who was told',()=>{
  assert.equal(PARK_WORDS.line('builder'),'Waiting on you. Your reply goes to builder, and it picks the work back up.');
  assert.equal(PARK_WORDS.resumed('builder'),'Sent to builder, who picks the work back up');
  assert.equal(PARK_WORDS.talk('builder'),"Or talk it over in builder's conversation →");
});
