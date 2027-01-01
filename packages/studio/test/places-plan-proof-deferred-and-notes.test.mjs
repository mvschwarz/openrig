// Earlier-format slices read calm; recorded Deferred; Markdown links in proof notes; plain names and ids. Invented records, GET-only Core.
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {handle} from '../server/places/work.mjs';import {parseSpec,evidenceTarget,noteLinks} from '../server/places/lib/planproof.mjs';
import {slicePage,missionMap,stageWords,countWords,deferredHtml} from './browser/work-plan-static.mjs';import { whoHtml as whoTpl, titleHtml as titleTpl } from '../web/places/work/view.mjs';import { toHtml as htmlString } from './browser/tpl-string.mjs';const whoHtml=(...a)=>htmlString(whoTpl(...a)),titleHtml=(...a)=>htmlString(titleTpl(...a));
import {_closeStores,_resetAgents} from '../server/places/lib/context.mjs';
const NOW = new Date(2026, 11, 4, 12); // The file timestamps and rendering clock share a fixture day.
const dirs=[];test.afterEach(()=>{_closeStores();_resetAgents();for(const d of dirs.splice(0))fs.rmSync(d,{recursive:true,force:true});});
const spec=(id,status)=>`---\nid: ${id}\n${status?`status: ${status}\n`:''}---\n# Slice ${id}\n## Requirements\n- R1 Keep the photo.\n  Observable: the photo is still there.\n- R2 Print it.\n  Observable: it prints.\n`;
const proof=(result)=>`# Proof\n## R1\nVerdict: Not yet\nHow: see [First assessment](notes.md), [gone](missing.md) and [escape](../../../../../../../../etc/passwd).\nAgainst: [the log](https://e.test/log)\n## R2\nVerdict: Not yet\n${result?`## Result\n${result}\n`:''}`;
const manifest=(id,refs)=>`schema: openrig.mission/v0alpha1\nmetadata:\n  id: ${id}\ncomposition:\n  slices:\n${refs.map(r=>`    - ref: slices/${r}/slice.yaml\n`).join('')}`;
const RESULT='**Deferred:** record direction only while menu research goes first. Detailed discovery not started.';
function fixture(extra={}){const root=fs.mkdtempSync(path.join(os.tmpdir(),'reader-notes-'));dirs.push(root);const files={'alpha/project.yaml':'schema: openrig.project/v0alpha1\nmetadata:\n  id: alpha\n',
  'alpha/missions/photos/mission.yaml':manifest('M.1',['a','b','c']),
  'alpha/missions/photos/slices/a/SPEC.md':spec('S.1','deferred'),'alpha/missions/photos/slices/a/PROOF.md':proof(RESULT),
  'alpha/missions/photos/slices/b/SPEC.md':'---\nid: S.2\nstatus: complete\n---\n# Browser photo sheet\n\nBuild the sheet.\n','alpha/missions/photos/slices/b/result.md':'# Result\nReady to try.\n',
  'alpha/missions/photos/slices/c/SPEC.md':spec('S.3','draft'),'alpha/missions/photos/slices/c/PROOF.md':proof('Deferred: maybe later, says the prose.'),'alpha/missions/photos/slices/c/notes.md':'# Notes\n',...extra};
  for(const[p,s]of Object.entries(files)){fs.mkdirSync(path.dirname(path.join(root,p)),{recursive:true});fs.writeFileSync(path.join(root,p),s);fs.utimesSync(path.join(root,p),NOW,NOW);}return{cfg:{daemon:'http://invented',dataDir:path.join(root,'.data'),daemonId:'invented-reader-notes',roots:{work:root}}};}
const row=(id,slice,state)=>({qitemId:'qitem-notes-'+id,summary:'Invented '+id,state,tags:['project:alpha','mission:M.1','slice:'+slice],destinationSession:'impl@invented',tsUpdated:'2026-11-16T00:00:00Z'});
async function get(cfg,rows,q){let body;await handle({method:'GET',url:'http://x/api/places/work/plan?'+q},{},{path:'/plan',viewer:{owner:true,entityId:'maya'},cfg,json:(_r,_s,b)=>{body=b;return true;},daemon:async p=>{const u=new URL(p,'http://fake');if(u.pathname==='/api/queue/list'){let r=rows;for(const t of u.searchParams.getAll('tag'))r=r.filter(x=>x.tags.includes(t));return{status:200,body:r};}const qid=/^\/api\/queue\/(qitem-[\w-]+)$/.exec(u.pathname)?.[1];if(qid&&FOUND.has(qid))return{status:200,body:{qitemId:qid,summary:'Invented review',state:'done',tags:[]}};return{status:200,body:[]};}});return body;}
// An evidence item counts only when Core finds it; these invented items are the ones this Core knows.
const FOUND=new Set(['qitem-20261115-abcdef','qitem-20261115-fedcba']);
const ctx={href:(t)=>JSON.stringify(t)};
const slice=(cfg,rows,key)=>get(cfg,rows,`project=alpha&mission=photos&slice=${key}`);

