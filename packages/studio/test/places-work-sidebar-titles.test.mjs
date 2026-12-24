// The Work sidebar never waits on the network read, lists every mission by title under the project's recorded name, unnumbered
// 'Mini-requirements' stay As written, '<address> answered:' titles never show an address, the dashed caption only with a
// proposal, the count under the stage bar, evidence by file name, an empty space, and an id inside a title is one
// span (the 'on / item / (7 min)' wrap). Invented records.
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {handle} from '../server/places/work.mjs';import {parseSpec,projectTitle} from '../server/places/lib/planproof.mjs';import {answeredTitle,toItem} from '../server/places/lib/items.mjs';
import {slicePage,spacePage} from './browser/work-plan-static.mjs';import {titleHtml} from '../web/places/work/view.mjs';import workPlace from '../web/places/work/index.mjs';import { fakeEl, toHtml as htmlString } from './browser/tpl-string.mjs';
import {_closeStores,_resetAgents} from '../server/places/lib/context.mjs';
const dirs=[];test.afterEach(()=>{_closeStores();_resetAgents();delete globalThis.document;for(const d of dirs.splice(0))fs.rmSync(d,{recursive:true,force:true});});
test.beforeEach(()=>{globalThis.document={querySelector:()=>({}),createElement:()=>({}),head:{appendChild(){}}};});
const ctx={href:(t)=>JSON.stringify(t),lead:'orch-lead@nwx'};

test('the tree is drawn before the network read answers; the count fills in after; a 404 drops the view',async()=>{
  for(const[late,count,view]of[[{sent:[{id:'o1',agentName:'Sam',state:'done'}]},'1',true],[{ok:false,status:404},'',false]]){
    let release;const gate=new Promise((r)=>{release=r;});const side=fakeEl({innerHTML:''}),signal=new AbortController().signal;
    const c={href:()=>'/x',api:async(p)=>p.endsWith('/tree')?{ok:true,tree:{views:{'in-flight':4,'needs-you':1,'not-in-a-slice':2},projects:[],workstreams:[],agents:[{id:'a@r',name:'a',count:2}]}}:(await gate,late)};
    const done=workPlace.sidebar(side,{view:'in-flight'},c,signal);
    await new Promise((r)=>setTimeout(r,10));
    assert.match(side.innerHTML,/In flight<\/span><\/span><span class="or-tree-count">4<\/span>/,'the tree is there while the network read is still out');
    // Sent is a view that shows only once it holds something, so it isn't listed while its read is out.
    assert.match(side.innerHTML,/By agent/);assert.doesNotMatch(side.innerHTML,/Sent to network agents/);
    release();await done;
    if(view)assert.match(side.innerHTML,new RegExp(`Sent to network agents</span></span><span class="or-tree-count">${count}</span>`));
    else assert.doesNotMatch(side.innerHTML,/Sent to network agents/,'no network module: no view');
    assert.match(side.innerHTML,/In flight<\/span><\/span><span class="or-tree-count">4<\/span>/);}
});

function fixture(){const root=fs.mkdtempSync(path.join(os.tmpdir(),'ws01-compare-'));dirs.push(root);
  const y=(id,meta)=>`schema: openrig.mission/v0alpha1\nmetadata:\n  id: ${id}\n${meta}composition:\n  slices:\n    - ref: slices/a/slice.yaml\n`;
  const files={'nwx/project.yaml':'schema: openrig.project/v0alpha1\nmetadata:\n  id: nwx\n  name: Northwind\n',
    'nwx/missions/photo/mission.yaml':y('NW.0.1','  title: Photo sheet\n  shape: release\n  order: 1\n  status: planned\n'),
    'nwx/missions/photo/SPEC.md':'# Photo sheet\n',
    'nwx/missions/photo/slices/a/SPEC.md':'---\nid: NW.0.1.1\n---\n# Browser preview\n## Mini-requirements\n\n1. Select at least two photos.\n2. Reorder them.\n',
    'nwx/missions/zines/mission.yaml':y('NW.1.0','  title: Zines\n  shape: space\n'),'nwx/missions/zines/SPEC.md':'# Zines\n','nwx/missions/zines/slices/a/SPEC.md':'---\nid: NW.1.0.1\n---\n# Zine brief\nNotes.\n',
    'nwx/missions/iphone/mission.yaml':y('NW.2.0','  title: iPhone\n  shape: space\n'),'nwx/missions/iphone/SPEC.md':'# iPhone\n','nwx/missions/iphone/slices/a/SPEC.md':'---\nid: NW.2.0.1\n---\n# iPhone\nNotes.\n'};
  for(const[p,s]of Object.entries(files)){fs.mkdirSync(path.dirname(path.join(root,p)),{recursive:true});fs.writeFileSync(path.join(root,p),s);}
  return{daemon:'http://invented',dataDir:path.join(root,'.data'),daemonId:'invented-ws01-compare',roots:{work:root}};}
