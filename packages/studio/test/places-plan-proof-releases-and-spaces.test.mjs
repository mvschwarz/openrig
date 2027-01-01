// A project's releases in order, its spaces
// as cards, Other missions for anything else, and a space's calm page. Shapes come only from mission.yaml metadata. Invented records.
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {handle} from '../server/places/work.mjs';import {missionShape} from '../server/places/lib/planproof.mjs';import {spacePage} from './browser/work-plan-static.mjs';
import {_closeStores,_resetAgents} from '../server/places/lib/context.mjs';
const NOW = new Date(2026, 11, 4, 12); // The file timestamps and rendering clock share a fixture day.
const dirs=[];test.afterEach(()=>{_closeStores();_resetAgents();for(const d of dirs.splice(0))fs.rmSync(d,{recursive:true,force:true});});
const yaml=(id,meta='')=>`schema: openrig.mission/v0alpha1\nmetadata:\n  id: ${id}\n${meta}composition:\n  slices:\n    - ref: slices/a/slice.yaml\n`;
const spec=(id,extra='')=>`---\nid: ${id}\n---\n# Slice ${id}\n${extra}`;
function fixture(missions){const root=fs.mkdtempSync(path.join(os.tmpdir(),'reader-rel-'));dirs.push(root);
  const files={'nwx/project.yaml':'schema: openrig.project/v0alpha1\nmetadata:\n  id: nwx\n'};
  for(const[m,meta]of Object.entries(missions)){files[`nwx/missions/${m}/mission.yaml`]=yaml(m.toUpperCase(),meta);files[`nwx/missions/${m}/slices/a/SPEC.md`]=spec(`${m}.a`,'## Requirements\n- R1 Keep it.\n  Observable: it stays.\n');}
  if(missions.reliability!==undefined)files['nwx/missions/reliability/mission.yaml']=yaml('RELIABILITY',missions.reliability)+'    - ref: slices/n/slice.yaml\n';
  files['nwx/missions/reliability/incidents.md']='# Incidents\n';files['nwx/missions/reliability/slices/n/SPEC.md']=spec('reliability.n','Notes on Safari uploads.\n');
  for(const[p,s]of Object.entries(files)){fs.mkdirSync(path.dirname(path.join(root,p)),{recursive:true});fs.writeFileSync(path.join(root,p),s);fs.utimesSync(path.join(root,p),NOW,NOW);}
  return{cfg:{daemon:'http://invented',dataDir:path.join(root,'.data'),daemonId:'invented-reader-rel',roots:{work:root}}};}
async function get(cfg,q,rows=[]){let body;await handle({method:'GET',url:'http://x/api/places/work/plan?'+q},{},{path:'/plan',viewer:{owner:true,entityId:'maya'},cfg,json:(_r,_s,b)=>{body=b;return true;},
  daemon:async p=>{const u=new URL(p,'http://fake');if(u.pathname==='/api/queue/list'){let r=rows;for(const t of u.searchParams.getAll('tag'))r=r.filter(x=>x.tags.includes(t));return{status:200,body:r};}return{status:200,body:[]};}});return body;}
const ctx={href:(t)=>JSON.stringify(t),lead:'lead@nwx'};
const MISSIONS={beta:'  shape: release\n  order: 1\n  status: shipped\n  shipped_on: 2026-11-03\n',billing:'  shape: release\n  order: 2\n  status: active\n',
  onboarding:'  shape: release\n  order: 3\n  status: planned\n',teams:'  shape: release\n  order: 4\n  status: proposed\n  proposed_by: lead\n',
  extra:'  shape: release\n  order: 3\n  status: planned\n',loose:'  shape: release\n  status: planned\n',reliability:'  shape: space\n',research:'  shape: space\n',
  oldstyle:'',odd:'  shape: train\n'};

test('the shape, order and status come only from metadata; anything else is not recorded',()=>{
  assert.deepEqual(missionShape(yaml('B','  shape: release\n  order: 2\n  status: active\n')),{shape:'release',shapeRaw:'release',name:null,order:2,status:'active',statusWords:'In progress',proposed:false,proposedBy:null,shippedOn:null});
  assert.equal(missionShape(yaml('B','  shape: release\n  status: release-ready\n')).statusWords,'Candidate');
  assert.equal(missionShape(yaml('B','  shape: release\n  status: on-hold\n')).statusWords,'on-hold','other values verbatim');
  assert.equal(missionShape(yaml('release-0.7.13')).shape,null,'never from a name or version');
  assert.equal(missionShape(yaml('B','  shape: release\n  shape: space\n')).shape,null,'a repeated key is not a choice');
  assert.equal(missionShape(yaml('B','  shape: release\n  order: first\n')).order,null,'order is an integer, never parsed from words');
  assert.equal(missionShape(yaml('B','  shape: space\n  status: proposed\n')).proposed,false,'only a release can be a proposed release');
  assert.equal(missionShape(yaml('B','  shape: release\n  status: shipped\n  shipped_on: 2026-02-30\n')).shippedOn,null,'a real calendar date only');});