// ---- recorded Deferred ----
test('only the SPEC frontmatter status: deferred records a deferral',()=>{
  assert.equal(parseSpec(spec('S.9','deferred')).deferred,true);assert.equal(parseSpec(spec('S.9','"Deferred"')).deferred,true);
  for(const s of ['draft','complete','wip',null])assert.equal(parseSpec(spec('S.9',s)).deferred,false,String(s));
  assert.equal(parseSpec('---\nid: S.9\nstatus: deferred\nstatus: draft\n---\n# X\n').deferred,false,'a repeated status is not a recorded choice');});
test('a deferred slice with no work reads Deferred, its reason once and linked to the full Result, no count, R table kept',async()=>{const{cfg}=fixture();const b=await slice(cfg,[],'a');
  assert.equal(b.ok,true);assert.equal(b.slice.stage.key,'deferred');assert.equal(stageWords(b.slice),'Deferred');assert.equal(countWords(b.slice),'');
  const html=slicePage(b,ctx);assert.ok(html.includes('<span class="chip">Deferred</span>'));assert.ok(!html.includes('Planning'));
  assert.ok(html.includes('Deferred: <a class="or-link"'),'the reason links to the Result');assert.ok(html.includes('?anchor=result'));
  assert.ok(html.includes('record direction only while menu research goes first.</a>'),'the first sentence only');
  assert.ok(!/Deferred:\s*(<[^>]+>\s*)*\**Deferred/i.test(html),'"Deferred:" renders once');
  assert.equal((html.match(/<span class="rid">R\d<\/span>/g)??[]).length,2,'the R table stays');assert.ok(html.includes('Not yet'),'actual verdicts stay');});
test('waiting-to-start or blocked work alone keeps it Deferred, and the work is still listed',async()=>{const{cfg}=fixture();
  const b=await slice(cfg,[row('p','S.1','pending'),row('k','S.1','blocked')],'a');assert.equal(b.slice.stage.key,'deferred');
  const html=slicePage(b,ctx);assert.ok(html.includes('Open work'));assert.ok(!html.includes('Marked deferred'));});
test('work actually started shows both facts, neutrally, with the count of open items',async()=>{const{cfg}=fixture();
  const b=await slice(cfg,[row('p','S.1','pending'),row('i','S.1','in-progress')],'a');
  assert.equal(b.slice.stage.key,'build');assert.equal(b.slice.stage.deferredConflict,true);assert.equal(stageWords(b.slice),'Building · marked deferred');
  const html=slicePage(b,ctx);assert.ok(html.includes('Marked deferred, but work has started: 2 open items.'));assert.ok(html.includes('Open work'));});
test('a draft slice whose prose says deferred is still Planning (no prose inference)',async()=>{const{cfg}=fixture();const b=await slice(cfg,[],'c');
  assert.equal(b.slice.stage.key,'plan');assert.equal(stageWords(b.slice),'Planning');});
test('the mission map counts Deferred, and its box has no proven count',async()=>{const{cfg}=fixture();const b=await get(cfg,[],'project=alpha&mission=photos');
  const a=b.slices.find(s=>s.key==='a');assert.equal(a.stage.key,'deferred');const html=missionMap(b,ctx);assert.ok(html.includes('Deferred'));assert.ok(!/Deferred · \d+ of \d+/.test(html));});