async function get(cfg,q,rows=[]){let body;await handle({method:'GET',url:'http://x/api/places/work/plan?'+q},{},{path:'/plan',viewer:{owner:true,entityId:'maya'},cfg,json:(_r,_s,b)=>{body=b;return true;},
  daemon:async p=>{const u=new URL(p,'http://fake');if(u.pathname==='/api/queue/list'){let r=rows;for(const t of u.searchParams.getAll('tag'))r=r.filter(x=>x.tags.includes(t));return{status:200,body:r};}return{status:200,body:[]};}});return body;}

test('the project read gives its recorded name, each mission\'s recorded id and its slices by title; the sidebar uses them',async()=>{
  const cfg=fixture();const rows=[{qitemId:'qitem-ws01-0001',summary:'Print check',state:'pending',tags:['project:nwx','mission:NW.0.1','slice:NW.0.1.1'],destinationSession:'qa@nwx',tsUpdated:'2026-11-16T00:00:00Z'}];
  const b=await get(cfg,'project=nwx&missions=1',rows);assert.equal(b.ok,true);assert.equal(b.title,'Northwind');
  const photo=b.missions.find((m)=>m.id==='photo');assert.equal(photo.recordedId,'NW.0.1');assert.deepEqual(photo.slices.map((s)=>[s.id,s.title]),[['NW.0.1.1','Browser preview']]);
  assert.equal(projectTitle('schema: openrig.project/v0alpha1\nmetadata:\n  id: nwx\n'),null,'no recorded name: none (never a title-cased id)');
  assert.equal(projectTitle('schema: openrig.project/v0alpha1\nmetadata:\n  id: nwx\n  title: Not Core\'s field\n'),null,'only the field Core reads (metadata.name)');
  const side=fakeEl({innerHTML:''}),signal=new AbortController().signal;
  const c={href:(t)=>JSON.stringify(t),api:async(p)=>p.endsWith('/tree')?{ok:true,tree:{views:{},workstreams:[],agents:[],projects:[{id:'nwx',count:1,missions:[{id:'NW.0.1',count:1,slices:[{id:'NW.0.1.1',count:1}]}]}]}}
    :p.includes('missions=1')?b:{sent:[]}};
  await workPlace.sidebar(side,{project:'nwx'},c,signal);
  for(const w of['<b>Northwind</b>','Photo sheet','Browser preview','Zines','iPhone'])assert.ok(side.innerHTML.includes(w),w);
  assert.ok(side.innerHTML.indexOf('Photo sheet')<side.innerHTML.indexOf('iPhone'),'the release first, then the spaces');
  assert.ok(!/>NW\.0\.1</.test(side.innerHTML),'the recorded id is not shown once its mission is listed');
});

test('an unnumbered "Mini-requirements" section stays As written; "Non-requirements" is not the requirements section',()=>{
  const s=parseSpec('---\nid: NW.0.1.1\n---\n# Browser preview\n## Mini-requirements\n\n1. Select at least two photos.\n2. Reorder them.\n');
  assert.deepEqual(s.requirements,[]);assert.match(s.requirementsRaw,/Select at least two photos/);
  assert.equal(parseSpec('---\nid: x\n---\n# X\n## Non-requirements\n\n- Not this.\n').requirementsRaw,null);
});

