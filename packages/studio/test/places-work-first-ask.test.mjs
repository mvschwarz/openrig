// Invented records, GET-only Core, shaped like a Hosted first run: the Advisor made a project, a mission and one slice, and the team
// built and reviewed v1 on rows naming the mission and slice but not the project. Work then said Planned, 0 of 1, with "May be
// related". With the project on the rows (Core now writes it from the mission), the same work shows the slice moving, then done.
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {handle} from '../server/places/work.mjs';import {_closeStores,_resetAgents} from '../server/places/lib/context.mjs';
const dirs=[];test.afterEach(()=>{_closeStores();_resetAgents();for(const d of dirs.splice(0))fs.rmSync(d,{recursive:true,force:true});});
const manifest='schema: openrig.mission/v0alpha1\nmetadata:\n  id: OPR.99.0.1\ncomposition:\n  slices:\n    - ref: slices/01-first-site/slice.yaml\n';
const spec='---\nid: OPR.99.0.1.1\n---\n# First Site\n## Requirements\n- R1. A home page for your pottery studio. Observable: it opens in a browser.\n';
function fixture(proof){const root=fs.mkdtempSync(path.join(os.tmpdir(),'work-first-ask-'));dirs.push(root);const s='work/missions/pottery-website/slices/01-first-site';
  const files={'work/project.yaml':'schema: openrig.project/v0alpha1\nmetadata:\n  id: my-work\n','work/missions/pottery-website/mission.yaml':manifest,
    [`${s}/SPEC.md`]:spec,[`${s}/slice.yaml`]:'execution:\n  depends_on: []\n',...(proof?{[`${s}/PROOF.md`]:proof,[`${s}/proof/home.png`]:'x'}:{})};
  for(const[p,t]of Object.entries(files)){fs.mkdirSync(path.dirname(path.join(root,p)),{recursive:true});fs.writeFileSync(path.join(root,p),t);}
  return{cfg:{daemon:'http://invented',dataDir:path.join(root,'.data'),daemonId:'invented-first-ask',roots:{work:root}}};}
const row=(id,state,tags)=>({qitemId:'qitem-first-'+id,summary:'Pottery site '+id,state,tags,destinationSession:'dev-build@starter',tsUpdated:'2026-11-16T00:00:00Z'});
async function get(cfg,rows,q){let body;await handle({method:'GET',url:'http://x/api/places/work/plan?'+q},{},{path:'/plan',viewer:{owner:true,entityId:'maya'},cfg,json:(_r,_s,b)=>{body=b;return true;},daemon:async p=>{const u=new URL(p,'http://fake');if(u.pathname==='/api/queue/list'){let r=rows;for(const t of u.searchParams.getAll('tag'))r=r.filter(x=>x.tags.includes(t));return{status:200,body:r};}return{status:200,body:[]};}});return body;}
// The team's six rows: the lead's goal, the build, its review, the fixes, their re-review, and the report back.
const asWalked=(state)=>['goal','build','review','fix','rereview','report'].map((k,i)=>row(k,i===5?state:'done',['mission:pottery-website','slice:01-first-site']));
const filed=(rows)=>rows.map((r)=>({...r,tags:[...r.tags,'project:my-work']}));

test("as walked: rows without the project leave the slice planned, and the line says what to do in the person's words",async()=>{
  const{cfg}=fixture(null);const b=await get(cfg,asWalked('in-progress'),'mission=pottery-website');
  assert.equal(b.unfiled,6);assert.equal(b.itemsWhy,'6 recent pieces of work may belong to this mission. Ask your Advisor to file them.');
  assert.equal(b.mayBeRelated.length,6);assert.equal(b.slices[0].itemCount,0,"none of them counts toward the slice");});

test("partly filed: the Ask counts only the rows still to file, never ones that already carry the project",async()=>{
  const all=asWalked('in-progress');const rows=[...filed(all.slice(0,4)),...all.slice(4)];
  const{cfg}=fixture(null);const b=await get(cfg,rows,'mission=pottery-website');
  assert.equal(b.unfiled,2);assert.equal(b.itemsWhy,'2 recent pieces of work may belong to this mission. Ask your Advisor to file them.');});

test("OpenRig's own check rows aren't counted in the filing line: the line and the Ask name only work there is to file",async()=>{
  const all=asWalked('in-progress');const check={qitemId:'qitem-first-sweep',summary:'Checked on qitem-first-build: claimed but not moving (40 minutes)',state:'pending',
    tags:['stuck-sweep-finding','stuck-sweep:stalled-after-claim:qitem-first-build','mission:pottery-website','slice:01-first-site'],destinationSession:'dev-build@starter',tsUpdated:'2026-11-16T00:00:00Z'};
  const rows=[...filed(all.slice(0,4)),...all.slice(4),check];
  const{cfg}=fixture(null);const b=await get(cfg,rows,'mission=pottery-website');
  assert.equal(b.unfiled,2);assert.equal(b.itemsWhy,'2 recent pieces of work may belong to this mission. Ask your Advisor to file them.');});

test('filed: the same work shows the slice in progress while the team works, and no "may belong" line',async()=>{
  const{cfg}=fixture(null);const b=await get(cfg,filed(asWalked('in-progress')),'mission=pottery-website');
  assert.equal(b.unfiled,undefined);assert.equal(b.itemsKnown,true);assert.deepEqual(b.mayBeRelated,[]);
  const s=b.slices[0];assert.equal(s.itemCount,6);assert.notEqual(s.stage.key,'plan',`the slice moved on from planned (${s.stage.key})`);assert.notEqual(s.stage.key,'done');});

test("filed and proven: when v1's R is proven and the work is done, the slice is done",async()=>{
  const{cfg}=fixture('## R1\nVerdict: Proven\nEvidence:\n- proof/home.png\nHow: the home page opened in a browser.\n');
  const b=await get(cfg,filed(asWalked('done')),'mission=pottery-website');
  assert.equal(b.slices[0].stage.key,'done');assert.equal(b.slices[0].proven,1);});

// In a walk, the Advisor named the project "Pottery site" (project.yaml metadata.name) and the sidebar said so, but the mission page's
// level line still read the id. The plan answer carries the name for it; with no name, nothing, and the page keeps the id.
test("the plan names the mission's project by its metadata.name, for the mission page's level line; no name, none",async()=>{
  const{cfg}=fixture(null);
  assert.equal((await get(cfg,filed(asWalked('in-progress')),'mission=pottery-website')).mission.projectTitle,undefined);
  fs.writeFileSync(path.join(cfg.roots.work,'work/project.yaml'),'schema: openrig.project/v0alpha1\nmetadata:\n  id: my-work\n  name: Pottery site\n');
  const b=await get(cfg,filed(asWalked('in-progress')),'mission=pottery-website');
  assert.equal(b.mission.projectTitle,'Pottery site');assert.equal(b.mission.project,'my-work');});