test('releases in order, a shared order, the unordered group, the proposal dashed; spaces as cards; Other missions',async()=>{
  const{cfg}=fixture(MISSIONS);const b=await get(cfg,'project=nwx&missions=1');assert.equal(b.ok,true);
  const src=fs.readFileSync(new URL('../web/places/work/index.mjs',import.meta.url),'utf8');
  // A project's spaces are its Services now (a legacy recorded space reads as a service).
  for(const w of ['<h3 class="h3s">Releases</h3>','These share a place in the order','Order not recorded','<h3 class="h3s">Services</h3>','<h3 class="h3s">Other missions</h3>',
    'Releases run in order, each through the same steps, from plan to publish.',' A dashed one is proposed: nothing is planned until you ask.',
    'Recorded as “'])assert.ok(src.includes(w),w);
  assert.ok(!src.includes('<h3 class="h3s">Spaces</h3>'),'no Spaces heading');
  const by=Object.fromEntries(b.missions.map(m=>[m.id,m.shape]));
  assert.equal(by.beta.shippedOn,'2026-11-03');assert.equal(by.teams.proposed,true);
  assert.ok(b.missions.find(m=>m.id==='teams').folder?.path.endsWith('missions/teams'),'a proposed release carries its folder for the ask');
  assert.ok(src.includes('kind: "release"'),'the proposed release asks about itself');assert.equal(by.oldstyle.shape,null);assert.equal(by.odd.shape,'unknown');
  assert.equal(b.missions.find(m=>m.id==='reliability').intent,null);});

test('a space is calm: no stage or proof counts for it, its own files (not slices/), its notes slice card, its items',async(t)=>{
  const{cfg}=fixture({reliability:MISSIONS.reliability});
  const rows=[{qitemId:'qitem-rel-1',summary:'Send the Safari fix to production?',state:'pending',tags:['project:nwx','mission:RELIABILITY'],destinationSession:'human@maya',sourceSession:'ops@nwx',humanIntent:'decision',tsUpdated:'2026-11-16T00:00:00Z'}];
  const b=await get(cfg,'project=nwx&mission=reliability',rows);assert.equal(b.ok,true);
  assert.deepEqual(b.mission.files.map(f=>f.name),['incidents.md','mission.yaml'],'its own folder, without slices/');
  assert.equal(b.slices.find(s=>s.notes).notes.updated, NOW.toISOString(), "the reader preserves the fixture mtime");
  // Match the fixture file timestamps, independently of the machine date.
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const html=spacePage(b,ctx,{table:(items)=>`<table data-n="${items.length}"></table>`,items:b.items});
  for(const w of ['<span class="lab">Space</span>','Ongoing work: no finish line.','<h3 class="h3s">Lately</h3>','Everything recorded in this space.','<h3 class="h3s">Slices</h3>','<h3 class="h3s">Files</h3>','>incidents.md</a>'])assert.ok(html.includes(w),w);
  assert.match(html,/Notes · updated today/,'the notes slice card');
  for(const w of ['class="loop"','Plan and proof','Phase'])assert.ok(!html.includes(w),w);});

test('an un-shaped mission gets the calm Mission page with its slices as the top-down map',async()=>{
  const{cfg}=fixture({oldstyle:''});const b=await get(cfg,'project=nwx&mission=oldstyle');assert.equal(b.ok,true);assert.equal(b.mission.shape.shape,null);
  const html=spacePage(b,ctx,{table:()=>'<table></table>',items:b.items,kind:'mission'});
  assert.ok(html.includes('<span class="lab">Mission</span>'));assert.ok(!html.includes('no finish line'));assert.ok(!html.includes('Everything recorded in this mission.'),'nothing recorded under it: no empty Lately table');
  // Work for missions: a mission's slices are a table (slice, owner, where, next step, proof, last moved), not a box map.
  assert.ok(html.includes('class="tbl wk-slices"'),'the slices are the table');assert.ok(!html.includes('An arrow means the one above finishes first.'));
  for(const w of ['Release','Phase','Plan and proof'])assert.ok(!html.includes(w),w);});
