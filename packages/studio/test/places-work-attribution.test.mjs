// Attribution in Work and Needs you:
// 1. Work › Done credited "Studio test: Sam click" (withdrawn by ops-agent, never answered) to "you": Who was the addressee. An ended item's
//    Who is who ended it and how (Core's closing step), or its recorded answerer.
// 2. Needs you said "TO DO" for a choice question. 3. History had long runs of bare "Blocked" / "Pending" lines.
// Invented records.
import test from 'node:test';import assert from 'node:assert/strict';
import {toItem} from '../server/places/lib/items.mjs';
import {table as tableTpl,endedWhoHtml as endedTpl,historyRuns} from '../web/places/work/view.mjs';
// These Work helpers return lit-html templates; the tests read the HTML they draw as text.
const table=(...a)=>toHtml(tableTpl(...a)),endedWhoHtml=(...a)=>toHtml(endedTpl(...a));
import {closersFor,closingStep} from '../server/places/work.mjs';
import {kindOf} from '../web/places/needs/index.mjs';
import { toHtml } from "./browser/tpl-string.mjs";   // the one template-to-string helper

const who={person:{entityId:'cus-owner'},people:[{id:'cus-alex',name:'Alex (QA)'}],agents:new Set(['ops-agent@team-rig','workshop-lead@nwx'])};
const ctx={href:(t)=>JSON.stringify(t)};
const ID='qitem-20261119060000-0123456789abcdef';
const row=(over={})=>({qitemId:ID,summary:'Studio test: Sam click',state:'done',tags:[],destinationSession:'cus-owner@external',
  sourceSession:'ops-agent@team-rig',closureReason:'canceled',tsUpdated:'2026-11-19T06:50:00Z',...over});
const whoCell=(h)=>[...h.matchAll(/<td class="hide-p">(.*?)<\/td>/g)][0][1];
const ME={kind:'you',address:'cus-owner@external'},OPS={kind:'agent',address:'ops-agent@team-rig',name:'ops-agent'};

test('the bug: a withdrawn item addressed to you, closed by ops-agent, never reads "you"',()=>{
  const it={...toItem(row(),{who}),closer:{actor:OPS,provenance:'transport:v1',reason:'canceled'}};
  const cell=whoCell(table([it],ctx));
  assert.ok(!/<b[^>]*>you<\/b>/.test(cell),'not credited to you: '+cell);
  assert.match(cell,/ops-agent/);assert.match(cell,/· canceled/);assert.ok(!/withdrawn/.test(cell),'one meaning, one word');
});

test('a recorded answer names its answerer: "you · answered" when you answered',()=>{
  const it=toItem(row({closureReason:'no-follow-on',answers:[{text:'A5',at:'2026-11-19T06:40:00Z',by:'cus-owner@external',recordedIdentity:{provenance:'principal:v1'}}]}),{who});
  const h=endedWhoHtml(it);assert.match(h,/<b[^>]*>you<\/b>/);assert.match(h,/answered/);
  const theirs=toItem(row({closureReason:'no-follow-on',answers:[{text:'B',at:'2026-11-19T06:40:00Z',by:'cus-alex@external',recordedIdentity:{provenance:'principal:v1'}}]}),{who});
  assert.match(endedWhoHtml(theirs),/Alex \(QA\)/);assert.ok(!/>you</.test(endedWhoHtml(theirs)));
});

test('a closer Core did not stamp reads a muted "not recorded", and the how still shows',()=>{
  const it={...toItem(row({closureReason:'superseded'}),{who}),closer:{actor:OPS,provenance:null,reason:'superseded'}};
  const h=endedWhoHtml(it);assert.match(h,/^<span class="muted">not recorded<\/span>/);assert.match(h,/· replaced/);
});