test('"<address> answered:" titles read as You, the person\'s name, Someone, or the agent; Core\'s title is not changed',()=>{
  const who={person:{entityId:'cus-example0000002'},people:[{id:'alex-qa',name:'Alex (QA)'}],agents:new Set(['workshop-lead@nwx'])};
  assert.equal(answeredTitle('cus-example0000002@external answered: Choose paper',who),'You answered: Choose paper');
  assert.equal(answeredTitle('alex-qa@external answered: Please check',who),'Alex (QA) answered: Please check');
  assert.equal(answeredTitle('cus-other@external answered: Pick one',who),'Someone answered: Pick one','a customer id never reaches a person');
  assert.equal(answeredTitle('workshop-lead@nwx answered: Ready?',who),'workshop-lead answered: Ready?');
  assert.equal(answeredTitle('stranger@elsewhere answered: Hm',who),'stranger@elsewhere answered: Hm','an address we can\'t place stays');
  assert.equal(answeredTitle('Print check',who),'Print check');
  const it=toItem({qitemId:'qitem-ws01-0002',summary:'cus-example0000002@external answered: Choose paper',state:'done',tags:[]},{who});assert.equal(it.title,'You answered: Choose paper');
});

test('the dashed sentence on the release train only when a release is proposed',()=>{
  const src=fs.readFileSync(new URL('../web/places/work/index.mjs',import.meta.url),'utf8');
  assert.ok(src.includes('Releases run in order, each through the same steps, from plan to publish.${releases.some((m) => m.shape?.proposed) ? " A dashed one is proposed: nothing is planned until you ask." : ""}'));
});

test('the count is its own line under the stage bar; no duplicate Open work sentence; evidence reads by file name',()=>{
  const s={key:'b',id:'NW.0.1.2',title:'Print readiness',stage:{key:'build',states:{pending:1}},openWork:[{id:'qitem-ws01-0003',title:'Check Print',state:'pending',assignee:{kind:'person',name:'Alex (QA)'}}],
    rows:[{id:'R1',text:'Print waits.',status:'proven',evidence:[{kind:'path',label:'../01-browser-preview/research-checklist-review.md (source hypotheses only)',ref:'../01-browser-preview/research-checklist-review.md',file:{root:'work',path:'nwx/missions/photo/slices/01-browser-preview/research-checklist-review.md'}}]},{id:'R2',text:'Clean up.',status:'not-yet'}],
    counts:{proven:1,current:2,original:2},planBasis:{record:'Find out whether the sheet stays ready',item:null},deps:null};
  const h=slicePage({mission:{id:'photo',title:'Photo sheet'},slice:s},ctx);
  assert.match(h,/<\/div><p class="sub">1 of 2 proven<\/p>/,'its own line right after the stage bar (no \'(as recorded)\')');
  assert.ok(!/Open work: 1/.test(h),'the labelled Open work list says it once');
  assert.match(h,/research-checklist-review\.md \(source hypotheses only\)/);assert.ok(!h.includes('../01-browser-preview/research'),'no relative path as link text');
  assert.doesNotMatch(h,/Planned from[^<]*<\/[^>]+>[^<]*· \d+ of \d+ proven/,'not on the Planned from line');
});

test('an empty space says so once, with no caption; a space with work keeps its table and caption',()=>{
  const d={mission:{id:'iphone',title:'iPhone',shape:{shape:'space'}},slices:[],itemsKnown:true};
  const empty=spacePage(d,ctx,{table:()=>'<table></table>',items:[]});
  assert.match(empty,/No work recorded in this space yet\./);for(const w of['Nothing here.','Everything recorded in this space.','<table'])assert.ok(!empty.includes(w),w);
  const full=spacePage(d,ctx,{table:()=>'<table></table>',items:[{id:'qitem-ws01-0004',title:'x',open:false,assignee:{kind:'agent'}}]});
  assert.match(full,/Everything recorded in this space\./);
  assert.ok(!spacePage({...d,itemsKnown:false},ctx,{table:()=>'<table></table>',items:[]}).includes('No work recorded'),'unread work is never called empty');
});

