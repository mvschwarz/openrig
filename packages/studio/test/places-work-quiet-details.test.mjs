// Less noise in Work:
// Review in the stage bar whenever a review assignment is linked; no 'Binding not verified'; 'How you'll know' first sentence, the rest behind
// 'More'; 'Against:' behind the same 'More'; no '(as recorded)', one quiet line under Plan and proof; an origin request's page says
// 'Started: <slice> →' and the same 'Ended here' line; no After line without a recorded order; identical consecutive history lines read
// as one. Invented records.
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {handle} from '../server/places/work.mjs';import {slicePage,stageWords} from './browser/work-plan-static.mjs';
import {_closeStores,_resetAgents} from '../server/places/lib/context.mjs';
const dirs=[];test.afterEach(()=>{_closeStores();_resetAgents();for(const d of dirs.splice(0))fs.rmSync(d,{recursive:true,force:true});});
const ctx={href:(t)=>JSON.stringify(t),lead:'lead@nwx'};
const slice=(over={})=>({key:'a',id:'NW.0.1.1',title:'Print readiness',stage:{key:'build',states:{pending:1}},deps:null,
  rows:[{id:'R1',text:'Print waits.',status:'proven',observable:'Print stays off until every photo shows. A slow photo keeps it off for up to 10 s.',against:'build 4f2a9c1',how:'Checked on ws01.'},
    {id:'R2',text:'Clean up.',status:'not-yet',observable:'Nothing is left behind'}],
  counts:{proven:1,current:2,original:2},planBasis:{record:'Find out whether the sheet stays ready',item:null},...over});
const page=(s)=>slicePage({mission:{id:'photo',title:'Photo sheet'},slice:s},ctx);

test('Review shows when a review assignment was linked, including completed reviews',()=>{
  const bar=(h)=>/<div class="loop"[^>]*>(.*?)<\/div>/.exec(h)[1];
  const b=bar(page(slice()));
  assert.ok(!b.includes('Review'),'not in review: Plan · Build · Prove · Done');
  assert.ok(!b.includes('class="na"'),'no greyed step that reads as skipped');
  assert.match(b,/✓ Plan<\/span><span class="nw" aria-current="step">Build<\/span><span class="">Prove<\/span><span class="">Done<\/span>/);
  const r=bar(page(slice({stage:{key:'review',reviews:[]}})));
  assert.match(r,/✓ Build<\/span><span class="nw" aria-current="step">Review<\/span>/,'in review: it is the current step');
  assert.ok(bar(page(slice({stage:{key:'done'}}))).includes('✓ Done')&&!bar(page(slice({stage:{key:'done'}}))).includes('Review'));
  assert.match(bar(page(slice({stage:{key:'prove'},reviewLinked:true}))),/✓ Review/);
  assert.match(bar(page(slice({stage:{key:'done'},reviewLinked:true}))),/✓ Review/);
});

test('no binding line, no (as recorded); one quiet line under Plan and proof',()=>{
  const h=page(slice());
  assert.ok(!h.includes('Binding not verified'));assert.ok(!h.includes('as recorded)'));
  assert.match(h,/>Proven</);assert.match(h,/<p class="sub">1 of 2 proven<\/p>/);
  assert.equal(h.split('Verdicts as the team recorded them.').length-1,1,'said once');
  assert.match(h,/<h3 class="h3s">Plan and proof<\/h3>.*?<\/div>\s*<p class="sub">Verdicts as the team recorded them\.<\/p>/s,'right under the heading');
  assert.equal(stageWords({stage:{key:'done'}}),'Done');
  assert.ok(!page(slice({rows:[],requirementsRaw:'Some notes'})).includes('Verdicts as the team'),'no verdicts, no line');
});