test('not read in time: "to you · not answered" only when the row carried its answers, else "to you · ended"; never bold "you"; others read "to <name> · ended"',()=>{
  assert.equal(endedWhoHtml(toItem(row({answers:[]}),{who})),'<span class="muted">to you · not answered</span>');
  assert.equal(endedWhoHtml(toItem(row(),{who})),'<span class="muted">to you · ended</span>','a compact row without answers says only that it ended');
  const theirs=endedWhoHtml(toItem(row({destinationSession:'workshop-lead@nwx'}),{who}));
  assert.match(theirs,/^<span class="muted">to .*workshop-lead.* · ended<\/span>$/,'never the bare addressee: '+theirs);
  assert.match(endedWhoHtml(toItem(row({destinationSession:'workshop-lead@nwx',answers:[]}),{who})),/^<span class="muted">to .*workshop-lead.* · not answered<\/span>$/,'the same rule as "to you"');
});

test('an answer whose identity Core did not stamp is still answered, never "to you · not answered"; it names the picked person as declared',()=>{
  const unstamped=toItem(row({closureReason:'no-follow-on',answers:[{text:'A5',at:'2026-11-19T06:40:00Z',by:'cus-owner@external'}]}),{who});
  const h=endedWhoHtml(unstamped);assert.ok(!/not answered/.test(h),h);assert.match(h,/^as <b[^>]*>you<\/b>/,h);assert.match(h,/answered/);
  const nobody=toItem(row({closureReason:'no-follow-on',answers:[{text:'A5',at:'2026-11-19T06:40:00Z',by:'cus-nameless@external'}]}),{who});
  assert.match(endedWhoHtml(nobody),/^<span class="muted">not recorded<\/span> .*· answered/,'a person with no name on record reads not recorded · answered');
  const viaHuman=toItem(row({closureReason:'no-follow-on',answers:[],humanAnswers:{q1:'a'}}),{who});
  assert.ok(!/not answered/.test(endedWhoHtml(viaHuman)),'humanAnswers alone still counts as answered');
});

test('open items and handed-on items are unchanged',()=>{
  assert.match(whoCell(table([toItem(row({state:'pending'}),{who})],ctx)),/<b[^>]*>you<\/b>/,'an open item for you is still yours');
  assert.match(whoCell(table([toItem(row({state:'handed-off',handedOffTo:'workshop-lead@nwx'}),{who})],ctx)),/→/);
});

test('closersFor: the step that ENDED it, bounded, cached by id + update time; an unreadable history is retried',async()=>{
  const hist=[{state:'pending',actorSession:'ops-agent@team-rig'},{state:'done',actorSession:'workshop-lead@nwx'},
    {state:'pending',actorSession:'daemon@kernel'},{state:'canceled',actorSession:'ops-agent@team-rig',identityProvenance:'transport:v1',closureReason:'canceled',ts:'2026-11-19T06:50:00Z'}];
  assert.equal(closingStep(hist).state,'canceled');assert.equal(closingStep([{state:'pending'}]),null);
  let calls=0,fail=true;
  const daemon=async(u)=>{calls++;if(u.includes('qitem-20261119060000-00000000000000ff'))return fail?{status:503,body:null}:{status:200,body:hist};return {status:200,body:{transitions:hist}};};
  const c={who},cache=new Map();
  const items=[toItem(row(),{who}),toItem(row({qitemId:'qitem-20261119060000-00000000000000ff'}),{who}),toItem(row({state:'pending',qitemId:'qitem-20261119060000-00000000000000aa'}),{who})];
  await closersFor(daemon,items,c,{cache});
  assert.equal(items[0].closer.actor.kind,'agent');assert.equal(items[0].closer.reason,'canceled');assert.equal(items[0].closer.provenance,'transport:v1');
  assert.equal(items[1].closer,undefined,'unreadable: no closer');assert.equal(items[2].closer,undefined,'open items are not read');
  assert.equal(calls,2);
  const again=[toItem(row(),{who}),toItem(row({qitemId:'qitem-20261119060000-00000000000000ff'}),{who})];fail=false;
  await closersFor(daemon,again,c,{cache});
  assert.equal(calls,3,'the cached one is not read again; the unreadable one is retried');assert.ok(again[0].closer&&again[1].closer);
  const many=Array.from({length:10},(_,n)=>toItem(row({qitemId:`qitem-20261119060000-${String(n).padStart(16,'0')}`}),{who}));calls=0;
  await closersFor(daemon,many,c,{cache:new Map(),max:3});assert.equal(calls,3,'at most max reads');
  const slow=async()=>new Promise((r)=>setTimeout(()=>r({status:200,body:hist}),400));const t0=Date.now();
  await closersFor(slow,Array.from({length:20},(_,n)=>toItem(row({qitemId:`qitem-20261119060001-${String(n).padStart(16,'0')}`}),{who})),c,{cache:new Map(),budgetMs:150});
  assert.ok(Date.now()-t0<400,'the list never waits past its budget');
});