test('the map is drawn top-down: a dependency sits on the row below, and its edge runs downward',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'reader-rel-td-'));dirs.push(root);
  const files={'p/project.yaml':'schema: openrig.project/v0alpha1\nmetadata:\n  id: p\n','p/missions/m/mission.yaml':'schema: openrig.mission/v0alpha1\nmetadata:\n  id: M\ncomposition:\n  slices:\n    - ref: slices/a/slice.yaml\n    - ref: slices/b/slice.yaml\n',
    'p/missions/m/slices/a/SPEC.md':spec('M.a'),'p/missions/m/slices/b/SPEC.md':'---\nid: M.b\ndepends_on: [M.a]\n---\n# B\n'};
  for(const[p,s]of Object.entries(files)){fs.mkdirSync(path.dirname(path.join(root,p)),{recursive:true});fs.writeFileSync(path.join(root,p),s);}
  const b=await get({daemon:'http://invented',dataDir:path.join(root,'.data'),daemonId:'td',roots:{work:root}},'project=p&mission=m');
  const {missionMap}=await import('./browser/work-plan-static.mjs');const html=missionMap(b,ctx);
  const top=(k)=>Number(new RegExp(`data-slice="${k}" data-row="(\\d+)"`).exec(html)[1]);assert.equal(top('a'),0);assert.equal(top('b'),1);
  const d=/data-from="a" data-to="b" d="M(\d+) (\d+) C\d+ \d+,\d+ \d+,\d+ (\d+)"/.exec(html);assert.ok(d,'an edge from a to b');assert.ok(Number(d[3])>Number(d[2]),'it runs downward');});

// ---- a shipped release's own promised-versus-delivered ledger ----
import {parseDelivered,deliveredRef} from '../server/places/lib/planproof.mjs';import {shippedPage} from './browser/work-plan-static.mjs';
const LEDGER='# Promised and delivered\nRelease: BETA\nCut: v0.1.0\n\n## P1\nPromise: Ten beta users can sign up\nResult: Met\nEvidence:\n- slices/a/SPEC.md\n## P2\nPromise: Uploads work on phones\nResult: Mixed\nHow: iPhone Safari stalls on big files.\n## P3\nPromise: An album opens in under 2 seconds\nResult: Not run\n## P4\nPromise: Something odd\nResult: PARTIAL\n## Known issues\n- Large uploads can stall on iPhone Safari.\n';
test('the ledger: P sections with the four result words as recorded, others verbatim, duplicates Not known; a legacy table; nothing invented',()=>{
  const d=parseDelivered(LEDGER);assert.deepEqual(d.rows.map(r=>r.result),['Met','Mixed','Not run',null]);assert.equal(d.rows[3].resultRaw,'PARTIAL','never turned into Mixed');
  assert.equal(d.cut,'v0.1.0');assert.deepEqual(d.knownIssues,['Large uploads can stall on iPhone Safari.']);
  assert.ok(parseDelivered('## P1\nPromise: a\nResult: Met\n## P1\nPromise: b\nResult: Not met\n').rows.every(r=>r.notKnown),'both duplicates stay visible as Not known');
  const t=parseDelivered('# X\n| Promise | Result | Note |\n|---|---|---|\n| A | not met | slow |\n');assert.equal(t.legacyTable,true);assert.equal(t.rows[0].result,'Not met');assert.equal(t.rows[0].id,null);
  assert.equal(parseDelivered('# X\nJust prose about the release.\n').unread,true);
  assert.equal(deliveredRef('composition:\n  mission_markdown:\n    delivered: DELIVERED.md\n'),'DELIVERED.md');assert.equal(deliveredRef('delivered: DELIVERED.md\n'),null,'only at its nesting');});