test('How you’ll know shows its first sentence; the rest and Against sit behind one Details for checking',()=>{
  const h=page(slice());
  const r1=/<tr id="R1">(.*?)<\/tr>/s.exec(h)[1];
  assert.ok(r1.includes("How you'll know: Print stays off until every photo shows.</span>"),'first sentence');
  const more=/<details class="more"><summary class="sub">Details for checking<\/summary>(.*?)<\/details>/s.exec(r1);
  assert.ok(more,'one More');assert.equal(r1.split('<details').length-1,1,'only one per row');
  assert.ok(more[1].includes('A slow photo keeps it off for up to 10 s.'),'the rest behind More');
  assert.ok(more[1].includes('Against: build 4f2a9c1'),'Against behind the same More');
  assert.ok(!r1.replace(more[0],'').includes('Against'),'never outside it');
  assert.ok(r1.includes('Checked on ws01.'),'How stays in the proof cell');
  const r2=/<tr id="R2">(.*?)<\/tr>/s.exec(h)[1];
  assert.ok(r2.includes("How you'll know: Nothing is left behind</span>")&&!r2.includes('<details'),'one sentence, nothing else: no More');
});

test('no After line unless an order is recorded',()=>{
  assert.ok(!page(slice()).includes('Order not recorded'));assert.ok(!/<span class="lab">After<\/span>/.test(page(slice())));
  assert.ok(/<span class="lab">After<\/span>/.test(page(slice({deps:[{key:'b',title:'Browser preview'}],depsSource:'slice.yaml'}))),'a recorded order still shows');
  assert.ok(/Order recorded two ways/.test(page(slice({deps:null,depsConflict:{yaml:['b'],spec:['c']}}))),'a conflict still shows');
});

test('identical consecutive history lines read as one (a run of the same step is one line with its count)',async()=>{
  const {historyRuns}=await import('../web/places/work/view.mjs');
  const src=fs.readFileSync(new URL('../web/places/work/index.mjs',import.meta.url),'utf8');
  assert.ok(src.includes('historyRuns(d.history, i, d.ending)'),'the item page renders history through historyRuns (with how the item ended)');
  const h=(state,at)=>({state,at,by:null});
  const runs=historyRuns([h('pending','2026-11-16T00:50:00Z'),h('pending','2026-11-16T00:50:00Z'),h('pending','2026-11-16T00:51:00Z'),h('done','2026-11-16T01:00:00Z'),h('pending','2026-11-16T01:05:00Z')],{});
  assert.deepEqual(runs.map((r)=>[r.label,r.count]),[['Pending',3],['Done',1],['Pending',1]],'a later repeat after a change stays its own line');
  assert.equal(runs[0].from,'2026-11-16T00:50:00Z');assert.equal(runs[0].to,'2026-11-16T00:51:00Z','first and last time of the run');
});

// the item route finds the ONE slice whose Plan basis names this item, only in the item's own tagged missions.
function fixture(spec,extra={}){const root=fs.mkdtempSync(path.join(os.tmpdir(),'quiet-details-'));dirs.push(root);
  const y='schema: openrig.mission/v0alpha1\nmetadata:\n  id: NW.0.1\n  title: Photo sheet\ncomposition:\n  slices:\n    - ref: slices/a/slice.yaml\n    - ref: slices/b/slice.yaml\n';
  const files={'nwx/project.yaml':'schema: openrig.project/v0alpha1\nmetadata:\n  id: nwx\n  name: Northwind\n','nwx/missions/photo/mission.yaml':y,'nwx/missions/photo/SPEC.md':'# Photo sheet\n',
    'nwx/missions/photo/slices/a/SPEC.md':spec,'nwx/missions/photo/slices/b/SPEC.md':'---\nid: NW.0.1.2\n---\n# Browser preview\n',...extra};
  for(const[p,s]of Object.entries(files)){fs.mkdirSync(path.dirname(path.join(root,p)),{recursive:true});fs.writeFileSync(path.join(root,p),s);}
  return{daemon:'http://invented',dataDir:path.join(root,'.data'),daemonId:'invented-quiet',roots:{work:root}};}
