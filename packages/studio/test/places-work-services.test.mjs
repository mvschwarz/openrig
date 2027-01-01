// Workshapes: Work shows
// Missions and Services. A mission's SPEC.md `workshape: service` (or a legacy mission.yaml `shape: space`; SPEC wins) makes it a service,
// read for health: owner, open, oldest open, needs you, stuck (Core's own pickup judgement), last activity, its areas and documents.
// Invented records.
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {handle,stuckOf,healthOf} from '../server/places/work.mjs';import {workshapeOf,parseSpec} from '../server/places/lib/planproof.mjs';
import * as svc from '../web/places/work/services.mjs';import { fakeEl, toHtml as htmlString } from './browser/tpl-string.mjs';
// The views return lit-html templates; these read them as the HTML a browser draws (test/browser/tpl-string.mjs).
const asHtml=(f)=>(...a)=>htmlString(f(...a)).replace(/&#39;/g,"'");;   // a browser's DOM keeps ' as is in text
const servicesOverview=asHtml(svc.servicesOverview),servicePage=asHtml(svc.servicePage),areaPage=asHtml(svc.areaPage),missionsOverview=asHtml(svc.missionsOverview),{stuckWords}=svc;
import workPlace from '../web/places/work/index.mjs';
import {_closeStores,_resetAgents} from '../server/places/lib/context.mjs';
const dirs=[];test.afterEach(()=>{_closeStores();_resetAgents();for(const d of dirs.splice(0))fs.rmSync(d,{recursive:true,force:true});});
const NOW=Date.now(),ago=(h)=>new Date(NOW-h*3600e3).toISOString(),ahead=(h)=>new Date(NOW+h*3600e3).toISOString();
const myaml=(id,slices,meta='')=>`schema: openrig.mission/v0alpha1\nkind: mission\nmetadata:\n${id?`  id: ${id}\n`:''}  name: "${id||'scaffolded'}"\n  status: planned\n${meta}composition:\n  slices:\n${slices.map((s)=>`    - ref: slices/${s}/slice.yaml\n      active: true\n`).join('')}`;
const SVC_SPEC='---\nid: OPS.1\nintent: "Every agent has a working model account."\nworkshape: service\nstatus: active\nrelied_on_by: ["every Claude and Codex seat", "Sam"]\nroster: "none yet"\nowner: "admin-a@ops"\nstandby: "agent-a@ops"\n---\n\n# Accounts\n';
function fixture(){const root=fs.mkdtempSync(path.join(os.tmpdir(),'work-services-'));dirs.push(root);
  const files={'ops/project.yaml':'schema: openrig.project/v0alpha1\nkind: project\nmetadata:\n  id: ops\n  name: Shop Ops\n',
    'ops/missions/accounts/mission.yaml':myaml('OPS.1',['claude-pool','codex-pool']),'ops/missions/accounts/SPEC.md':SVC_SPEC,
    'ops/missions/accounts/POLICY.md':'# Policy\n','ops/missions/accounts/RUNBOOK.md':'# Runbook\n','ops/missions/accounts/NOTES.md':'# Notes\n',
    'ops/missions/accounts/slices/claude-pool/SPEC.md':'---\nid: OPS.1.1\nintent: "No agent stops at a weekly limit."\nowner: "agent-a@ops"\nworkshape: service\n---\n# Claude pool\n',
    'ops/missions/accounts/slices/claude-pool/RUNBOOK.md':'# Moving an agent\n',
    'ops/missions/accounts/slices/codex-pool/SPEC.md':'---\nid: OPS.1.2\nworkshape: service\n---\n# Codex pool\n',
    'ops/missions/builder/mission.yaml':myaml('OPS.2',['a']),'ops/missions/builder/SPEC.md':'---\nid: OPS.2\nintent: "Build the lease worker."\n---\n# Lease worker\n',
    'ops/missions/builder/slices/a/SPEC.md':'---\nid: OPS.2.1\n---\n# Queue runner\n## Requirements\n- R1 Runs.\n',
    'ops/missions/legacy/mission.yaml':myaml('OPS.3',['n'],'  shape: space\n'),'ops/missions/legacy/SPEC.md':'---\nid: OPS.3\n---\n# Support\n','ops/missions/legacy/POLICY.md':'# Support policy\n','ops/missions/legacy/slices/n/SPEC.md':'---\nid: OPS.3.1\n---\n# Email\n',
    'ops/missions/storage/mission.yaml':myaml(null,['station-b']),'ops/missions/storage/SPEC.md':'---\nid: OPS.5\nworkshape: service\nowner: admin-b@ops\n---\n# Storage\n',
    'ops/missions/storage/slices/station-b/SPEC.md':'---\nid: OPS.5.1\nworkshape: service\n---\n# Station B\n',
    'ops/missions/sdlcwins/mission.yaml':myaml('OPS.4',['n'],'  shape: space\n'),'ops/missions/sdlcwins/SPEC.md':'---\nid: OPS.4\nworkshape: sdlc\n---\n# Was a space\n','ops/missions/sdlcwins/slices/n/SPEC.md':'---\nid: OPS.4.1\n---\n# Notes\n'};
  for(const[p,s]of Object.entries(files)){fs.mkdirSync(path.dirname(path.join(root,p)),{recursive:true});fs.writeFileSync(path.join(root,p),s);}
  return{daemon:'http://invented',dataDir:path.join(root,'.data'),daemonId:'invented-work-services',roots:{work:root}};}
const T=['project:ops','mission:accounts'];
const ROWS=[
  {qitemId:'qitem-20261119000000-svc00001',summary:'Approve a fourth Claude account?',state:'pending',tags:[...T,'slice:OPS.1.1'],destinationSession:'maya@external',sourceSession:'agent-a@ops',humanIntent:'decision',tsCreated:ago(48),tsUpdated:ago(47),pickup:{state:'unclaimed'}},
  {qitemId:'qitem-20261119000000-svc00002',summary:'Move four review agents',state:'in-progress',tags:[...T,'slice:OPS.1.1'],destinationSession:'agent-a@ops',tsCreated:ago(6),tsUpdated:ago(6),claimedAt:ago(6),pickup:{state:'stalled-after-claim',evidence:'no motion'}},
  {qitemId:'qitem-20261119000000-svc00003',summary:'Usage report sent',state:'done',tags:[...T,'slice:OPS.1.2'],destinationSession:'admin-a@ops',tsCreated:ago(2),tsUpdated:ago(0.2),pickup:{state:'terminal'}},
  {qitemId:'qitem-20261119000000-svc00004',summary:'Weekly usage check',state:'pending',tags:[...T],destinationSession:'admin-a@ops',tsCreated:ago(72),tsUpdated:ago(70),pickup:{state:'unclaimed'},waiting:{nextBackstop:{dueAt:ahead(1)}}},
  {qitemId:'qitem-20261119000000-svc00005',summary:'tester2 paused until the Codex limit resets',state:'blocked',tags:[...T,'slice:OPS.1.2'],destinationSession:'admin-a@ops',tsCreated:ago(3),tsUpdated:ago(3),pickup:{state:'parked'},waiting:{nextBackstop:{dueAt:ahead(5)}}},
  {qitemId:'qitem-20261119000000-svc00006',summary:'Rotate the Codex key',state:'pending',tags:[...T,'slice:OPS.1.2'],destinationSession:'admin-a@ops',tsCreated:ago(10),tsUpdated:ago(10),pickup:{state:'unclaimed'},waiting:{nextBackstop:{dueAt:ago(1)}}}];
async function get(cfg,q,rows=ROWS){let body;await handle({method:'GET',url:'http://x/api/places/work/plan?'+q},{},{path:'/plan',viewer:{owner:true,entityId:'maya'},cfg,json:(_r,_s,b)=>{body=b;return true;},
  daemon:async p=>{const u=new URL(p,'http://fake');if(u.pathname==='/api/queue/list'){let r=rows;for(const t of u.searchParams.getAll('tag'))r=r.filter(x=>x.tags.includes(t));return{status:200,body:r};}return{status:200,body:[]};}});return body;}
const ctx={href:(t)=>JSON.stringify(t),lead:'lead@ops'};

// Missing data never promotes a mission: an explicit workshape wins; else
// a SERVICE only by its SPEC's workshape: service or a service's own files (POLICY.md/RUNBOOK.md beside it); an owner: or standby: never makes one
// (owners belong on projects, missions, slices and services alike); everything else, a space included, is SDLC.
test('the workshape: SPEC workshape wins; a service record makes a service; a space alone is a mission',()=>{
  assert.deepEqual(workshapeOf('---\nworkshape: service\n---\n',''),{workshape:'service',source:'spec',conflict:false});
  assert.deepEqual(workshapeOf('---\nid: x\n---\n','metadata:\n  shape: space\n'),{workshape:'sdlc',source:null,conflict:false},'a space with no service record is a mission');
  assert.deepEqual(workshapeOf('---\nid: x\nowner: admin-b@ops\n---\n','metadata:\n  shape: space\n'),{workshape:'sdlc',source:null,conflict:false},'owner: alone is no service: a mission has owners too');
  assert.deepEqual(workshapeOf('---\nstandby: a@b\n---\n',''),{workshape:'sdlc',source:null,conflict:false},'standby: alone neither');
  assert.deepEqual(workshapeOf('---\nid: x\n---\n','metadata:\n  shape: space\n',{serviceFiles:true}),{workshape:'service',source:'record',conflict:false},'a POLICY.md or RUNBOOK.md beside it');
  assert.deepEqual(workshapeOf('---\nowner: ""\n---\n',''),{workshape:'sdlc',source:null,conflict:false},'an empty owner is no record');
  assert.deepEqual(workshapeOf('---\nworkshape: sdlc\n---\n','metadata:\n  shape: space\n'),{workshape:'sdlc',source:'spec',conflict:false},'SPEC wins; a space alone conflicts with nothing');
  assert.deepEqual(workshapeOf('---\nworkshape: sdlc\nowner: a@b\n---\n',''),{workshape:'sdlc',source:'spec',conflict:false},'an owner beside workshape: sdlc is no conflict');
  assert.deepEqual(workshapeOf('---\nworkshape: sdlc\n---\n','',{serviceFiles:true}),{workshape:'sdlc',source:'spec',conflict:true},'SPEC wins over service files, and says so');
  assert.deepEqual(workshapeOf('---\nid: x\n---\n','metadata:\n  shape: release\n'),{workshape:'sdlc',source:null,conflict:false});
  assert.equal(workshapeOf('---\nworkshape: service\nworkshape: sdlc\n---\n','').workshape,'sdlc','a repeated key is no choice');
  assert.equal(workshapeOf(null,null).workshape,'sdlc');});

test('a service SPEC is read for owner, standby, relied_on_by (flow or block list), roster and status',()=>{
  assert.deepEqual(parseSpec(SVC_SPEC).service,{owner:'admin-a@ops',standby:'agent-a@ops',reliedOnBy:['every Claude and Codex seat','Sam'],roster:'none yet',status:'active'});
  assert.deepEqual(parseSpec('---\nrelied_on_by:\n  - Sam\n  - front-desk\nstatus: done\n---\n# X\n').service.reliedOnBy,['Sam','front-desk']);
  assert.deepEqual(parseSpec('---\nrelied_on_by: ["every Claude and Codex seat on every rig", "Sam (money, models)"]\n---\n# X\n').service.reliedOnBy,['every Claude and Codex seat on every rig','Sam (money, models)'],'a quoted entry keeps its commas');
  assert.equal(parseSpec('---\nstatus: done\n---\n# X\n').service.status,null,'only a service status word');
  assert.deepEqual(parseSpec('# X\n').service,{owner:null,standby:null,reliedOnBy:null,roster:null,status:null});});

test("a 3-day-old owner hold with no wake is never stuck; an old-Core external wait like it still is", () => {
  const old = new Date(NOW - 3 * 86400000).toISOString();
  assert.equal(stuckOf({ qitemId: "h", state: "blocked", blockedOn: "external:owner-hold", tsUpdated: old }, NOW), null, "the person paused it");
  assert.equal(stuckOf({ qitemId: "v", state: "blocked", blockedOn: "external:vendor", tsUpdated: old }, NOW).kind, "blocked", "the old-Core rule still holds for other waits");
});

test("stuck is Core's own judgement: stalled after a claim, or unclaimed past its backstop; parked with a wake is waiting",()=>{
  const now=NOW;
  assert.equal(stuckOf(ROWS[1],now).kind,'stalled');assert.equal(stuckOf(ROWS[5],now).kind,'unclaimed');
  assert.equal(stuckOf(ROWS[3],now),null,'unclaimed with its backstop still ahead');assert.equal(stuckOf(ROWS[4],now),null,'parked on a named blocker with a wake set');
  assert.equal(stuckOf(ROWS[2],now),null,'done is never stuck');
  assert.equal(stuckOf({state:'blocked',tsUpdated:ago(30)},now).kind,'blocked','no pickup on the row (an older Core): blocked and unchanged over a day');
  assert.equal(stuckOf({state:'blocked',tsUpdated:ago(2)},now),null);
  assert.equal(stuckWords({kind:'stalled',since:ago(48)}),'Stuck: claimed 2 d ago, no progress since','stuck words for a stalled claim');});

test('a service plan: its health, each area (owner from its SPEC, else the service), the items in no area, Lately, what needs you, its documents',async()=>{
  const b=await get(fixture(),'project=ops&mission=accounts');assert.equal(b.ok,true,b.why);
  const m=b.mission,s=m.service;assert.equal(m.workshape,'service');assert.equal(m.workshapeSource,'spec');
  assert.equal(s.owner,'admin-a@ops');assert.equal(s.known,true);
  assert.deepEqual([s.open,s.needsYou,s.stuck],[5,1,2]);assert.equal(s.oldest,ROWS[3].tsCreated,'the oldest open item');
  assert.equal(s.last.title,'Usage report sent','the newest row, done or not');
  assert.equal(s.loose.count,1);assert.equal(s.loose.open,1);
  // The row names its open item, so 'Not in an area: 1 open' says which one.
  assert.equal(s.loose.openItems.length,1);assert.ok(s.loose.openItems[0].id&&typeof s.loose.openItems[0].title==='string',JSON.stringify(s.loose.openItems));
  assert.deepEqual(s.lately.map((i)=>i.title).slice(0,2),['Usage report sent','tester2 paused until the Codex limit resets']);
  assert.equal(s.lately[0].area,'Codex pool');assert.equal(s.lately.length,5);
  assert.deepEqual(s.attention.map((a)=>a.kind).sort(),['stuck','stuck','you']);
  assert.deepEqual(s.docs.map((d)=>d.name),['POLICY.md','RUNBOOK.md','NOTES.md','SPEC.md'],'only those present, in order');
  const cp=b.slices.find((x)=>x.id==='OPS.1.1').area,xp=b.slices.find((x)=>x.id==='OPS.1.2').area;
  assert.deepEqual([cp.owner,cp.ownerFromService,cp.open,cp.needsYou,cp.stuck],['agent-a@ops',false,2,1,1]);
  assert.deepEqual([xp.owner,xp.ownerFromService,xp.open,xp.stuck],['admin-a@ops',true,2,1],'the service owner');
  assert.deepEqual(cp.docs.map((d)=>d.name),['RUNBOOK.md','SPEC.md']);});

test('a scaffolded service records its id in SPEC.md only (rig scope): that id is its recorded id, so its health is known',async()=>{
  const rows=[{qitemId:'qitem-20261119000000-svc00007',summary:'Station B disk at 81%',state:'pending',tags:['project:ops','mission:storage','slice:station-b'],destinationSession:'admin-b@ops',tsCreated:ago(5),tsUpdated:ago(1)}];
  const b=await get(fixture(),'project=ops&mission=storage',rows);assert.equal(b.ok,true,b.why);
  assert.equal(b.mission.recordedId,'OPS.5');assert.equal(b.mission.identityWhy,null);assert.equal(b.mission.service.known,true);assert.equal(b.mission.service.open,1);
  assert.equal(b.slices[0].area.open,1);assert.equal(b.slices[0].area.owner,'admin-b@ops');
  const sd=await get(fixture(),'project=ops&mission=builder');assert.equal(sd.mission.recordedId,'OPS.2','an SDLC mission keeps its manifest id');});

test('an incomplete work read makes the health not known, never 0',async()=>{
  const cfg=fixture();let body;
  await handle({method:'GET',url:'http://x/api/places/work/plan?project=ops&mission=accounts'},{},{path:'/plan',viewer:{owner:true,entityId:'maya'},cfg,json:(_r,_s,b)=>{body=b;return true;},daemon:async()=>({status:500,body:null})});
  assert.equal(body.ok,true);assert.equal(body.mission.service.known,false);});

test('the project read: workshape for every mission, the service summary (no Lately or documents), each area summary; legacy space; SPEC wins',async()=>{
  const b=await get(fixture(),'project=ops&missions=1');assert.equal(b.ok,true,b.why);assert.equal(b.title,'Shop Ops');
  const by=Object.fromEntries(b.missions.map((m)=>[m.id,m]));
  assert.equal(by.accounts.workshape,'service');assert.equal(by.builder.workshape,'sdlc');assert.equal(by.legacy.workshape,'service','a space with a POLICY.md beside it is a service (its record)');assert.equal(by.sdlcwins.workshape,'sdlc','SPEC wins');
  assert.equal(by.accounts.service.open,5);assert.equal(by.accounts.service.lately,undefined);assert.equal(by.accounts.service.docs,undefined);
  assert.equal(by.accounts.slices.find((x)=>x.id==='OPS.1.1').area.open,2);assert.equal(by.builder.service,undefined);});

test('an area plan carries its own items for its page',async()=>{
  const b=await get(fixture(),'project=ops&mission=accounts&slice=OPS.1.1');assert.equal(b.ok,true,b.why);
  assert.equal(b.mission.workshape,'service');assert.deepEqual(b.slice.area.items.map((i)=>i.title).sort(),['Approve a fourth Claude account?','Move four review agents']);});

test('the service page is a health view: no stages or proof; Needs you, Areas with Not in an area, Lately, How it runs',async()=>{
  const b=await get(fixture(),'project=ops&mission=accounts');const h=servicePage(b,ctx);
  for(const w of['<span class="lab">Service</span>','Accounts','Every agent has a working model account.','Owner <b><span title="admin-a@ops">admin-a</span></b>','Standby','Relied on by <b>every Claude and Codex seat, Sam</b>',
    'Open items','Oldest open','Need you','Last activity','<h3 class="h3s">Needs you</h3>','>Decide<','>Stuck<','Stuck: claimed','<h3 class="h3s">Areas</h3>','Claude pool','Codex pool','Not in an area',
    '<h3 class="h3s">Lately</h3>','<h3 class="h3s">How it runs</h3>','<b>Policy</b>','<b>Runbook</b>','<b>Its folder</b>','A service is never done: items finish, and the responsibility continues.','dot bad'])assert.ok(h.includes(w),w);
  for(const w of['Proven','proven','Plan and proof','class="loop"','Register'])assert.ok(!h.includes(w),w);
  // Under 'Not in an area', the open item's title links to it.
  const li=b.mission.service.loose.openItems[0];assert.ok(h.includes('data-loose-items')&&h.includes(li.title),'the open item is named');
  // A service with no areas is all one row, and it names its open items too.
  const none=servicePage({...b,slices:[]},ctx);assert.ok(none.includes('Not in an area')&&none.includes('data-loose-items')&&none.includes(li.title),'no areas: the one row names them');});

test('the area page: part of its service, its owner (the service’s, said so), Open with age, Lately, documents',async()=>{
  const b=await get(fixture(),'project=ops&mission=accounts&slice=OPS.1.2');const h=areaPage(b,ctx);
  for(const w of['<span class="lab">Area</span>','Codex pool','Part of','Accounts','(the service’s)','<h3 class="h3s">Open</h3>','Rotate the Codex key','Stuck: nobody has picked it up','<h3 class="h3s">Lately</h3>','Usage report sent'])assert.ok(h.includes(w),w);});

test('the overviews group by project; a retired service folds away; no green',async()=>{
  const b=await get(fixture(),'project=ops&missions=1');const ok=b.missions.filter((m)=>m.ok!==false);
  const groups=[{project:'ops',title:'Shop Ops',services:ok.filter((m)=>m.workshape==='service'),missions:ok.filter((m)=>m.workshape!=='service')}];
  const h=servicesOverview(groups,ctx);
  for(const w of['<h2 class="t" style="margin-top:4px">Services</h2>','Standing responsibilities others rely on.','Shop Ops','Accounts','Support','admin-a','standby agent-a','Grouped by project.'])assert.ok(h.includes(w),w);
  assert.match(h, /<span class="sub">Stuck<\/span><b class="bad">2<\/b>/, 'both stuck items belong to one service');
  assert.ok(!h.includes('dot ok'),'no green');
  const ret=servicesOverview([{...groups[0],services:groups[0].services.map((m)=>m.id==='legacy'?{...m,service:{...m.service,status:'retired'}}:m)}],ctx);assert.match(ret,/Retired \(1\)/);
  const mo=missionsOverview(groups,ctx,(m)=>`<a class="rel">${m.title}</a>`);
  for(const w of['Missions','Bounded work: each one plans, builds, proves and finishes.','Lease worker','Was a space'])assert.ok(mo.includes(w),w);assert.ok(!mo.includes('Accounts'));});

test('routes: /services and /missions are the overviews; their hrefs are plain',()=>{
  assert.deepEqual(workPlace.parse(['services']),{services:'all'});assert.deepEqual(workPlace.parse(['missions']),{missions:'all'});
  assert.equal(workPlace.parse(['services','x']),null);assert.equal(workPlace.href({services:'all'}),'/services');assert.equal(workPlace.href({missions:'all'}),'/missions');
  assert.equal(workPlace.href({mission:'accounts',project:'ops'}),'/mission/accounts?project=ops','missions and services keep their addresses');});

test('the sidebar: Missions and Services, each grouped by project; the selected service unfolds its areas; Not in a mission or service',async()=>{
  const listed=await get(fixture(),'project=ops&missions=1');
  const side=fakeEl({innerHTML:''});
  await workPlace.sidebar(side,{mission:'accounts',project:'ops'},{href:(t)=>JSON.stringify(t),api:async(p)=>p.endsWith('/tree')?{ok:true,tree:{views:{'in-flight':1},workstreams:[],agents:[],projects:[{id:'ops',count:6,missions:[{id:'accounts',count:6,slices:[]}]}]}}:p.endsWith('/projects')?{ok:true,projects:['ops']}:p.includes('missions=1')?listed:{sent:[]}},new AbortController().signal);
  const H=side.innerHTML;
  for(const w of['<span>Missions</span>','<span>Services</span>','Lease worker','Accounts','Claude pool','Codex pool','<b>Shop Ops</b>'])assert.ok(H.includes(w),w);
  assert.ok(!H.includes('Not in a mission or service'),'an empty view is not listed');
  assert.ok(H.indexOf('<span>Missions</span>')<H.indexOf('Lease worker')&&H.indexOf('Lease worker')<H.indexOf('<span>Services</span>')&&H.indexOf('<span>Services</span>')<H.indexOf('Accounts'));
  assert.ok(!H.includes('Not in a slice'));
  const other=fakeEl({innerHTML:''});
  await workPlace.sidebar(other,{view:'in-flight'},{href:(t)=>JSON.stringify(t),api:async(p)=>p.endsWith('/tree')?{ok:true,tree:{views:{},workstreams:[],agents:[],projects:[{id:'ops',count:0,missions:[]}]}}:p.endsWith('/projects')?{ok:true,projects:[]}:p.includes('missions=1')?listed:{sent:[]}},new AbortController().signal);
  // The selected service's areas are open; another page's are drawn folded (its toggle opens them), never shown open.
  const fold=(h)=>{const m=/<button class="or-tree-toggle[^"]*" type="button" data-key="[^"]*" aria-expanded="(true|false)" aria-controls="(wkg\d+)" aria-label="Accounts">(?:<span class="wk-ic"[^>]*>[^<]*<\/span>)?<\/button>/.exec(h);return m&&{open:m[1]==='true',hidden:h.includes(`<div class="or-tree-group" id="${m[2]}" hidden="">`),before:h.indexOf(`id="${m[2]}"`)<h.indexOf('Claude pool')};};
  assert.deepEqual(fold(H),{open:true,hidden:false,before:true},'the selected service unfolds its areas');
  assert.ok(other.innerHTML.includes('Accounts'));
  assert.deepEqual(fold(other.innerHTML),{open:false,hidden:true,before:true},'areas only open under the selected service');});

test('a project with no services keeps its Missions sidebar and no Services section',async()=>{
  const listed={ok:true,project:'nwx',title:'Northwind',missions:[{id:'photo',ok:true,recordedId:'NW.0.1',title:'Photo sheet',workshape:'sdlc',shape:{shape:'release',order:1},slices:[]}]};
  const side=fakeEl({innerHTML:''});
  await workPlace.sidebar(side,{view:'in-flight'},{href:(t)=>JSON.stringify(t),api:async(p)=>p.endsWith('/tree')?{ok:true,tree:{views:{},workstreams:[],agents:[],projects:[{id:'nwx',count:0,missions:[]}]}}:p.endsWith('/projects')?{ok:true,projects:[]}:p.includes('missions=1')?listed:{sent:[]}},new AbortController().signal);
  assert.ok(side.innerHTML.includes('Photo sheet'));assert.ok(side.innerHTML.includes('<span>Missions</span>'));assert.ok(!side.innerHTML.includes('<span>Services</span>'));});

// Core's compact rows elide `waiting` (fieldsElided), so a service read compact could never see "unclaimed past its
// backstop". This daemon behaves like Core: with compact=1 it drops waiting (and body). A service reads in full; an SDLC mission stays compact.
test('a service reads its rows in full, so an unclaimed row past its backstop is stuck against a Core that elides waiting when compact', async () => {
  const cfg = fixture(), seen = [];
  const like = async (p) => { const u = new URL(p, 'http://fake'); if (u.pathname !== '/api/queue/list') return { status: 200, body: [] };
    seen.push(u.searchParams.get('compact') ?? (u.searchParams.get('activeOnly') === '1' ? 'open-full' : 'full')); let r = ROWS; for (const t of u.searchParams.getAll('tag')) r = r.filter((x) => x.tags.includes(t));
    if (u.searchParams.get('activeOnly') === '1') r = r.filter((x) => ['pending', 'in-progress', 'blocked'].includes(x.state));
    if (u.searchParams.get('compact') === '1') r = r.map(({ waiting, body, ...x }) => ({ ...x, fieldsElided: ['body', 'waiting'] }));
    return { status: 200, body: r }; };
  let body; await handle({ method: 'GET', url: 'http://x/api/places/work/plan?project=ops&mission=accounts' }, {}, { path: '/plan', viewer: { owner: true, entityId: 'maya' }, cfg, json: (_r, _s, b) => { body = b; return true; }, daemon: like });
  // The compact read stays (history can be long); one full read of OPEN rows supplies their waiting.
  assert.equal(body.ok, true, body.why); assert.ok(seen.includes('1') && seen.includes('open-full') && !seen.includes('full'), 'compact for all, full only for open rows: ' + JSON.stringify(seen));
  const codex = body.slices.find((s) => s.key === 'codex-pool');
  assert.equal(codex.area.stuck, 1, 'Rotate the Codex key: unclaimed past its backstop is stuck'); assert.equal(codex.area.stuckFirst.kind, 'unclaimed');
  seen.length = 0; let sdlc; await handle({ method: 'GET', url: 'http://x/api/places/work/plan?project=ops&mission=builder' }, {}, { path: '/plan', viewer: { owner: true, entityId: 'maya' }, cfg, json: (_r, _s, b) => { sdlc = b; return true; }, daemon: like });
  assert.ok(seen.length && seen.every((x) => x === '1'), 'an SDLC mission keeps the compact read: ' + JSON.stringify(seen));
  assert.equal(body.mission.service.stuck, 2, 'stalled (pickup) and unclaimed past its backstop (waiting from the open read)');
});

// An invalid SPEC id, an unread open-rows read, an unread area; also a wake on the older-Core
// fallback, escaping, SPEC-id tagging.
test('SF1: a service SPEC id that is not a valid id is no recorded id, and Studio never asks Core for an unfiltered list', async () => {
  const cfg = fixture(), root = cfg.roots.work, seen = [];
  fs.mkdirSync(path.join(root, 'ops/missions/badid/slices/a'), { recursive: true });
  fs.writeFileSync(path.join(root, 'ops/missions/badid/mission.yaml'), myaml(null, ['a']));
  fs.writeFileSync(path.join(root, 'ops/missions/badid/SPEC.md'), '---\nid: ops tools\nworkshape: service\n---\n# Bad id\n');
  fs.writeFileSync(path.join(root, 'ops/missions/badid/slices/a/SPEC.md'), '---\nid: OPS.9.1\n---\n# A\n');
  const daemon = async (p) => { const u = new URL(p, 'http://fake'); if (u.pathname === '/api/queue/list') { seen.push(u.search); let r = ROWS; for (const t of u.searchParams.getAll('tag')) r = r.filter((x) => x.tags.includes(t)); return { status: 200, body: r }; } return { status: 200, body: [] }; };
  let one; await handle({ method: 'GET', url: 'http://x/api/places/work/plan?project=ops&mission=badid' }, {}, { path: '/plan', viewer: { owner: true, entityId: 'maya' }, cfg, json: (_r, _s, b) => { one = b; return true; }, daemon });
  assert.equal(one.ok, true, one.why); assert.equal(one.mission.recordedId, null); assert.equal(one.mission.service.known, false, 'no recorded id: not known');
  let all; await handle({ method: 'GET', url: 'http://x/api/places/work/plan?project=ops&missions=1' }, {}, { path: '/plan', viewer: { owner: true, entityId: 'maya' }, cfg, json: (_r, _s, b) => { all = b; return true; }, daemon });
  assert.equal(all.ok, true, 'the whole project still reads'); assert.ok(all.missions.find((m) => m.id === 'accounts').service.open >= 1);
  assert.ok(seen.every((q) => q.includes('tag=')), 'never an unfiltered list: ' + JSON.stringify(seen.filter((q) => !q.includes('tag='))));
});

test('SF2: when the open-rows read fails, stuck is not known (said once), never shown as none; a stalled claim still counts', async () => {
  const cfg = fixture();
  const daemon = async (p) => { const u = new URL(p, 'http://fake'); if (u.pathname !== '/api/queue/list') return { status: 200, body: [] };
    if (u.searchParams.get('activeOnly') === '1') return { status: 500, body: null };
    let r = ROWS; for (const t of u.searchParams.getAll('tag')) r = r.filter((x) => x.tags.includes(t)); return { status: 200, body: r.map(({ waiting, ...x }) => x) }; };
  let b; await handle({ method: 'GET', url: 'http://x/api/places/work/plan?project=ops&mission=accounts' }, {}, { path: '/plan', viewer: { owner: true, entityId: 'maya' }, cfg, json: (_r, _s, x) => { b = x; return true; }, daemon });
  assert.equal(b.ok, true); const s = b.mission.service;
  assert.equal(s.known, true); assert.equal(s.stuckKnown, false); assert.equal(s.stuck, 1, 'the stalled claim (pickup is on every row); the unclaimed one is not guessed');
  assert.equal(b.slices.find((x) => x.id === 'OPS.1.2').area.stuckKnown, false);
  assert.ok(servicePage(b, ctx).includes("Studio couldn't check whether open items are past their pickup deadline"));
  const ov = servicesOverview([{ project: 'ops', title: 'Ops', services: [{ ...b.mission, id: 'accounts', service: { ...s, stuck: 0 } }] }], ctx);
  assert.match(ov, /<span class="sub">Stuck<\/span><b class="">—<\/b>/, 'never "0" stuck when it could not be checked');
});

test('SF3: an area whose work could not be read never says "Nothing open" or "Nothing recorded"', async () => {
  const cfg = fixture(); let b;
  await handle({ method: 'GET', url: 'http://x/api/places/work/plan?project=ops&mission=accounts&slice=OPS.1.1' }, {}, { path: '/plan', viewer: { owner: true, entityId: 'maya' }, cfg, json: (_r, _s, x) => { b = x; return true; }, daemon: async () => ({ status: 500, body: null }) });
  assert.equal(b.ok, true); assert.equal(b.slice.area.known, false);
  const h = areaPage(b, ctx); for (const w of ['Nothing open.', 'Nothing recorded in this area yet.']) assert.ok(!h.includes(w), w);
});

test('lows: the older-Core fallback respects a wake; titles and words are escaped; rows tagged with the SPEC id count', async () => {
  assert.equal(stuckOf({ state: 'blocked', tsUpdated: ago(30), waiting: { nextBackstop: { dueAt: ahead(1) } } }, NOW), null, 'a wake ahead is waiting');
  const evil = { id: 'x', title: '<script>alert(1)</script>', intent: '<img src=x onerror=1>', service: { owner: '<b>o</b>@ops', known: true, open: 1, last: { at: ago(1), title: '<i>t</i>' } } };
  const h = servicesOverview([{ project: 'p', title: '<p>', services: [evil] }], ctx);
  for (const w of ['<script>', '<img', '<b>o</b>', '<i>t</i>']) assert.ok(!h.includes(w), w);
  const rows = [{ qitemId: 'qitem-20261119000000-svc00008', summary: 'Tagged by SPEC id', state: 'pending', tags: ['project:ops', 'mission:OPS.5', 'slice:OPS.5.1'], destinationSession: 'admin-b@ops', tsCreated: ago(2), tsUpdated: ago(1) }];
  const b = await get(fixture(), 'project=ops&mission=storage', rows);
  assert.equal(b.mission.service.known, true); assert.equal(b.mission.service.open, 1, 'mission:<SPEC id> binds'); assert.equal(b.slices[0].area.open, 1, 'slice:<SPEC id> binds');
});

// A project's missions are read a few at a time, in parallel, so Work's Missions and Services don't wait on one
// read after another: same answer, same order.
test('the project read reads its missions in parallel (bounded) and keeps their sorted order and answer',async()=>{
  const cfg=fixture();let inFlight=0,peak=0;
  const slow=async p=>{const u=new URL(p,'http://fake');inFlight++;peak=Math.max(peak,inFlight);await new Promise((r)=>setTimeout(r,15));inFlight--;
    if(u.pathname==='/api/queue/list'){let r=ROWS;for(const t of u.searchParams.getAll('tag'))r=r.filter(x=>x.tags.includes(t));return{status:200,body:r};}return{status:200,body:[]};};
  let body;await handle({method:'GET',url:'http://x/api/places/work/plan?project=ops&missions=1'},{},{path:'/plan',viewer:{owner:true,entityId:'maya'},cfg,json:(_r,_s,b)=>{body=b;return true;},daemon:slow});
  assert.equal(body.ok,true);assert.deepEqual(body.missions.map((m)=>m.id),['accounts','builder','legacy','sdlcwins','storage'],'sorted, as before');
  assert.ok(peak>1,`missions read in parallel (peak ${peak})`);
  const seq=await get(fixture(),'project=ops&missions=1');
  assert.deepEqual(body.missions.map((m)=>[m.id,m.ok,m.workshape,m.service?.open??null]),seq.missions.map((m)=>[m.id,m.ok,m.workshape,m.service?.open??null]),'the same answer');
});

// A service's id can collide with old missions elsewhere whose rows have no project tag, and one project-less row
// mustn't blank a whole service. A service matches rows within its own project: another project's rows are never borrowed, project-less rows aren't counted, and the service and
// each area say how many there are, keeping every count Studio can read.
test('a service counts its own project\'s rows; project-less rows are named, never blanking it; another project\'s never borrowed', async () => {
  const extra = [
    { qitemId: 'qitem-20261120000000-np000001', summary: 'An old mission elsewhere with the same id', state: 'pending', tags: ['mission:OPS.1'], destinationSession: 'someone@other', tsCreated: ago(400), tsUpdated: ago(400) },
    { qitemId: 'qitem-20261120000000-np000002', summary: 'Untagged ask in the Claude pool', state: 'pending', tags: ['mission:accounts', 'slice:OPS.1.1'], destinationSession: 'agent-a@ops', tsCreated: ago(1), tsUpdated: ago(1) },
    { qitemId: 'qitem-20261120000000-np000003', summary: "Another project's accounts work", state: 'pending', tags: ['project:other', 'mission:accounts'], destinationSession: 'x@other', tsCreated: ago(500), tsUpdated: ago(0.1) }];
  const rows = [...ROWS, ...extra];
  const b = await get(fixture(), 'project=ops&mission=accounts', rows); assert.equal(b.ok, true, b.why);
  const s = b.mission.service;
  assert.equal(s.known, true, 'never "not known" for want of a project tag'); assert.equal(s.noProject, 2);
  assert.deepEqual([s.open, s.needsYou, s.stuck], [5, 1, 2], 'the same counts as without the strays'); assert.equal(s.oldest, ROWS[3].tsCreated, 'the 400 h stray is not the oldest');
  assert.equal(s.last.title, 'Usage report sent', "another project's newer row is never this service's last activity");
  assert.ok(!s.lately.some((i) => /elsewhere|Untagged|Another/.test(i.title)) && !s.attention.some((i) => /elsewhere|Untagged|Another/.test(i.title)));
  assert.equal(b.mission.open, 5, "the mission's open count is the service's own"); assert.equal(b.mission.identityWhy, null);
  const cp = b.slices.find((x) => x.id === 'OPS.1.1').area, xp = b.slices.find((x) => x.id === 'OPS.1.2').area;
  assert.deepEqual([cp.known, cp.open, cp.noProject], [true, 2, 1]); assert.deepEqual([xp.known, xp.noProject], [true, 0]);
  const listed = await get(fixture(), 'project=ops&missions=1', rows); const acc = listed.missions.find((m) => m.id === 'accounts');
  assert.deepEqual([acc.open, acc.service.open, acc.service.noProject, acc.service.known], [5, 5, 2, true]);
  const ov = servicesOverview([{ project: 'ops', title: 'Shop Ops', services: listed.missions.filter((m) => m.workshape === 'service') }], ctx);
  assert.ok(ov.includes('2 items without a project'), 'the overview row says how many'); assert.ok(!ov.includes('not known'));
  assert.ok(!ov.includes("Some services' work couldn't be read completely"));
  assert.match(servicePage(b, ctx), /2 items without a project aren(&#39;|&#x27;|')t counted here: they name this service but not its project\./, 'the words are escaped HTML');
  assert.ok(servicePage(b, ctx).includes('1 item without a project'), "the Claude pool's row in Areas");
  const area = await get(fixture(), 'project=ops&mission=accounts&slice=OPS.1.1', rows);
  assert.deepEqual(area.slice.area.items.map((i) => i.title).sort(), ['Approve a fourth Claude account?', 'Move four review agents'], 'the area lists only its own project\'s rows');
  assert.match(areaPage(area, ctx), /1 item without a project isn(&#39;|&#x27;|')t counted here: it names this area but not its project\./);
  const clean = await get(fixture(), 'project=ops&mission=accounts'); assert.equal(clean.mission.service.noProject, 0);
  assert.ok(!servicePage(clean, ctx).includes('without a project'), 'nothing said when every row is labelled');
});

test('an SDLC mission keeps its rule: a row without a project still makes completion not known', async () => {
  const rows = [{ qitemId: 'qitem-20261120000000-np000004', summary: 'Unlabelled build step', state: 'pending', tags: ['mission:OPS.2', 'slice:OPS.2.1'], destinationSession: 'dev@ops', tsCreated: ago(2), tsUpdated: ago(1) }];
  const b = await get(fixture(), 'project=ops&mission=builder', rows); assert.equal(b.ok, true, b.why);
  assert.equal(b.itemsKnown, false); assert.match(b.itemsWhy, /isn't labelled with its project/); assert.equal(b.mission.service, undefined);
});

// The service's schedule, from the reminder whose id its SPEC.md names beside the duty, and what it handled in the last day.
test('a service page shows each standing duty\'s clock from its reminder, and what the service handled in the last day',async()=>{
  const cfg=fixture(),spec=path.join(cfg.roots.work,'ops/missions/accounts/SPEC.md'),ID='01JQ7Z4X9M2K8V3N5P6R7S8T9W';
  fs.appendFileSync(spec,`\n## Standing duties\n- Weekly usage check (watchdog ${ID})\n- Answer account requests within a day\n`);
  const asked=[];let body;
  await handle({method:'GET',url:'http://x/api/places/work/plan?project=ops&mission=accounts'},{},{path:'/plan',viewer:{owner:true,entityId:'maya'},cfg,json:(_r,_s,b)=>{body=b;return true;},
    daemon:async p=>{const u=new URL(p,'http://fake');asked.push(u.pathname);
      if(u.pathname===`/api/watchdog/${ID}`)return{status:200,body:{jobId:ID,state:'active',intervalSeconds:604800,lastEvaluationAt:ago(24),lastFireAt:ago(24),registeredAt:ago(24*30)}};
      if(u.pathname==='/api/queue/list'){let r=ROWS;for(const t of u.searchParams.getAll('tag'))r=r.filter(x=>x.tags.includes(t));return{status:200,body:r};}return{status:200,body:[]};}});
  assert.equal(body.ok,true,body.why);
  const s=body.mission.service;
  assert.equal(s.duties.length,2);
  assert.deepEqual([s.duties[0].words,s.duties[0].every,s.duties[0].state,s.duties[0].next],['Weekly usage check','Weekly','on-schedule',new Date(Date.parse(ago(24))+604800e3).toISOString()]);
  assert.deepEqual([s.duties[1].words,s.duties[1].state],['Answer account requests within a day','unnamed'],'a duty with no reminder is listed, not dropped');
  assert.ok(asked.includes(`/api/watchdog/${ID}`));
  assert.equal(typeof s.handled.day,'number');
  const h=htmlString(svc.servicePage(body,ctx));
  assert.match(h,/WEEKLY DUTY/);assert.match(h,/Weekly usage check/);assert.match(h,/On schedule/);assert.match(h,/handled in the last day · \d+ for you/);
  assert.match(h,/Answer account requests within a day[\s\S]*No reminder named on its line/);
  // A stopped reminder and a service with no duty naming one are said plainly.
  const stopped=htmlString(svc.scheduleHtml({duties:[{words:'Weekly usage check',known:true,every:'Weekly',state:'stopped',next:null}],handled:{day:0,forYou:0}}));
  assert.match(stopped,/Stopped/);
  assert.match(htmlString(svc.scheduleHtml({duties:[],handled:{day:3,forYou:1}})),/No standing duty here names its reminder yet[\s\S]*3 handled in the last day · 1 for you/);
  assert.equal(svc.scheduleHtml({}),'','a page with neither (the project list) draws nothing');
  assert.match(htmlString(svc.scheduleHtml({duties:[{words:'Odd clock',known:true,every:'Daily',state:'unknown',next:null}],handled:{day:0,forYou:0}})),/Its schedule couldn't be read/);
  assert.match(htmlString(svc.scheduleHtml({duties:[{words:'A',known:true,every:'Daily',state:'on-schedule',next:ahead(2)}],dutiesMore:3,handled:{day:0,forYou:0}})),/3 more duties aren't shown here/);
  assert.match(htmlString(svc.scheduleHtml({scheduleOn:'north-box',handled:{day:1,forYou:0}})),/This service's schedule shows in north-box's Studio/);
  // Duties none of which names a reminder are still drawn, with the setup note; the overflow shows on its own.
  const unnamed=htmlString(svc.scheduleHtml({duties:[{words:'Answer account requests within a day',known:true,state:'unnamed'}],dutiesMore:2,handled:{day:0,forYou:0}}));
  assert.match(unnamed,/Answer account requests within a day[\s\S]*No reminder named on its line/);assert.match(unnamed,/2 more duties aren't shown here/);
  assert.match(unnamed,/None of the duties shown here names its reminder yet/,'with more past the twelve shown, a later one may name one');
  assert.match(htmlString(svc.scheduleHtml({duties:[{words:'Only one',known:true,state:'unnamed'}],handled:{day:0,forYou:0}})),/No standing duty here names its reminder yet/);
  // An unread SPEC.md and an incomplete work read are said as unknown, never as no duties or 0 handled.
  const unread=htmlString(svc.scheduleHtml({scheduleUnread:true,handledUnknown:true}));
  assert.match(unread,/Studio couldn't read this service's SPEC\.md/);assert.match(unread,/couldn't be counted/);assert.doesNotMatch(unread,/0 handled|No standing duty/);
  const paced=htmlString(svc.scheduleHtml({duties:[{words:'Paced duty',known:true,every:'Daily',state:'paced',pacedBy:'every 6 hours',next:null}]}));
  assert.match(paced,/at most every 6 hours/);assert.match(paced,/Paced by its wake window/);assert.doesNotMatch(paced,/next /);
});