test('the shipped page shows the ledger as recorded, the tally, the cut words and the fixed caption',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'reader-rel-s19-'));dirs.push(root);
  const files={'nwx/project.yaml':'schema: openrig.project/v0alpha1\nmetadata:\n  id: nwx\n',
    'nwx/missions/beta/mission.yaml':'schema: openrig.mission/v0alpha1\nmetadata:\n  id: BETA\n  shape: release\n  order: 1\n  status: shipped\n  shipped_on: 2026-11-03\ncomposition:\n  mission_markdown:\n    delivered: DELIVERED.md\n  slices:\n    - ref: slices/a/slice.yaml\n',
    'nwx/missions/beta/DELIVERED.md':LEDGER,'nwx/missions/beta/slices/a/SPEC.md':spec('beta.a'),
    'nwx/missions/nolog/mission.yaml':'schema: openrig.mission/v0alpha1\nmetadata:\n  id: NOLOG\n  shape: release\n  status: shipped\ncomposition:\n  slices: []\n'};
  for(const[p,s]of Object.entries(files)){fs.mkdirSync(path.dirname(path.join(root,p)),{recursive:true});fs.writeFileSync(path.join(root,p),s);}
  const cfg={daemon:'http://invented',dataDir:path.join(root,'.data'),daemonId:'s19',roots:{work:root}};
  const b=await get(cfg,'project=nwx&mission=beta');assert.equal(b.ok,true);assert.ok(b.mission.delivered.rows[0].evidence[0].file,'evidence resolves from the mission folder');
  const html=shippedPage(b,ctx);
  for(const w of ['<span class="lab">Release</span>','Promised and delivered','1 met · 1 mixed · 1 not run','What was promised','What happened','PARTIAL',"Version: v0.1.0 · Can't confirm this matches the current version",'Open the record →',
    'Shipped means it went out, not that every promise was met. Each row is as recorded at the release.',"What's in it",'Known issues','Large uploads can stall on iPhone Safari.'])assert.ok(html.includes(w),w);
  assert.ok(!html.includes('class="loop"'),'no phases reconstructed');
  const wrong=shippedPage({...b,mission:{...b.mission,delivered:{...b.mission.delivered,release:'v0.9'}}},ctx);
  assert.ok(wrong.includes('This record names “v0.9”. Studio can\'t confirm it\'s for this release.'),'a record naming another release is not confirmed for this one');
  assert.ok(wrong.includes('What was promised')&&wrong.includes('What happened')&&wrong.includes('PARTIAL'),'the other release\'s rows remain readable');
  assert.ok(!wrong.includes('1 met')&&!wrong.includes('Version:')&&!wrong.includes('Known issues'),'the other record is not tallied or attributed to this release');
  assert.ok(wrong.includes('Open the record →'),'the record stays one click away');
  const n=shippedPage(await get(cfg,'project=nwx&mission=nolog'),ctx);assert.ok(n.includes('Promised and delivered not recorded'));assert.ok(n.includes('Shipped means it went out'));});

test('until a lifecycle is bound: the release record, "No running lifecycle recorded for this release", no phase bar, the map with item and blocked counts',async()=>{
  const{cfg}=fixture({billing:MISSIONS.billing});
  const rows=[{qitemId:'qitem-rel-b1',summary:'Put checkout on staging',state:'blocked',tags:['project:nwx','mission:BILLING','slice:billing.a'],destinationSession:'dev-impl@nwx',tsUpdated:'2026-11-16T00:00:00Z'},
    {qitemId:'qitem-rel-b2',summary:'Write the test plan',state:'in-progress',tags:['project:nwx','mission:BILLING','slice:billing.a'],destinationSession:'dev-qa@nwx',tsUpdated:'2026-11-16T00:00:00Z'}];
  const b=await get(cfg,'project=nwx&mission=billing',rows);assert.equal(b.ok,true);
  const {releasePage}=await import('./browser/work-plan-static.mjs');const html=releasePage(b,ctx);
  for(const w of ['<span class="lab">Release</span>','In progress',"This release's steps can't be read right now.",'<h3 class="h3s">Slices</h3>','2 items · 1 blocked'])assert.ok(html.includes(w),w);
  for(const w of ['class="loop"','data-mview'])assert.ok(!html.includes(w),w);});