const REQ='qitem-20261115223046-000000000000000a',OTHER='qitem-20261116000000-0123456789abcdef';
const basis=(rec)=>`---\nid: NW.0.1.1\n---\n# Print readiness\n## Requirements\n- R1 Print waits.\n## Plan basis\nRecord: ${rec}\nApplies to: R1\n`;
const row=(over={})=>({qitemId:REQ,summary:'Find out whether the photo sheet stays ready to print',state:'done',tags:['project:nwx','mission:NW.0.1'],destinationSession:'workshop-lead@nwx',sourceSession:'owner@nwx',
  closureReason:'no-follow-on',resolution:'The photo sheet now waits for displayed photos before Print. Native cancel still needs a check.',...over});
async function item(cfg,r,children=[]){let body;await handle({method:'GET',url:`http://x/api/places/work/item/${REQ}`},{},{path:`/item/${REQ}`,viewer:{owner:true,entityId:'maya'},cfg,json:(_r,_s,b)=>{body=b;return true;},
  daemon:async(p)=>{const u=new URL(p,'http://fake');if(u.pathname===`/api/queue/${REQ}`)return{status:200,body:r};if(u.pathname==='/api/queue/list')return{status:200,body:children};return{status:404,body:null};}});return body;}

test('the origin request names the slice it started and how it ended; anything unclear stays "not in a slice"',async()=>{
  let b=await item(fixture(basis(`the print-readiness ask in ${REQ}`)),row());assert.equal(b.ok,true,b.why);
  assert.deepEqual(b.startedSlice,{slice:'a',title:'Print readiness',mission:'NW.0.1',project:'nwx',ending:{reason:'no-follow-on',resolution:'The photo sheet now waits for displayed photos before Print. Native cancel still needs a check.'}});
  b=await item(fixture(basis(`the print-readiness ask in ${REQ}`)),row({state:'in-progress',closureReason:null,resolution:null}));
  assert.deepEqual(b.startedSlice,{slice:'a',title:'Print readiness',mission:'NW.0.1',project:'nwx'},'still open: the slice, no ending');
  b=await item(fixture(basis(`${REQ} and ${OTHER}`)),row());assert.equal(b.startedSlice,undefined,'a citation naming two items is not this item\'s');
  b=await item(fixture(basis(`see GEN-0002, from ${REQ}`)),row());assert.equal(b.startedSlice,undefined,'another short reference: ambiguous');
  b=await item(fixture('---\nid: NW.0.1.1\n---\n# Print readiness\n## Notes\nMentions '+REQ+' in passing.\n'),row());assert.equal(b.startedSlice,undefined,'a mention is not a plan basis');
  b=await item(fixture(basis(REQ),{'nwx/missions/photo/slices/b/SPEC.md':basis(REQ).replace('NW.0.1.1','NW.0.1.2').replace('Print readiness','Browser preview')}),row());
  assert.equal(b.startedSlice,undefined,'two slices cite it: neutral, never a guess');
  // One remaining hit is unique only when the scope was read completely.
  b=await item(fixture(basis(REQ),{'nwx/missions/photo/slices/b/SPEC.md':basis(REQ)+'x'.repeat(512*1024+1)}),row());
  assert.equal(b.startedSlice,undefined,'another SPEC too large to read could cite it too: neutral, never Started: A');
  b=await item(fixture(basis(REQ),{'nwx/missions/photo2/mission.yaml':'schema: openrig.mission/v0alpha1\nmetadata:\n  id: NW.0.1\n  title: Photo copy\n','nwx/missions/photo2/slices/a/SPEC.md':'# x\n'}),row());
  assert.equal(b.startedSlice,undefined,'two folders claim the mission id: ambiguous, neutral');
  b=await item(fixture(basis(REQ)),row({tags:['project:nwx','mission:NW.0.1','mission:../up']}));assert.equal(b.startedSlice,undefined,'an unusable mission tag: incomplete scope, neutral');
  {const cfg=fixture(basis(REQ));fs.rmSync(path.join(cfg.roots.work,'nwx/missions/photo/slices/b/SPEC.md'));
    b=await item(cfg,row());assert.equal(b.startedSlice?.slice,'a','a slice with no SPEC at all is absent, not unreadable: Started: A stays');}
  b=await item(fixture(basis(REQ)),row({tags:['project:nwx']}));assert.equal(b.startedSlice,undefined,'no mission tag: nothing is scanned');
  b=await item(fixture(basis(REQ)),row({tags:['project:nwx','mission:NW.9.9']}));assert.equal(b.startedSlice,undefined,'only the item\'s own missions');
  b=await item(fixture(basis(REQ)),row({tags:['project:nwx','mission:NW.0.1','mission:NW.7.7']}));assert.equal(b.startedSlice,undefined,'a second tagged mission that does not resolve (missing, or its manifest unreadable) is not proven absent: neutral');
});