// ---- A slice without numbered promises is Notes (in place of "Earlier format") ----
test('a slice with no Requirements section is Notes: chip, purpose, updated, its files, its result, never judged',async(t)=>{const{cfg}=fixture();const b=await slice(cfg,[],'b');
  assert.ok(b.slice.notes);assert.match(b.slice.notes.result.file.path,/slices\/b\/result\.md$/);assert.equal(stageWords(b.slice),'Notes');assert.equal(countWords(b.slice),'');
  assert.deepEqual(b.slice.notes.files.map(f=>f.name),['result.md','SPEC.md']);assert.ok(Date.parse(b.slice.notes.updated));
  assert.equal(b.slice.notes.updated, NOW.toISOString(), "the reader preserves the fixture mtime");
  // Match the fixture file timestamps, independently of the machine date.
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const html=slicePage(b,ctx);assert.ok(html.includes('<span class="chip">Notes</span>'));assert.match(html,/Updated today/);
  assert.ok(html.includes('>SPEC.md</a>')&&html.includes('result.md</a>'));assert.ok(html.includes("Studio doesn't track promises in this slice. Its plans and results are in its files."));assert.ok(html.indexOf('Result: ')<html.indexOf('>SPEC.md</a>'),'the result leads, before the files');
  for(const w of ['Not known',"Requirements aren't numbered",'No plan basis recorded','Out of scope not recorded','Earlier format','Plan and proof'])assert.ok(!html.includes(w),w);});
test('unnumbered requirements stay readable as written (not tracked); malformed numbered records stay in the promise view',async()=>{
  const{cfg}=fixture({'alpha/missions/photos/slices/b/SPEC.md':'---\nid: S.2\n---\n# Browser photo sheet\n## Requirements\n- Keep the photo.\n- Print it.\n'});
  const b=await slice(cfg,[],'b');assert.ok(b.slice.notes);assert.match(b.slice.notes.asWritten,/Keep the photo\./);
  const html=slicePage(b,ctx);assert.ok(html.includes('<h3 class="h3s">As written</h3>'),'As written');assert.ok(!html.includes("Requirements aren't numbered yet"));
  const{cfg:c2}=fixture({'alpha/missions/photos/slices/b/SPEC.md':'---\nid: S.2\nid: S.9\n---\n# Browser photo sheet\n'});
  assert.equal((await slice(c2,[],'b')).slice.notes,undefined,'a plan record written twice is never quietly Notes');});
test('a recorded Deferred takes precedence over Notes; project summaries carry Notes and Deferred',async()=>{const{cfg}=fixture();
  const b=await get(cfg,[],'project=alpha&missions=1');assert.equal(b.ok,true);
  const summaries=b.missions.find(m=>m.id==='photos').slices;
  assert.equal(summaries.filter(s=>s.notes).length,1);
  assert.deepEqual(summaries.map(stageWords),['Deferred','Notes','Planning']);
  const{cfg:c2}=fixture({'alpha/missions/photos/slices/b/SPEC.md':'---\nid: S.2\nstatus: deferred\n---\n# Browser photo sheet\n'});
  assert.equal(stageWords((await slice(c2,[],'b')).slice),'Deferred');});
test('the map box reads "Notes · <n> files" with its item count',async()=>{const{cfg}=fixture();const b=await get(cfg,[],'project=alpha&mission=photos');
  assert.match(missionMap(b,ctx),/Notes · 2 files/);});
// ---- Started from, from the resolved Plan basis only ----
test('Started from shows the resolved plan basis above the stage strip, and nothing when it is unresolved',async()=>{
  const basis='## Plan basis\nRecord: notes.md\nApplies to: R1-R2\n';
  const{cfg}=fixture({'alpha/missions/photos/slices/c/SPEC.md':spec('S.3','draft')+basis});
  const html=slicePage(await slice(cfg,[],'c'),ctx);
  const at=html.indexOf('Started from'),strip=html.indexOf('class="loop"');assert.ok(at>0&&at<strip,'under the title, above the stage strip');
  assert.match(html,/<span class="lab">Started from<\/span><a class="lnk" href="[^"]*">notes\.md →<\/a>/);
  const{cfg:c2}=fixture({'alpha/missions/photos/slices/c/SPEC.md':spec('S.3','draft')+'## Plan basis\nRecord: gone.md\n'});
  assert.ok(!slicePage(await slice(c2,[],'c'),ctx).includes('Started from'),'an unreadable basis keeps its own line, no Started from');});

// ---- note links ----
test('noteLinks finds each Markdown link in order',()=>{assert.deepEqual(noteLinks('a [x](y.md) b [z](https://e.test/)'),[{label:'x',ref:'y.md'},{label:'z',ref:'https://e.test/'}]);assert.deepEqual(noteLinks('plain'),[]);
  assert.equal(evidenceTarget('../01-browser-preview/PROOF.md').kind,'path');});