test('closingStep: a note on a closed item (another "done" step by its author, no reason) never replaces who closed it and how',()=>{
  // Core's shape, read on local Core: done/no-follow-on by the closer, then done/null by whoever added a note.
  const hist=[{state:'pending',actorSession:'orchestrator@team-rig'},{state:'in-progress',actorSession:'ops-agent@team-rig'},
    {state:'canceled',actorSession:'ops-agent@team-rig',identityProvenance:'transport:v1',closureReason:'canceled',ts:'2026-11-19T06:50:00Z'},
    {state:'done',actorSession:'orchestrator@team-rig',identityProvenance:'transport:v1',closureReason:null,ts:'2026-11-19T07:00:00Z'}];
  const t=closingStep(hist);assert.equal(t.actorSession,'ops-agent@team-rig');assert.equal(t.closureReason,'canceled');
  const reopened=[{state:'done',actorSession:'a@x'},{state:'pending',actorSession:'b@x',transitionNote:'reopen'},{state:'done',actorSession:'c@x',closureReason:'no-follow-on'}];
  assert.equal(closingStep(reopened).actorSession,'c@x','a reopened then re-closed item names its last closer');
});

test('Needs you: a choice question is "Decide" even without Core\'s intent; no questions and no intent stays "To do"',()=>{
  assert.equal(kindOf({ask:{intent:null,questions:[{id:'q1',question:'Which?',options:[{id:'a',label:'A'},{id:'b',label:'B'}]}]}}),'Decide');
  assert.equal(kindOf({ask:{intent:null,questions:[]}}),'To do');
  assert.equal(kindOf({ask:{intent:'update',questions:[{id:'q1',question:'x',options:[]}]}}),'FYI','an update stays FYI');
});

test('history: a run of the same step by the same (or no) actor is one line with its count and first..last time',()=>{
  const runs=historyRuns([{state:'blocked',at:'2026-11-18T21:00:00Z'},{state:'blocked',at:'2026-11-18T22:00:00Z'},{state:'blocked',at:'2026-11-19T01:12:00Z'},
    {state:'pending',at:'2026-11-19T01:20:00Z'},{state:'done',at:'2026-11-19T02:00:00Z',by:'cus-owner@external',actor:ME,provenance:'principal:v1'}],{});
  assert.deepEqual(runs.map((r)=>[r.label,r.count,r.who]),[['Blocked',3,''],['Pending',1,''],['Done',1,'you']]);
  assert.equal(runs[0].to,'2026-11-19T01:12:00Z');
});

// The cache is shared by every viewer, so it must never hold a viewer-relative "you".
const SAM={person:{entityId:'cus-owner'},people:[{id:'cus-owner',name:'Sam'},{id:'cus-alex',name:'Alex (QA)'}],agents:new Set(['ops-agent@team-rig'])};
const ALEX={person:{entityId:'cus-alex'},people:SAM.people,agents:SAM.agents};
const samCanceled=[{transitionId:1,state:'pending',actorSession:'ops-agent@team-rig'},
  {transitionId:2,state:'canceled',actorSession:'cus-owner@external',identityProvenance:'principal:v1',closureReason:'canceled',ts:'2026-11-19T07:00:00Z'}];