// ---- phases: from the bound instance only (Core's routes), catalog keyed to its profile ----
import {releasePhases} from '../server/places/lib/planproof.mjs';
const CAT=JSON.parse(fs.readFileSync(new URL('./fixtures/release-phases.json',import.meta.url),'utf8'));
const allSteps=CAT.phases.flatMap(p=>p.steps);
const inst=(state)=>({profile:'release-boundary-v0',steps:allSteps.map(id=>({id,state:state(id),required:true,receipt:state(id)==='closed'?'recorded':'missing'})),frontier:[]});
test('releasePhases: the catalog only for its own profile; done, now, not started; Build and merge from the slice work; differences named',()=>{
  const plan=new Set(CAT.phases[0].steps);
  const v=releasePhases(inst(id=>plan.has(id)?'closed':id==='exact-release-candidate'?'active':'pending'),CAT,{known:true,total:3,open:1});
  assert.deepEqual(v.phases.map(p=>p.state),['done','now','now','not-started','not-started','not-started']);
  assert.equal(v.phases[1].movedOnWithOpen,true,'open build work stays visible alongside candidate activity');
  assert.equal(releasePhases(inst(()=>'pending'),CAT,{known:true,total:0,open:0}).phases[1].state,'none-linked','never vacuous Done');
  assert.equal(releasePhases(inst(()=>'pending'),CAT,{known:false}).phases[1].state,'unreadable');
  assert.deepEqual(releasePhases({...inst(()=>'pending'),profile:'openrig-release'},CAT,{known:true,total:0,open:0}),{raw:true,now:[]},'an unrelated profile is never classified');
  const fewer={...inst(()=>'pending'),steps:[...inst(()=>'pending').steps.slice(1),{id:'new-step',state:'pending'}]};
  const f=releasePhases(fewer,CAT,{known:true,total:0,open:0});assert.deepEqual(f.notInInstance,[allSteps[0]]);assert.deepEqual(f.unmapped.map(x=>x.id),['new-step']);
  assert.equal(releasePhases(inst(id=>'closed'),CAT,{known:true,total:2,open:0}).phases.every(p=>p.id==='build-and-merge'?p.state==='moved-on':p.state==='done'),true);
  const noReceipt=inst(()=>'closed');noReceipt.steps[0]={...noReceipt.steps[0],required:true,receipt:'missing'};
  assert.equal(releasePhases(noReceipt,CAT,{known:true,total:2,open:0}).phases[0].state,'receipt-missing','never an accepted Done');});
test('the page: the strip, "you decide" only when Publish is with the person, the Now line with its holder and next check, the honest notes',async()=>{
  const{cfg}=fixture({billing:MISSIONS.billing});const b=await get(cfg,'project=nwx&mission=billing');
  const {releasePage}=await import('./browser/work-plan-static.mjs');
  const lc={...inst(id=>CAT.phases[0].steps.includes(id)||CAT.phases[2].steps.includes(id)||CAT.phases[3].steps.includes(id)?'closed':id==='public-release'?'waiting':'pending'),
    frontier:[{step:'public-release',owner:'human@maya',queueState:'blocked',who:{kind:'you'},backstop:{dueAt:'2026-11-16T18:00:00Z'}}],sources:[{path:'/w/project.yaml',file:{root:'work',path:'nwx/project.yaml'}}]};
  lc.view=releasePhases(lc,CAT,{known:true,total:2,open:0});lc.view.now=lc.view.now.map(f=>({...f,who:{kind:'you'},decision:true}));
  const html=releasePage({...b,mission:{...b.mission,lifecycle:lc}},ctx);
  for(const w of ['aria-label="Where this release is"','✓ Plan','Moved on to Candidate','Publish · you decide','<span class="lab">Now</span>','Public release</span> · you · blocked','title="public-release"','The next check is','Show all steps','Open the steps file →'])assert.ok(html.includes(w),w);
  const info={...lc,view:{...lc.view,now:lc.view.now.map(f=>({...f,decision:false}))}};
  assert.ok(!releasePage({...b,mission:{...b.mission,lifecycle:info}},ctx).includes('you decide'),'an informational item with the person is not a decision');
  const agent={...lc,view:{...lc.view,now:lc.view.now.map(f=>({...f,who:{kind:'agent',name:'Root'}}))}};
  const h2=releasePage({...b,mission:{...b.mission,lifecycle:agent}},ctx);assert.ok(!h2.includes('you decide'));assert.ok(h2.includes('Public release</span> · With Root · blocked'),'the packet\'s queue state');
  assert.ok(releasePage({...b,mission:{...b.mission,lifecycle:{none:true}}},ctx).includes('No steps are recorded for this release.'));});