test('the wrap glitch: a title with an item id inside is one span; a plain title is unchanged',()=>{
  assert.equal(htmlString(titleHtml('Stuck sweep: stalled-after-claim on qitem-20261116100000-abcdef12 (7 min)')),'<span>Stuck sweep: stalled-after-claim on <span title="qitem-20261116100000-abcdef12">item</span> (7 min)</span>');
  assert.equal(htmlString(titleHtml('Print check')),'Print check');
});

test('a proposed slice never appears in the sidebar, even with open items; its mission still does',async()=>{
  const listed={ok:true,project:'nwx',title:null,missions:[{id:'photo',ok:true,recordedId:'NW.0.1',title:'Photo sheet',shape:{shape:'release',order:1},slices:[{key:'p',id:'NW.0.1.9',title:'Team albums',proposed:{by:'ops',open:1}},{key:'a',id:'NW.0.1.1',title:'Browser preview'}]}]};
  const side=fakeEl({innerHTML:''}),signal=new AbortController().signal;
  const c={href:(t)=>JSON.stringify(t),api:async(p)=>p.endsWith('/tree')?{ok:true,tree:{views:{},workstreams:[],agents:[],projects:[{id:'nwx',count:2,missions:[{id:'NW.0.1',count:2,slices:[{id:'NW.0.1.9',count:1},{id:'NW.0.1.1',count:1}]}]}]}}
    :p.includes('missions=1')?listed:{sent:[]}};
  await workPlace.sidebar(side,{project:'nwx'},c,signal);
  assert.ok(side.innerHTML.includes('Browser preview'));assert.ok(!side.innerHTML.includes('Team albums'),'no proposed slice');assert.ok(!side.innerHTML.includes('NW.0.1.9'));
  // The only project, read, with no recorded name has no row with its id (its missions sit under Missions' head).
  assert.ok(!side.innerHTML.includes('<b>nwx</b>'),'the lone untitled project: no id row');
});