test('two viewers, one shared cache: Sam sees "you · canceled", Alex sees "Sam · canceled", whichever views first',async()=>{
  const cache=new Map(),inflight=new Map();let calls=0;const daemon=async()=>{calls++;return {status:200,body:samCanceled};};
  const forSam=[toItem(row(),{who:SAM})];await closersFor(daemon,forSam,{who:SAM},{cache,inflight});
  assert.match(endedWhoHtml(forSam[0]),/<b[^>]*>you<\/b>.*· canceled/);
  const forS=[toItem(row(),{who:ALEX})];await closersFor(daemon,forS,{who:ALEX},{cache,inflight});
  assert.equal(calls,1,'the second viewer used the cache');assert.notEqual(forS[0].closer.actor.kind,'you');
  assert.match(endedWhoHtml(forS[0]),/^Sam .*· canceled/,'Sam\'s act, named for Alex');
  for(const v of cache.values())assert.ok(!('actor' in v)&&typeof v.actorSession==='string','the cache holds only Core\'s raw step');
});

test('an agents list unreadable on the first view does not freeze "someone" for later views',async()=>{
  const cache=new Map(),hist=[{state:'canceled',actorSession:'ops-agent@team-rig',identityProvenance:'transport:v1',closureReason:'canceled'}];
  const daemon=async()=>({status:200,body:hist});
  const noAgents={...who,agents:null};const a=[toItem(row(),{who:noAgents})];await closersFor(daemon,a,{who:noAgents},{cache,inflight:new Map()});
  // A seat Core proved (transport:v1) reads by its seat name even with the roster unreadable, never "someone".
  assert.match(endedWhoHtml(a[0]),/^<span title="ops-agent@team-rig">ops-agent<\/span> .*· canceled/);
  const b=[toItem(row(),{who})];await closersFor(daemon,b,{who},{cache,inflight:new Map()});assert.match(endedWhoHtml(b[0]),/^ops-agent .*· canceled/);
});

test('past the read cap: a cached item still gets its closer; an unread one reads "to <name> · ended", never its bare addressee',async()=>{
  const cache=new Map();const daemon=async()=>({status:200,body:samCanceled});
  const ids=Array.from({length:3},(_,n)=>`qitem-20261119070000-${String(n).padStart(16,'0')}`);
  await closersFor(daemon,[toItem(row({qitemId:ids[2]}),{who:SAM})],{who:SAM},{cache,inflight:new Map()});
  const list=ids.map((id)=>toItem(row({qitemId:id,destinationSession:'ops-agent@team-rig'}),{who:SAM}));
  await closersFor(daemon,list,{who:SAM},{cache,inflight:new Map(),max:1});
  assert.ok(list[0].closer,'read within the cap');assert.equal(list[1].closer,undefined,'past the cap, not cached');assert.ok(list[2].closer,'past the cap but cached');
  assert.match(endedWhoHtml(list[1]),/^<span class="muted">to .*ops-agent.* · ended<\/span>$/);
});

test('concurrent requests share one read in flight',async()=>{
  let calls=0;const daemon=async()=>{calls++;await new Promise((r)=>setTimeout(r,50));return {status:200,body:samCanceled};};
  const cache=new Map(),inflight=new Map();const a=[toItem(row(),{who:SAM})],b=[toItem(row(),{who:ALEX})];
  await Promise.all([closersFor(daemon,a,{who:SAM},{cache,inflight}),closersFor(daemon,b,{who:ALEX},{cache,inflight})]);
  assert.equal(calls,1);assert.equal(a[0].closer.actor.kind,'you');assert.notEqual(b[0].closer.actor.kind,'you');
});