test('lifecycleOf through the plan route: the execution view finds this mission\'s instance, then its steps; several running are never picked between',async()=>{
  const{cfg}=fixture({billing:MISSIONS.billing});
  const wf={instanceId:'wf-1',status:'active',scope:{project:'nwx',mission:'BILLING'},lifecycleBinding:{identity:{project:'nwx',mission:'BILLING',lifecycleProfile:'release-boundary-v0'},dependencies:allSteps.map(stepId=>({stepId,dependsOn:[]})),graphSource:{requiredSteps:allSteps},sources:[]},boundaryObligations:allSteps.map(stepId=>({stepId,state:'pending'})),frontierPackets:[]};
  const run=async(instances)=>{let body;await handle({method:'GET',url:'http://x/api/places/work/plan?project=nwx&mission=billing'},{},{path:'/plan',viewer:{owner:true,entityId:'maya'},cfg,json:(_r,_s,x)=>{body=x;return true;},
    daemon:async p=>{const u=new URL(p,'http://fake');if(u.pathname==='/api/views/execution')return{status:200,body:{rows:[{lifecycle_instances:instances}]}};
      if(u.pathname.startsWith('/api/workflow/'))return{status:200,body:wf};if(u.pathname==='/api/queue/list')return{status:200,body:[]};return{status:200,body:[]};}});return body.mission.lifecycle;};
  const one=await run([{instanceId:'wf-1',status:'active',identity:{project:'nwx',mission:'BILLING'}}]);assert.equal(one.id,'wf-1');assert.equal(one.view.raw,true);
  // The bound source is compared by sha256 before it's offered as the steps file.
  const yamlPath=path.join(cfg.roots.work,'nwx/project.yaml'),real=(await import('node:crypto')).createHash('sha256').update(fs.readFileSync(yamlPath)).digest('hex');
  wf.lifecycleBinding.sources=[{kind:'project',path:yamlPath,sha256:real},{kind:'mission',path:path.join(cfg.roots.work,'nwx/missions/billing/mission.yaml'),sha256:'0'.repeat(64)}];
  const hashed=await run([{instanceId:'wf-1',status:'active',identity:{project:'nwx',mission:'BILLING'}}]);assert.deepEqual(hashed.sources.map(x=>x.matches),[true,false]);
  assert.deepEqual(await run([]),{none:true});
  assert.deepEqual((await run([{instanceId:'a',status:'active',identity:{project:'nwx',mission:'BILLING'}},{instanceId:'b',status:'active',identity:{project:'nwx',mission:'BILLING'}}])).conflict,['a','b']);
  assert.deepEqual(await run([{instanceId:'x',status:'active',identity:{mission:'OTHER'}}]),{none:true},'another mission\'s instance is never this one\'s');});


test('a space recorded shipped keeps both recorded facts without becoming a release',async()=>{
  const{cfg}=fixture({reliability:'  shape: space\n  status: shipped\n'});const b=await get(cfg,'project=nwx&mission=reliability');
  const html=spacePage(b,ctx,{table:()=>'',items:[]});assert.ok(html.includes('<span class="lab">Space</span>'));assert.ok(html.includes('>Shipped</span>'));assert.ok(!html.includes('class="loop"'));assert.ok(!html.includes('Promised and delivered'));
});
test('a closed step missing its receipt stays named even while other members are pending',async()=>{
  const{cfg}=fixture({billing:MISSIONS.billing});const b=await get(cfg,'project=nwx&mission=billing');const lc=inst(()=> 'pending');lc.steps[0]={...lc.steps[0],state:'closed',receipt:'missing'};
  lc.view=releasePhases(lc,CAT,{known:true,total:0,open:0});assert.equal(lc.view.phases[0].receiptMissing,true);const{releasePage}=await import('./browser/work-plan-static.mjs');const html=releasePage({...b,mission:{...b.mission,lifecycle:lc}},ctx);
  assert.ok(html.includes('Plan · a step closed without its record'));assert.ok(!html.includes('✓ Plan'));
});

// ---- regressions, one each ----
test('Core binds the lifecycle by the mission NAME; Studio asks for every recorded address before saying none',async()=>{
  const{cfg}=fixture({billing:'  name: release-one\n  shape: release\n  order: 2\n  status: active\n'});
  const wf={instanceId:'wf-n',status:'active',scope:{project:'nwx',mission:'release-one'},lifecycleBinding:{identity:{project:'nwx',mission:'release-one',lifecycleProfile:'release-boundary-v0'},sources:[],
    dependencies:allSteps.map(stepId=>({stepId,dependsOn:[]}))},boundaryObligations:allSteps.map(stepId=>({stepId,state:'pending',receiptState:'not-required',required:false})),frontierPackets:[]};
  let body;await handle({method:'GET',url:'http://x/api/places/work/plan?project=nwx&mission=billing'},{},{path:'/plan',viewer:{owner:true,entityId:'maya'},cfg,json:(_r,_s,x)=>{body=x;return true;},
    daemon:async p=>{const u=new URL(p,'http://fake');if(u.pathname==='/api/views/execution')return{status:200,body:{rows:[{lifecycle_instances:u.searchParams.get('mission')==='release-one'?[{instanceId:'wf-n',status:'active',identity:{project:'nwx',mission:'release-one'},scope:{project:'nwx',mission:'release-one'}}]:[]}]}};
      if(u.pathname==='/api/workflow/wf-n')return{status:200,body:wf};return{status:200,body:[]};}});
  assert.equal(body.mission.lifecycle.id,'wf-n','found by its recorded name, not "No steps"');});