test('proof-note links open in Files inside a root, URLs outside, anything else stays text',async()=>{const{cfg}=fixture();const b=await slice(cfg,[],'c');
  const r1=b.slice.rows.find(r=>r.id==='R1');const by=Object.fromEntries(r1.howLinks.map(l=>[l.label,l]));
  assert.ok(by['First assessment'].file,'inside the root');assert.equal(by.gone.file,undefined);assert.equal(by.escape.file,undefined,'../ outside every root stays unresolved');
  assert.equal(r1.againstLinks[0].url,'https://e.test/log');
  const html=slicePage(b,ctx);assert.ok(/<a class="or-link" href="[^"]*">First assessment<\/a>/.test(html));assert.ok(html.includes('gone (missing.md)'));
  assert.ok(html.includes('href="https://e.test/log"'));assert.ok(!html.includes('[First assessment]('));});

// ---- plain names and ids ----
test('a seat address moves to a tooltip and an item id reads "item"',()=>{
  assert.equal(whoHtml({kind:'agent',name:'Host operators (ops-agent@team-rig)'}),'<span title="ops-agent@team-rig">Host operators</span>');
  assert.equal(whoHtml({kind:'you'}),'you');
  assert.equal(titleHtml('Stuck sweep on qitem-20261115223046-000000000000000a'),'<span>Stuck sweep on <span title="qitem-20261115223046-000000000000000a">item</span></span>');
  assert.equal(titleHtml('<b>x</b>'),'&lt;b&gt;x&lt;/b&gt;');});
test("a Result that already starts with 'Deferred' (with or without a colon) shows the word once",()=>{const f={root:'work',path:'a/PROOF.md'};
  for(const[r,want]of[['**Deferred:** record direction only. More.','Deferred: <a class="or-link" href="{&quot;file&quot;:{&quot;root&quot;:&quot;work&quot;,&quot;path&quot;:&quot;a/PROOF.md&quot;}}?anchor=result" title="Open the full Result">record direction only.</a>'],
    ['Deferred behind menu research and later iPhone planning. More.','>behind menu research and later iPhone planning.</a>'],['Deferred. Waiting on menu research.','>Waiting on menu research.</a>'],
    ['Waiting on menu research first.','Deferred: <a'],['Deferred.','']]){const h=deferredHtml({result:[r],proofFile:f},ctx);
    if(!want)assert.equal(h,'',r);else{assert.ok(h.includes(want),`${r} → ${h}`);assert.ok(!/Deferred:\s*(<[^>]+>\s*)*Deferred/i.test(h),r);}}
  assert.ok(!deferredHtml({result:['Deferred until spring.']},ctx).includes('<a'),'no PROOF file: plain text');});
// Links inside a Result line render, never as raw Markdown.
test('Markdown links inside a Result line render like note links; outside a root they stay text',async()=>{const{cfg}=fixture({'alpha/missions/photos/slices/c/PROOF.md':proof('See the [First assessment](notes.md), the [local-preview result](../b/result.md) and [gone](missing.md).')});
  const b=await slice(cfg,[],'c');const line=b.slice.resultLinks[0];assert.equal(line.kind,'text');
  const by=Object.fromEntries(line.links.map(l=>[l.label,l]));assert.ok(by['First assessment'].file);assert.ok(by['local-preview result'].file,'a sibling slice inside the root');assert.equal(by.gone.file,undefined);
  const html=slicePage(b,ctx);assert.ok(/<a class="or-link" href="[^"]*">First assessment<\/a>/.test(html));assert.ok(/<a class="or-link" href="[^"]*">local-preview result<\/a>/.test(html));
  assert.ok(html.includes('gone (missing.md)'));assert.ok(!html.includes('[First assessment]('));assert.ok(html.includes('See the '),'the words around the links stay');});