test('closingStep orders by Core\'s transitionId when every step has one',()=>{
  const out=closingStep([{transitionId:3,state:'done',actorSession:'note@x'},{transitionId:1,state:'pending'},{transitionId:2,state:'canceled',actorSession:'ops-agent@team-rig'}]);
  assert.equal(out.actorSession,'ops-agent@team-rig','the first step of the trailing ended run, in Core\'s order');
});

// Work's list read an unprovenanced Slack answer as 'someone' in both views; only the
// item's own page and Decided applied the gateway's evidence. closersFor's history read now carries it.
test('closersFor: an ended Slack answer reads as the answerer, in Slack, in Work\'s list (addressee or not)',async()=>{
  const REPLY='qitem-human-answer-dba8126e71f373a5dcf4',ITEMX='qitem-20261119063845-000000000000000c';
  const hist=[{state:'pending',actorSession:'ops-agent@team-rig',transitionNote:'created'},
    {state:'pending',actorSession:'daemon@kernel',transitionNote:'slack-posted thread_ts=1 message_ts=1 channel=C0 human=cus-owner@external seat=ops-agent@team-rig'},
    {state:'done',actorSession:'cus-alex@external',transitionNote:'direct human reply received',closureReason:'no-follow-on'}];
  const reply={qitemId:REPLY,sourceSession:'cus-alex@external',replyTo:ITEMX,tags:['inbound',`reply-to:${ITEMX}`,'human-answer','slack-body:0123456789abcdef']};
  let replyReads=0;
  const daemon=async(p)=>p.endsWith('/transitions')?{status:200,body:hist}:p===`/api/queue/${REPLY}`?(replyReads++,{status:200,body:reply}):{status:404,body:null};
  const mk=(v)=>toItem(row({qitemId:ITEMX,closureReason:'no-follow-on',answers:[{text:'A6 pocket',at:'2026-11-20T06:21:25.840Z',by:'cus-alex@external',qitemId:REPLY}]}),{who:v});
  const cache=new Map();
  const forOwner=[mk(who)];await closersFor(daemon,forOwner,{who},{cache,inflight:new Map()});
  assert.match(endedWhoHtml(forOwner[0]),/^Alex \(QA\), in Slack <span[^>]*>· answered/,'the owner\'s view names the clicker: '+endedWhoHtml(forOwner[0]));
  const sWho={...who,person:{entityId:'cus-alex'},people:[{id:'cus-owner',name:'Sam'}]};
  const forS=[mk(sWho)];await closersFor(daemon,forS,{who:sWho},{cache,inflight:new Map()});
  assert.match(endedWhoHtml(forS[0]),/you<\/b>, in Slack|you, in Slack/,'her own view reads you, in Slack: '+endedWhoHtml(forS[0]));
  assert.equal(replyReads,1,'Core\'s data, cached once for every viewer');
  // Without the gateway's reply row the cross-person declaration is named "as", never "in Slack" or verified "by".
  const plain=[toItem(row({qitemId:'qitem-20261119063845-aaaaaaaaaaaaaaaa',closureReason:'no-follow-on',answers:[{text:'A5',at:'2026-11-20T06:21:25Z',by:'cus-alex@external',qitemId:'qitem-human-answer-bbbbbbbbbbbbbbbbbbbb'}]}),{who})];
  await closersFor(async(p)=>p.endsWith('/transitions')?{status:200,body:hist}:{status:404,body:null},plain,{who},{cache:new Map(),inflight:new Map()});
  assert.match(endedWhoHtml(plain[0]),/^as Alex \(QA\)/);
  assert.ok(!endedWhoHtml(plain[0]).includes('in Slack'));
});