test('the item page shows Started: <slice> → in place of "not in a slice", and the Ended here line under its state',()=>{
  const src=fs.readFileSync(new URL('../web/places/work/index.mjs',import.meta.url),'utf8');
  assert.ok(src.includes('Started: ${gi("slice")}${started.title} →</a>'), "Started: <slice> → (a template part: escaped by lit-html)");
  // The state chip sits beside the title, and the Ended here line follows straight under them.
  assert.ok(src.includes('${itemChip(i)}${'));
  assert.ok(src.includes('</div>${\n      d.startedSlice?.ending && !d.ending ? legacy(endingHtml(d.startedSlice.ending, ctx, itemNames(i, d.history ?? []))) : ""}'));
});

// An origin row in this exact shape has no tags; its children record request/project/mission membership.
test('an untagged origin uses only explicit request-linked children and incomplete scope stays neutral',async()=>{
  const child={qitemId:OTHER,tags:[`request:${REQ}`,'project:nwx','mission:NW.0.1']};
  let b=await item(fixture(basis(REQ)),row({tags:[]}),[child]);assert.equal(b.startedSlice?.slice,'a');
  b=await item(fixture(basis(REQ)),row({tags:[]}),[{...child,tags:['project:nwx','mission:NW.0.1']}]);assert.equal(b.startedSlice,undefined,'unlinked list rows cannot supply scope');
  b=await item(fixture(basis(REQ)),row({tags:[]}),Array.from({length:61},()=>child));assert.equal(b.startedSlice,undefined,'child read hit its cap');
  b=await item(fixture(basis(REQ)),row({tags:['project:nwx','mission:NW.0.1','mission:two','mission:three','mission:four']}));assert.equal(b.startedSlice,undefined,'more than three missions: no partial answer');
  const extra={};for(let i=0;i<60;i++)extra[`nwx/missions/photo/slices/extra${i}/SPEC.md`]='# Notes\n';
  b=await item(fixture(basis(REQ),extra),row());assert.equal(b.startedSlice,undefined,'more than 60 slice folders: no partial answer');
  b=await item(fixture(basis(REQ)),row({tags:[]}),[child,{...child,tags:[`request:${REQ}`,'project:other','mission:NW.0.1']}]);assert.equal(b.startedSlice,undefined,'conflicting project scope');
});

// Exercise actual non-root filesystem errors, not only the reader's already-classified oversized result.
test('denied SPEC traversal and denied slice enumeration cannot establish a unique origin',async()=>{
  for(const mode of ['file','directory','listing']){
    const cfg=fixture(basis(REQ),{'nwx/missions/photo/slices/b/SPEC.md':basis(REQ)});
    let target=path.join(cfg.roots.work,'nwx/missions/photo/slices/b',mode==='file'?'SPEC.md':'');
    if(mode==='listing'){
      const dir=path.join(cfg.roots.work,'nwx/missions/other');fs.mkdirSync(path.join(dir,'slices/x'),{recursive:true});
      fs.writeFileSync(path.join(dir,'mission.yaml'),'schema: openrig.mission/v0alpha1\nmetadata:\n  id: OTHER\n');
      fs.writeFileSync(path.join(dir,'slices/x/SPEC.md'),basis(REQ));
      fs.writeFileSync(path.join(cfg.roots.work,'nwx/missions/photo/slices/b/SPEC.md'),'# Unrelated notes\n');
      target=path.join(dir,'slices');
    }
    fs.chmodSync(target,0o000);
    try{const b=await item(cfg,row({tags:['project:nwx','mission:NW.0.1',...(mode==='listing'?['mission:other']:[])]}));assert.equal(b.startedSlice,undefined,mode+' leaves scoped evidence unread');}
    finally{fs.chmodSync(target,mode==='file'?0o600:0o700);}
  }
});