// Words around Evidence links (both forms) render the links inline; nothing turns into a missing file.
test('Evidence lines with words around their links: every link renders, the words stay, and nothing reads as a missing file',async()=>{
  assert.deepEqual(evidenceTarget('See the [assessment](notes.md).'),{kind:'text',label:'See the [assessment](notes.md).',ref:null});
  assert.equal(evidenceTarget('[assessment](notes.md) and [result](../b/result.md).').kind,'text');
  assert.equal(evidenceTarget('[assessment](notes.md)').kind,'path','exactly one link stays a single target');
  const{cfg}=fixture({'alpha/missions/photos/slices/c/PROOF.md':'# Proof\n## R1\nVerdict: Proven\nEvidence: See the [assessment](notes.md).\nHow: checked.\n## R2\nVerdict: Not yet\nEvidence: [assessment](notes.md) and [result](../b/result.md).\n'});
  const b=await slice(cfg,[],'c');const [r1,r2]=['R1','R2'].map(id=>b.slice.rows.find(r=>r.id===id));
  assert.equal(r1.evidence[0].kind,'text');assert.ok(r1.evidence[0].links[0].file);assert.notEqual(b.slice.stage.key,'unknown','no "A linked file isn\'t there"');
  assert.equal(r2.evidence[0].links.length,2);assert.ok(r2.evidence[0].links.every(l=>l.file));
  const html=slicePage(b,ctx);assert.ok(/See the <a class="or-link" href="[^"]*">assessment<\/a>\./.test(html));assert.ok(/<a class="or-link" href="[^"]*">result<\/a>/.test(html));
  assert.ok(!html.includes('[assessment]('));assert.ok(!html.includes('(not found)'));
});