// Views draw at once; Projects only from each project's own read, never from raw item tags.
const treeWith=(projects)=>({ok:true,tree:{views:{'in-flight':3},workstreams:[],agents:[],projects}});
const projectHref = (t) => t.work?.project ? `/work/project/${encodeURIComponent(t.work.project)}` : '/x';
const TAGS=[{id:'nwx',count:3,missions:[{id:'NW.0.1',count:1,slices:[{id:'NW.0.1.1',count:1}]},{id:'TAG.ONLY',count:2,slices:[{id:'TAG.ONLY.1',count:2}]}]}];
test('the Projects tree waits for the project read and never draws raw tags; a failed read says so with Views kept',async()=>{
  let release;const gate=new Promise((r)=>{release=r;});
  const listed={ok:true,project:'nwx',title:null,missions:[{id:'photo',ok:true,recordedId:'NW.0.1',title:'Photo sheet',shape:{shape:'release',order:1},slices:[{key:'a',id:'NW.0.1.1',title:'Browser preview'}]}]};
  const side=fakeEl({innerHTML:''}),signal=new AbortController().signal;
  const done=workPlace.sidebar(side,{view:'in-flight'},{href:(t)=>JSON.stringify(t),api:async(p)=>p.endsWith('/tree')?treeWith(TAGS):p.includes('missions=1')?(await gate,listed):{sent:[]}},signal);
  await new Promise((r)=>setTimeout(r,10));
  assert.match(side.innerHTML,/In flight<\/span><\/span><span class="or-tree-count">3<\/span>/,'Views at once');
  for(const w of['Projects','NW.0.1','TAG.ONLY'])assert.ok(!side.innerHTML.includes(w),`nothing from tags before the read: ${w}`);
  release();await done;
  assert.ok(side.innerHTML.includes('Photo sheet')&&side.innerHTML.includes('Browser preview'));
  for(const w of['TAG.ONLY','TAG.ONLY.1','>NW.0.1<'])assert.ok(!side.innerHTML.includes(w),`a tag its project's records don't name stays out: ${w}`);
  for(const failed of[null,{ok:false,why:'Project nwx is in more than one folder, so its missions can\'t be listed.'}]){
    const s2=fakeEl({innerHTML:''});
    await workPlace.sidebar(s2,{view:'in-flight'},{href:projectHref,api:async(p)=>p.endsWith('/tree')?treeWith(TAGS):p.includes('missions=1')?(failed===null?Promise.reject(new Error('down')):failed):{sent:[]}},signal);
    // The project's own row says it couldn't be read and opens its page (said in place, never a paragraph at the foot).
    assert.match(s2.innerHTML,/href="\/work\/project\/nwx"[^>]*><span class="or-tree-label"><b>nwx<\/b><\/span><span class="or-tree-meta">couldn(?:'|&#39;)t be read<\/span>/,'the failed project has its own action');
    assert.match(s2.innerHTML,/In flight/);assert.ok(!s2.innerHTML.includes('TAG.ONLY'));}
});
test('a project with no folder is its name line only; project-less mission tags stay in the views; its page says what is missing',async()=>{
  const side=fakeEl({innerHTML:''}),signal=new AbortController().signal;
  await workPlace.sidebar(side,{view:'in-flight'},{href:(t)=>JSON.stringify(t),api:async(p)=>p.endsWith('/tree')?treeWith([...TAGS,{id:null,count:1,missions:[{id:'LOOSE',count:1,slices:[]}]}]):p.includes('missions=1')?{ok:false,notFound:true,why:"Studio can't find this project's folder, so its missions can't be listed."}:{sent:[]}},signal);
  assert.ok(side.innerHTML.includes('<b>nwx</b>'),'the name line');
  for(const w of['NW.0.1','TAG.ONLY','LOOSE','can&#39;t be read','can\'t be read'])assert.ok(!side.innerHTML.includes(w),w);
  const src=fs.readFileSync(new URL('../web/places/work/index.mjs',import.meta.url),'utf8');
  assert.ok(src.includes("This project has no project folder, so Studio can't show its missions and services. Its items are in the views."));
});
test('malformed project mission or slice records cannot replace the working Views sidebar',async()=>{
  for(const missions of[[null],[{id:'photo',slices:[null]}],[{id:'photo',slices:{bad:true}}]]){
    const side=fakeEl({innerHTML:''}),signal=new AbortController().signal;
    await workPlace.sidebar(side,{view:'in-flight'},{href:projectHref,api:async(p)=>p.endsWith('/tree')?treeWith(TAGS):p.includes('missions=1')?{ok:true,missions}:{sent:[]}},signal);
    assert.match(side.innerHTML,/In flight/);assert.match(side.innerHTML,/href="\/work\/project\/nwx"[^>]*><span class="or-tree-label"><b>nwx<\/b><\/span><span class="or-tree-meta">couldn(?:'|&#39;)t be read<\/span>/);
    assert.ok(!side.innerHTML.includes('TAG.ONLY'));
  }
});

test('a mission whose own read failed is not drawn by its folder name; readable missions and Views stay',async()=>{
  const listed={ok:true,project:'nwx',title:null,missions:[{id:'photo',ok:true,recordedId:'NW.0.1',title:'Photo sheet',shape:{shape:'release',order:1},slices:[]},{id:'broken-folder',ok:false,why:'unreadable'}]};
  const side=fakeEl({innerHTML:''}),signal=new AbortController().signal;
  await workPlace.sidebar(side,{view:'in-flight'},{href:(t)=>JSON.stringify(t),api:async(p)=>p.endsWith('/tree')?treeWith(TAGS):p.includes('missions=1')?listed:{sent:[]}},signal);
  assert.ok(side.innerHTML.includes('Photo sheet'),'the readable mission stays');assert.match(side.innerHTML,/In flight/);
  assert.ok(!side.innerHTML.includes('broken-folder'),'never the unread folder as a mission');
  assert.match(side.innerHTML,/href="\{&quot;work&quot;:\{&quot;project&quot;:&quot;nwx&quot;\}\}"[^>]*><span class="or-tree-label"><span class="wk-quietw">1 mission couldn(?:'|&#39;)t be read<\/span>/,'the project with unreadable work has its own row, under its missions, to its page');
});

test('a present-but-unreadable mission SPEC is explained on its page; an absent one keeps the plain fallback',async()=>{
  const cfg=fixture();const root=cfg.roots.work;
  fs.writeFileSync(path.join(root,'nwx/missions/zines/SPEC.md'),'---\nintent: x\n---\n'+'y'.repeat(600*1024));   // present, too large to read here
  const z=await get(cfg,'project=nwx&mission=zines');assert.equal(z.ok,true,z.why);
  // A recorded space with no service record is a MISSION, so it lists under Missions.
  assert.equal(z.mission.workshape,'sdlc','a Northwind space is a mission');
  assert.equal(z.mission.specWhy,'too large to read here');assert.equal(z.mission.title,'zines','the folder name stands in for the title');
  const zh=spacePage(z,ctx,{table:()=>'<table></table>',items:[]});
  // The reason is a value the template layer escapes; a quote in text stays a quote. The sentence around it is template text.
  assert.ok(zh.includes("This mission's SPEC.md can't be read: it's too large to read here. Its title and purpose aren't shown."),'plain words');
  assert.match(zh,/Open its folder →/,'the folder stays one click away');
  fs.unlinkSync(path.join(root,'nwx/missions/iphone/SPEC.md'));  // fixture() wrote a mission SPEC; exercise an actually absent one.
  const i=await get(cfg,'project=nwx&mission=iphone');assert.equal(i.ok,true,i.why);   // no mission SPEC.md at all
  assert.equal(i.mission.specWhy,undefined,'absent is not unreadable');
  assert.ok(!spacePage(i,ctx,{table:()=>'<table></table>',items:[]}).includes("can't be read"),'the supported absent fallback stays quiet');
});

// The sidebar reaches every RECORDED project, even with nothing open; history drops 'by someone'.
test('the tree names recorded projects; the sidebar lists them and their missions with nothing open',async()=>{
  const cfg=fixture();let body;
  await handle({method:'GET',url:'http://x/api/places/work/tree'},{},{path:'/tree',viewer:{owner:true,entityId:'maya'},cfg,json:(_r,_s,b)=>{body=b;return true;},
    daemon:async(p)=>new URL(p,'http://fake').pathname==='/api/queue/list'?{status:200,body:[]}:{status:200,body:[]}});
  assert.equal(body.ok,true);assert.deepEqual(body.tree.projects,[],'nothing open');assert.equal(body.recordedProjects,undefined,'the tree never waits on the Files scan');
  let rec;await handle({method:'GET',url:'http://x/api/places/work/projects'},{},{path:'/projects',viewer:{owner:true,entityId:'maya'},cfg,json:(_r,_s,b)=>{rec=b;return true;},daemon:async()=>({status:200,body:[]})});
  assert.deepEqual(rec,{ok:true,projects:['nwx'],titles:{nwx:'Northwind'}});
  const listed=await get(cfg,'project=nwx&missions=1');assert.equal(listed.ok,true,listed.why);
  const side=fakeEl({innerHTML:''});
  await workPlace.sidebar(side,{view:'in-flight'},{href:(t)=>JSON.stringify(t),api:async(p)=>p.endsWith('/tree')?body:p.endsWith('/projects')?rec:p.includes('missions=1')?listed:{sent:[]}},new AbortController().signal);
  for(const w of['<b>Northwind</b>','Photo sheet','Zines','iPhone'])assert.ok(side.innerHTML.includes(w),w);
  assert.ok(!/<b>Northwind<\/b><\/span><span class="or-tree-count">0<\/span>/.test(side.innerHTML),'no zero count');
});
test('Views draw before the recorded-projects read answers',async()=>{
  let release;const gate=new Promise((r)=>{release=r;});const side=fakeEl({innerHTML:''});
  const done=workPlace.sidebar(side,{view:'in-flight'},{href:()=>'/x',api:async(p)=>p.endsWith('/tree')?{ok:true,tree:{views:{'in-flight':0},projects:[],workstreams:[],agents:[]}}
    :p.endsWith('/projects')?(await gate,{ok:true,projects:[]}):{sent:[]}},new AbortController().signal);
  await new Promise((r)=>setTimeout(r,10));assert.match(side.innerHTML,/In flight/,'Views are there while the Files scan is out');
  release();await done;
});
test('history: an unrecorded actor drops "by someone"; a known one stays',async()=>{
  // The item page renders history through historyRuns, so check the behaviour, not the
  // old source line. A run's who is '' for an actor that reads "someone", and the page writes " by <who>" only when who is set.
  const {historyRuns}=await import('../web/places/work/view.mjs');
  const src=fs.readFileSync(new URL('../web/places/work/index.mjs',import.meta.url),'utf8');
  assert.ok(src.includes('${r.who ? ` by ${whoOf(r)}` : ""}'),'the page names a run only when it has a who (a template part: escaped by lit-html; whoOf adds the machine when two agents share the name)');
  const runs=historyRuns([{state:'pending',at:'2026-11-19T06:00:00Z',by:'x@unknown',provenance:null},
    {state:'done',at:'2026-11-19T06:10:00Z',by:'cus-owner@external',actor:{kind:'you'},provenance:'principal:v1'}],{});
  assert.deepEqual(runs.map((r)=>r.who),['','you'],'an unrecorded actor drops; a known one stays');
});

// Under 'Started from', how the owning request ended, from Core's closure.
test('the owning request ending reads from Core closure, under Started from',async()=>{
  const cfg=fixture();const root=cfg.roots.work;const REQ='qitem-20261115223046-000000000000000a',NEXT='qitem-20261116000000-0123456789abcdef';
  fs.writeFileSync(path.join(root,'nwx/missions/photo/slices/a/SPEC.md'),'---\nid: NW.0.1.1\n---\n# Print readiness\n## Requirements\n- R1 Print waits.\n## Plan basis\nRecord: the print-readiness ask in '+REQ+'\nApplies to: R1\n');
  const row=(over)=>({qitemId:REQ,summary:'Find out whether the photo sheet stays ready to print',state:'done',tags:['project:nwx','mission:NW.0.1'],destinationSession:'workshop-lead@nwx',sourceSession:'owner@nwx',
    closureReason:'no-follow-on',resolution:'The photo sheet now waits for displayed photos before Print. Native cancel still needs a check.',...over});
  const read=async(r,extra={})=>{let body;await handle({method:'GET',url:'http://x/api/places/work/plan?project=nwx&mission=photo&slice=a'},{},{path:'/plan',viewer:{owner:true,entityId:'maya'},cfg,json:(_r,_s,b)=>{body=b;return true;},
    daemon:async(p)=>{const u=new URL(p,'http://fake');if(u.pathname===`/api/queue/${REQ}`)return{status:200,body:r};if(extra[u.pathname])return{status:200,body:extra[u.pathname]};if(u.pathname==='/api/queue/list')return{status:200,body:[]};return{status:404,body:null};}});return body;};
  const html=(b)=>slicePage(b,ctx);
  let b=await read(row());assert.equal(b.ok,true,b.why);
  assert.deepEqual(b.slice.planBasis.item.ending,{reason:'no-follow-on',resolution:'The photo sheet now waits for displayed photos before Print. Native cancel still needs a check.'});
  assert.ok(html(b).includes('Ended here: The photo sheet now waits for displayed photos before Print.'),'first sentence only');
  assert.ok(!html(b).includes('Native cancel'),'only the first sentence');
  b=await read(row({state:'in-progress',closureReason:null,resolution:null}));assert.equal(b.slice.planBasis.item.ending,undefined,'still open: no line');
  fs.writeFileSync(path.join(root,'nwx/missions/photo/slices/a/SPEC.md'),'---\nid: NW.0.1.1\n---\n# Print readiness\n## Requirements\n- R1 Print waits.\n## Plan basis\nRecord: '+REQ+' and '+NEXT+'\nApplies to: R1\n');
  b=await read(row());assert.equal(b.slice.planBasis.item.ending,undefined,'a citation naming two items is ambiguous: no ending');
  fs.writeFileSync(path.join(root,'nwx/missions/photo/slices/a/SPEC.md'),'---\nid: NW.0.1.1\n---\n# Print readiness\n## Requirements\n- R1 Print waits.\n## Plan basis\nRecord: [first]('+REQ+') and [second]('+NEXT+')\nApplies to: R1\n');
  b=await read(row());assert.equal(b.slice.planBasis.item.ending,undefined,'two Markdown-linked items are ambiguous too');
  fs.writeFileSync(path.join(root,'nwx/missions/photo/slices/a/SPEC.md'),'---\nid: NW.0.1.1\n---\n# Print readiness\n## Requirements\n- R1 Print waits.\n## Plan basis\nRecord: [first]('+REQ+') and GEN-0002\nApplies to: R1\n');
  b=await read(row());assert.equal(b.slice.planBasis.item?.ending,undefined,'a link plus a short reference is ambiguous');
  // '[GEN-0001](qitem-X)' where X's own reference IS GEN-0001 is ONE request, so its ending shows.
  fs.writeFileSync(path.join(root,'nwx/missions/photo/slices/a/SPEC.md'),'---\nid: NW.0.1.1\n---\n# Print readiness\n## Requirements\n- R1 Print waits.\n## Plan basis\nRecord: [GEN-0001]('+REQ+')\nApplies to: R1\n');
  b=await read(row({tags:['project:nwx','mission:NW.0.1','ref:GEN-0001']}));
  assert.equal(b.slice.planBasis.item?.ref,'GEN-0001','the item records reference GEN-0001');
  assert.equal(b.slice.planBasis.item.ending?.reason,'no-follow-on','its own reference is not a second request');
  fs.writeFileSync(path.join(root,'nwx/missions/photo/slices/a/SPEC.md'),'---\nid: NW.0.1.1\n---\n# Print readiness\n## Requirements\n- R1 Print waits.\n## Plan basis\nRecord: the print-readiness ask in '+REQ+'\nApplies to: R1\n');
  for(const[reason,want]of[['canceled','Canceled: The photo sheet'],['denied','Declined: The photo sheet']]){b=await read(row({closureReason:reason}));assert.ok(html(b).includes(want),reason);}
  b=await read(row({closureReason:'superseded',closureTarget:NEXT}),{[`/api/queue/${NEXT}`]:{qitemId:NEXT,summary:'Print readiness, second round',state:'pending',tags:[],destinationSession:'workshop-build@nwx'}});
  assert.match(html(b),/Replaced by Print readiness, second round →/);
  b=await read(row({state:'handed-off',closureReason:'handed_off_to',closureTarget:NEXT}),{[`/api/queue/${NEXT}`]:{qitemId:NEXT,summary:'x',state:'pending',tags:[],destinationSession:'workshop-build@nwx'}});
  assert.match(html(b),/Continued by .+ →/);
  b=await read(row({state:'handed-off',closureReason:'handed_off_to',closureTarget:'checker-5@lab'}));   // Core's native shape: a seat
  assert.match(html(b),/Continued by checker-5</,'without a roster, the recorded target by its seat name, never the whole address');assert.ok(!/Continued by checker-5(?:@lab)? →/.test(html(b)),'no link without a successor item');
});

// An empty In flight says where conversations live and what shows up there; other empty views keep
// 'Nothing here.'.
test('the empty In flight view explains conversations and tracked work; Done stays plain',async()=>{
  const signal=new AbortController().signal,c={href:()=>'/x',lead:'orch-lead@nwx',api:async(p)=>p.includes('/list?')?{ok:true,items:[]}:null};
  const flight=fakeEl({innerHTML:''});await workPlace.main(flight,{view:'in-flight'},c,signal);
  assert.ok(flight.innerHTML.includes('Nothing in flight. Conversations live in Agents. When your lead takes on a request that needs real work, it shows up here, from in flight to done.'),flight.innerHTML);
  assert.ok(!flight.innerHTML.includes('Nothing here.'));
  const done=fakeEl({innerHTML:''});await workPlace.main(done,{view:'done'},c,signal);
  assert.ok(done.innerHTML.includes('Nothing here.'));assert.ok(!done.innerHTML.includes('Conversations live in Agents'));
});