test('no open build work before Candidate is neutral, never Done or a ✓',()=>{
  const v=releasePhases(inst(id=>CAT.phases[0].steps.includes(id)?'closed':'pending'),CAT,{known:true,total:3,open:0});
  assert.equal(v.phases[1].state,'quiet');});
test('a ledger naming another release keeps its rows readable but out of this release\'s results and totals',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'reader-rel-h3-'));dirs.push(root);
  const files={'nwx/project.yaml':'schema: openrig.project/v0alpha1\nmetadata:\n  id: nwx\n','nwx/missions/beta/mission.yaml':'schema: openrig.mission/v0alpha1\nmetadata:\n  id: BETA\n  shape: release\n  status: shipped\ncomposition:\n  mission_markdown:\n    delivered: DELIVERED.md\n  slices: []\n',
    'nwx/missions/beta/DELIVERED.md':LEDGER.replace('Release: BETA','Release: REL.OTHER')};
  for(const[p,s]of Object.entries(files)){fs.mkdirSync(path.dirname(path.join(root,p)),{recursive:true});fs.writeFileSync(path.join(root,p),s);}
  const html=shippedPage(await get({daemon:'http://invented',dataDir:path.join(root,'.data'),daemonId:'h3',roots:{work:root}},'project=nwx&mission=beta'),ctx);
  assert.ok(html.includes('This record names “REL.OTHER”.'));assert.ok(html.includes('Ten beta users can sign up'),'rows readable');assert.ok(!html.includes('1 met'),'never tallied as this release\'s');});
test('a shipped ledger matches the recorded mission name as well as its exact id or title',async()=>{
  const {cfg}=fixture({billing:MISSIONS.billing});
  const b=await get(cfg,'project=nwx&mission=billing');
  const mission={...b.mission,shape:{...b.mission.shape,name:'billing-native'},delivered:{pointer:'DELIVERED.md',rows:[{promise:'A recorded promise',result:'Met'}]}};
  for(const release of [mission.recordedId,mission.title,'billing-native']){
    const html=shippedPage({mission:{...mission,delivered:{...mission.delivered,release}},slices:[]},ctx);
    assert.ok(html.includes('1 met'),release);
    assert.ok(!html.includes("can't confirm it's for this release"),release);
  }
  const wrong=shippedPage({mission:{...mission,delivered:{...mission.delivered,release:'Billing-native'}},slices:[]},ctx);
  assert.ok(wrong.includes("can't confirm it's for this release"));
  assert.ok(!wrong.includes('1 met'),'a near name never matches');
});
test('a space shows its proposals dashed; an ended space reads as history',()=>{
  const d={mission:{id:'r',title:'Reliability',shape:{shape:'space'}},slices:[{key:'p',title:'Faster uploads',proposed:{by:'ops',open:1},intent:'Try chunked uploads.'},{key:'a',title:'Safari',stage:{key:'build'},counts:null}]};
  const h=spacePage(d,ctx,{table:()=>'',items:[]});assert.ok(h.includes('class="rel propd"'));assert.ok(h.includes('Proposed by ops. Try chunked uploads.'));assert.ok(h.includes('Proposed, but 1 item is open.'));
  const e=spacePage({...d,mission:{...d.mission,ended:{word:'closed',open:0}}},ctx,{table:()=>'',items:[]});assert.ok(e.includes('Not continued'));assert.ok(!e.includes('no finish line'));});
test('a proposed release says its real open work; a proposed slice without promises reads calmly',async()=>{
  const {releasePage,slicePage}=await import('./browser/work-plan-static.mjs');
  const r=releasePage({mission:{id:'t',title:'Team plans',shape:{shape:'release',proposed:true,proposedBy:'lead'},open:2,folder:{root:'work',path:'nwx/missions/t'}},slices:[]},ctx);
  for(const w of ['Proposed by lead.','Proposed, but 2 items are open.','Ask lead to plan this →'])assert.ok(r.includes(w),w);assert.ok(!r.includes('steps'),'no steps lookup for a proposal');
  const{cfg}=fixture({billing:MISSIONS.billing});const b=await get(cfg,'project=nwx&mission=billing');
  const s=slicePage({...b,mission:b.mission,slice:{key:'p',title:'Proposed thing',proposed:{by:null,open:0},rows:[],planBasis:null,deps:null}},ctx);
  for(const w of ["Requirements aren't numbered",'No plan basis recorded','Out of scope not recorded','Plan and proof'])assert.ok(!s.includes(w),w);assert.ok(s.includes('Proposed.'));});