// An inline Evidence link backs and fails a claim exactly as a standalone link does.
const ONE_R='---\nid: S.3\nstatus: draft\n---\n# Slice S.3\n## Requirements\n- R1 Keep the photo.\n  Observable: the photo is still there.\n';
test('a sole valid inline Evidence link counts: Proven, counted, never "no evidence linked"',async()=>{
  const{cfg}=fixture({'alpha/missions/photos/slices/c/SPEC.md':ONE_R,'alpha/missions/photos/slices/c/PROOF.md':'# Proof\n## R1\nVerdict: Proven\nEvidence: See the [assessment](notes.md).\nHow: checked.\n'});
  const b=await slice(cfg,[],'c');const r1=b.slice.rows.find(r=>r.id==='R1');
  assert.equal(r1.status,'proven');assert.equal(b.slice.counts.proven,1);assert.equal(b.slice.stage.key,'done');
  assert.ok(!slicePage(b,ctx).includes('no evidence linked'));
});
// Evidence: one unreachable SUPPORTING link beside a readable one no longer demotes the verdict; it keeps
// the claim (and its count) and the row says which link can't be opened. Prose-only, non-file and outside-root links still never back a claim.
test('good standalone evidence plus a missing inline link keeps the verdict with the gap named; prose-only and non-file links never back a claim',async()=>{
  const{cfg}=fixture({'alpha/missions/photos/slices/c/SPEC.md':ONE_R,'alpha/missions/photos/slices/c/PROOF.md':'# Proof\n## R1\nVerdict: Proven\nEvidence:\n- notes.md\n- [missing](missing.md) also matters.\nHow: checked.\n'});
  const b=await slice(cfg,[],'c');const r1=b.slice.rows.find(r=>r.id==='R1');
  assert.equal(r1.status,'proven');assert.deepEqual(r1.unreachable,['missing.md']);assert.equal(b.slice.counts.proven,1);
  assert.match(slicePage(b,ctx),/1 linked file can&#39;t be opened\.|1 linked file can't be opened\./);
  const{cfg:c2}=fixture({'alpha/missions/photos/slices/c/SPEC.md':ONE_R,'alpha/missions/photos/slices/c/PROOF.md':'# Proof\n## R1\nVerdict: Proven\nEvidence: Mail [us](mailto:a@e.test) about it.\nHow: checked.\n'});
  const b2=await slice(c2,[],'c');const q=b2.slice.rows.find(r=>r.id==='R1');assert.equal(q.status,'incomplete');assert.match(slicePage(b2,ctx),/Proven, no evidence linked/);
  const{cfg:c3}=fixture({'alpha/missions/photos/slices/c/SPEC.md':ONE_R,'alpha/missions/photos/slices/c/PROOF.md':'# Proof\n## R1\nVerdict: Proven\nEvidence: See [escape](../../../../../../../../etc/passwd) here.\nHow: checked.\n'});
  const b3=await slice(c3,[],'c');assert.equal(b3.slice.rows.find(r=>r.id==='R1').status,'unknown','a link outside every root is a missing file');
});

// An inline item reference in Evidence, Result or How opens the item's home; the words around it stay.
test('inline item links open their home in Evidence and How, words kept',async()=>{
  const{cfg}=fixture({'alpha/missions/photos/slices/c/PROOF.md':'# Proof\n## R1\nVerdict: Proven\nEvidence: See [review](qitem-20261115-abcdef).\nHow: checked by [the QA pass](qitem-20261115-fedcba).\n## R2\nVerdict: Not yet\n'});
  const b=await slice(cfg,[],'c');const r1=b.slice.rows.find(r=>r.id==='R1');
  assert.equal(r1.evidence[0].links[0].item,'qitem-20261115-abcdef');assert.equal(r1.status,'proven','an inline item backs the claim');
  const html=slicePage(b,ctx);
  assert.ok(html.includes('See <a class="or-link" href="'+JSON.stringify({item:'qitem-20261115-abcdef'}).replace(/"/g,'&quot;')+'">review</a>.'),'Evidence');
  assert.ok(html.includes('>the QA pass</a>'),'How');assert.ok(!html.includes('review (qitem-20261115-abcdef)'));
});

// ---- proposed slices (dashed, never counted; real items stay visible) ----
test('a proposed slice is dashed, says who proposed it and asks the lead, and is outside the stage totals',async()=>{
  const{cfg}=fixture({'alpha/missions/photos/slices/c/SPEC.md':'---\nid: S.3\nstatus: proposed\nproposed_by: orch-lead\nintent: Two beta teams asked to pay once.\n---\n# Team plans\n',
    'alpha/missions/photos/slices/a/SPEC.md':'---\nid: S.1\ndepends_on: [S.3]\n---\n# Slice S.1\n## Requirements\n- R1 Keep the photo.\n  Observable: it stays.\n'});
  const lctx={...ctx,lead:'orch-lead@nw-rig'};
  const b=await get(cfg,[row('p','S.3','pending')],'project=alpha&mission=photos');const c=b.slices.find(x=>x.key==='c'),a=b.slices.find(x=>x.key==='a');
  assert.deepEqual(c.proposed,{by:'orch-lead',open:1});assert.equal(c.notes,undefined,'a proposal is never Notes');assert.equal(a.waitsOnProposed,true);
  const html=missionMap(b,lctx);
  assert.match(html,/class="gnode propd"[^>]*href="[^"]*orch-lead@nw-rig/,'the dashed box opens the lead');
  assert.match(html,/class="gnode propd"[^>]*href="[^"]*folder[^"]*title[^"]*Team plans/,'about the proposed slice: its folder and title');
  assert.ok(html.includes('Proposed by orch-lead. Two beta teams asked to pay once.'));assert.ok(html.includes('Ask orch-lead to plan this →'));
  assert.ok(html.includes('Proposed, but 1 item is open.'),'its real item stays visible');assert.ok(html.includes('Waits on a proposed slice'));
  assert.match(html,/<path data-from="c" data-to="a" class="propd"/,'the edge out of the proposal is dashed');
  const reverse=missionMap({...b,slices:b.slices.map(s=>({...s,deps:s.key==='c'?[{key:'a'}]:[]}))},lctx);
  assert.match(reverse,/<path data-from="a" data-to="c" class="propd"/,'the edge into the proposal is dashed');
  assert.ok(!slicePage(await slice(cfg,[],'c'),ctx).includes('Ask '),'no lead: the gap is said');
  assert.ok(slicePage(await slice(cfg,[],'c'),ctx).includes("No lead is recorded, so there's no one to ask here."));
  const p=await get(cfg,[],'project=alpha&missions=1');const sl=p.missions.find(m=>m.id==='photos').slices;
  assert.equal(stageWords(sl.find(x=>x.proposed)),'Proposed');
  const src=fs.readFileSync(new URL('../web/places/work/index.mjs',import.meta.url),'utf8');assert.ok(src.includes('`${proposed} proposed`'));
});
test('only status: proposed makes a proposal (not a draft, a mention or a folder)',()=>{
  assert.equal(parseSpec('---\nstatus: draft\n---\n# X\nThis is proposed.\n').proposed,false);
  assert.equal(parseSpec('---\nstatus: proposed\nstatus: planned\n---\n# X\n').proposed,false,'a repeated status is not a recorded choice');
  assert.equal(parseSpec('---\nstatus: "Proposed"\n---\n# X\n').proposed,true);});