// Work's list rows are Core LIST rows. Core attaches `answers` only on the item's own read (GET /api/queue/:id,
// routes/queue.js), and a compact list row also elides humanAnswers, so a real list row has no recorded answer at all. This test's rows are
// shaped like Core's: no answers on the row; the item read carries them.
test('closersFor on real-shaped Core list rows (no answers on the row): the item read supplies the answer; Slack names the answerer',async()=>{
  const REPLY='qitem-human-answer-dba8126e71f373a5dcf5',ITEMX='qitem-20261119063845-000000000000000d';
  const hist=[{state:'pending',actorSession:'ops-agent@team-rig',transitionNote:'created'},
    {state:'pending',actorSession:'daemon@kernel',transitionNote:'slack-posted thread_ts=1 message_ts=1 channel=C0 human=cus-owner@external seat=ops-agent@team-rig'},
    {state:'done',actorSession:'cus-alex@external',transitionNote:'direct human reply received',closureReason:'no-follow-on'}];
  const reply={qitemId:REPLY,sourceSession:'cus-alex@external',replyTo:ITEMX,tags:['inbound',`reply-to:${ITEMX}`,'human-answer','slack-body:0123456789abcdef']};
  const shown={qitemId:ITEMX,state:'done',answers:[{text:'A6 pocket',at:'2026-11-20T06:21:25.840Z',by:'cus-alex@external',qitemId:REPLY}],answersFrom:'this-daemon'};
  const reads=[];
  const daemon=async(p)=>{reads.push(p);return p.endsWith('/transitions')?{status:200,body:hist}:p===`/api/queue/${ITEMX}`?{status:200,body:shown}:p===`/api/queue/${REPLY}`?{status:200,body:reply}:{status:404,body:null};};
  const listRow=row({qitemId:ITEMX,closureReason:'no-follow-on',fieldsElided:['humanAnswers','humanQuestions']});   // as Core lists it
  const cache=new Map();
  const a=[toItem(listRow,{who})];assert.equal(a[0].ask.recorded,null,'a real list row has no recorded answer');
  await closersFor(daemon,a,{who},{cache,inflight:new Map()});
  assert.match(endedWhoHtml(a[0]),/^Alex \(QA\), in Slack <span[^>]*>· answered/,'the owner names the clicker: '+endedWhoHtml(a[0]));
  const sWho={...who,person:{entityId:'cus-alex'},people:[{id:'cus-owner',name:'Sam'}]};
  const b=[toItem(listRow,{who:sWho})];await closersFor(daemon,b,{who:sWho},{cache,inflight:new Map()});
  assert.match(endedWhoHtml(b[0]),/you<\/b>, in Slack|you, in Slack/,'her own view: '+endedWhoHtml(b[0]));
  assert.deepEqual(reads.filter((p)=>!p.endsWith('/transitions')).sort(),[`/api/queue/${ITEMX}`,`/api/queue/${REPLY}`].sort(),'one item read and one reply read, cached for every viewer');
  // Never posted by the gateway: no extra read at all, and the closer reads as before.
  reads.length=0;const noPost=hist.filter((t)=>t.actorSession!=='daemon@kernel');
  const c=[toItem(row({qitemId:'qitem-20261119063845-cccccccccccccccc',closureReason:'no-follow-on'}),{who})];
  await closersFor(async(p)=>{reads.push(p);return p.endsWith('/transitions')?{status:200,body:noPost}:{status:200,body:shown};},c,{who},{cache:new Map(),inflight:new Map()});
  assert.deepEqual(reads.filter((p)=>!p.endsWith('/transitions')),[],'no item read without the gateway post');assert.ok(!/in Slack/.test(endedWhoHtml(c[0])));
  // Posted, but the item read's answer has no gateway reply row behind it: not 'in Slack'.
  const d=[toItem(row({qitemId:ITEMX,closureReason:'no-follow-on'}),{who})];
  await closersFor(async(p)=>p.endsWith('/transitions')?{status:200,body:hist}:p===`/api/queue/${ITEMX}`?{status:200,body:shown}:{status:404,body:null},d,{who},{cache:new Map(),inflight:new Map()});
  assert.ok(!/in Slack/.test(endedWhoHtml(d[0])),endedWhoHtml(d[0]));
});