test('a ledger\'s relative evidence link is relative to the ledger file, never a same-named mission-level file',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'reader-rel-rel-'));dirs.push(root);
  const files={'nwx/project.yaml':'schema: openrig.project/v0alpha1\nmetadata:\n  id: nwx\n',
    'nwx/missions/beta/mission.yaml':'schema: openrig.mission/v0alpha1\nmetadata:\n  id: BETA\n  shape: release\n  status: shipped\ncomposition:\n  mission_markdown:\n    delivered: reports/DELIVERED.md\n  slices: []\n',
    'nwx/missions/beta/reports/DELIVERED.md':'# Promised and delivered\nRelease: BETA\n## P1\nPromise: A\nResult: Met\nEvidence:\n- proof/check.md (source hypotheses only)\n',
    'nwx/missions/beta/reports/proof/check.md':'# the right one\n','nwx/missions/beta/proof/check.md':'# the WRONG one\n'};
  for(const[p,s]of Object.entries(files)){fs.mkdirSync(path.dirname(path.join(root,p)),{recursive:true});fs.writeFileSync(path.join(root,p),s);}
  const b=await get({daemon:'http://invented',dataDir:path.join(root,'.data'),daemonId:'rel',roots:{work:root}},'project=nwx&mission=beta');
  assert.equal(b.mission.delivered.rows[0].evidence[0].file.path,'nwx/missions/beta/reports/proof/check.md');
  const html=shippedPage(b,ctx);assert.match(html,/>check\.md \(source hypotheses only\)<\/a>/);assert.ok(!html.includes('>proof/check.md'),'the note stays, but the relative path is not the visible label');});

// ---- more regressions ----
test('a proposal with drafted R ids reads as a proposal; an untimed backstop is said in plain words, no invented time',async()=>{
  const {slicePage,releasePage}=await import('./browser/work-plan-static.mjs');
  const{cfg}=fixture({billing:MISSIONS.billing});const b=await get(cfg,'project=nwx&mission=billing');
  const s=slicePage({...b,slice:{key:'p',title:'Team plans',proposed:{by:'ops',open:0},rows:[{id:'R1',text:'One bill for the team.',observable:'The invoice lists both seats.',status:'not-yet'},{id:'R2',text:'No observable here.',status:'not-yet'}],planBasis:null,deps:null,stage:{key:'prove'}}},ctx);
  assert.ok(s.includes('One bill for the team.'),'drafted promises stay readable');
  assert.ok(s.includes("How you'll know: The invoice lists both seats."),'r2 6786f369: the drafted Observable stays readable in As written');
  assert.equal((s.match(/How you'll know:/g)||[]).length,1,'a row without an Observable adds no empty line');for(const w of ['Proof still owed','No plan basis recorded','What you get'])assert.ok(!s.includes(w),w);
  const lc={...inst(()=>'pending'),frontier:[],sources:[]};lc.view=releasePhases(lc,CAT,{known:true,total:0,open:0});
  const mk=(backstop)=>({...lc,view:{...lc.view,now:[{step:'test-plan',state:'waiting',queueState:'blocked',who:{kind:'agent',name:'dev-qa'},backstop,phase:'plan'}]}});
  const h=(bs)=>releasePage({...b,mission:{...b.mission,lifecycle:mk(bs)}},ctx);
  assert.match(h({mechanism:'blocker-transition / queue-stuck-sweep',dueAt:null,owner:'lead@nwx'}),/It moves when what it's waiting on changes \(lead\)\./);
  assert.match(h({mechanism:'UNVERIFIED: no timed backstop',dueAt:null}),/No timed check is recorded\./);
  assert.match(h({mechanism:'watchdog:01M7',dueAt:null,owner:'lead@nwx'}),/It's checked regularly; no time is recorded \(lead\)\./);
  assert.match(h({mechanism:'queue-stuck-sweep:pickup',dueAt:null,owner:'lead@nwx'}),/It's checked if it gets stuck \(lead\)\./);
  assert.match(h({mechanism:'watchdog:01M7',dueAt:'2026-11-16T18:00:00Z',owner:'lead@nwx'}),/The next check is .*\(lead\)\./);
  assert.doesNotMatch(h({mechanism:'none (terminal obligation)',dueAt:null}),/next check|moves when/);});