test('a denied tagged mission manifest or directory never makes the other match unique',async()=>{
  for(const mode of ['manifest','directory','folder']){
    const cfg=fixture(basis(REQ)),dir=path.join(cfg.roots.work,'nwx/missions/other');
    fs.mkdirSync(path.join(dir,'slices/a'),{recursive:true});fs.writeFileSync(path.join(dir,'mission.yaml'),'schema: openrig.mission/v0alpha1\nmetadata:\n  id: M.other\n');fs.writeFileSync(path.join(dir,'slices/a/SPEC.md'),basis(REQ));
    const blocked=mode==='manifest'?path.join(dir,'mission.yaml'):dir;fs.chmodSync(blocked,0o000);
    try{const b=await item(cfg,row({tags:['project:nwx','mission:NW.0.1','mission:'+(mode==='folder'?'other':'M.other')]}));assert.equal(b.startedSlice,undefined,mode+' keeps scoped search incomplete');}
    finally{fs.chmodSync(blocked,mode==='manifest'?0o600:0o700);}
  }
});

// A network request's steps Core's daemon relayed never read "by OpenRig".
test("history: a network request names the agent that answered, never OpenRig; other relayed steps name no doer; other items unchanged", async () => {
  const { historyRuns } = await import('../web/places/work/view.mjs');
  const d = (state, at) => ({ state, at, by: true, actor: 'daemon@kernel', provenance: null });
  const sent = historyRuns([d('pending', '2026-12-06T09:51:33Z'), d('blocked', '2026-12-06T09:51:34Z'), d('done', '2026-12-06T09:53:06Z')], { network: { from: null, to: 'bench-answer' } }, { reason: 'no-follow-on' });
  assert.deepEqual(sent.map((r) => [r.label, r.who]), [['Pending', ''], ['Blocked', ''], ['Done', 'bench-answer']]);
  const received = historyRuns([d('pending', '2026-12-06T10:01:05Z'), d('pending', '2026-12-06T10:01:06Z')], { network: { from: 'benchhelper-lead' } });
  assert.deepEqual(received.map((r) => [r.label, r.who, r.count]), [['Pending', '', 2]], 'never "Pending by OpenRig (2 times)"');
  // A request that closed WITHOUT an answer (canceled: withdrawn, or a removed machine) also ends in state done;
  // its agent did nothing, so it never reads "Done by <agent>". Nor when how it ended isn't known.
  const removed = historyRuns([d('pending', '2026-12-06T09:31:40Z'), d('done', '2026-12-06T09:56:54Z')], { network: { from: null, to: 'workshop-lead' } },
    { reason: 'canceled', resolution: 'Not answered: workshop-lead left Bench because the machine it ran on was removed. Ask another agent on Bench.' });
  assert.deepEqual(removed.map((r) => [r.label, r.who]), [['Pending', ''], ['Done', '']], 'closed without an answer: never "Done by workshop-lead"');
  assert.deepEqual(historyRuns([d('done', '2026-12-06T09:53:06Z')], { network: { from: null, to: 'bench-answer' } }).map((r) => r.who), [''], 'how it ended not known: "Done" alone');
  const unknown = historyRuns([d('done', '2026-12-06T09:53:06Z')], { network: { from: null, to: '' } }, { reason: 'no-follow-on' });
  assert.deepEqual(unknown.map((r) => [r.label, r.who]), [['Done', '']], 'the answerer not known: "Done" alone');
  const plain = historyRuns([d('done', '2026-12-06T09:53:06Z')], {});
  assert.deepEqual(plain.map((r) => r.who), ['OpenRig'], 'an item OpenRig itself closed (not a network request) still says so');
});
