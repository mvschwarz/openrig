// A project's missions from its own folder, so a
// planned mission with zero work items is reachable. Invented records, GET-only Core.
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {handle} from '../server/places/work.mjs';import {_closeStores,_resetAgents} from '../server/places/lib/context.mjs';
const dirs=[];test.afterEach(()=>{_closeStores();_resetAgents();for(const d of dirs.splice(0))fs.rmSync(d,{recursive:true,force:true});});
const spec=(id)=>`---\nid: ${id}\n---\n# Slice ${id}\n## Requirements\n- R1 Keep the photo.\n`;
const manifest=(id,refs)=>`schema: openrig.mission/v0alpha1\nmetadata:\n  id: ${id}\ncomposition:\n  slices:\n${refs.map(r=>`    - ref: slices/${r}/slice.yaml\n`).join('')}`;
function fixture(extra={}){const root=fs.mkdtempSync(path.join(os.tmpdir(),'reader-missions-'));dirs.push(root);const files={'alpha/project.yaml':'schema: openrig.project/v0alpha1\nmetadata:\n  id: alpha\n',
  'alpha/missions/photos/mission.yaml':manifest('M.1',['a']),'alpha/missions/photos/slices/a/SPEC.md':spec('S.1'),
  'alpha/missions/iphone/mission.yaml':manifest('M.2',['b']),'alpha/missions/iphone/slices/b/SPEC.md':spec('S.2'),
  'alpha/missions/notes.txt':'not a mission',...extra};
  for(const[p,s]of Object.entries(files)){fs.mkdirSync(path.dirname(path.join(root,p)),{recursive:true});fs.writeFileSync(path.join(root,p),s);}return{cfg:{daemon:'http://invented',dataDir:path.join(root,'.data'),daemonId:'invented-reader-missions',roots:{work:root}}};}
const row=(id,tags)=>({qitemId:'qitem-pm-'+id,summary:'Invented '+id,state:'pending',tags,destinationSession:'impl@invented',tsUpdated:'2026-11-16T00:00:00Z'});
async function get(cfg,rows,q){let body;await handle({method:'GET',url:'http://x/api/places/work/plan?'+q},{},{path:'/plan',viewer:{owner:true,entityId:'maya'},cfg,json:(_r,_s,b)=>{body=b;return true;},daemon:async p=>{const u=new URL(p,'http://fake');if(u.pathname==='/api/scopes/projects')return{status:200,body:{projects:[]}};if(u.pathname==='/api/queue/list'){let r=rows;for(const t of u.searchParams.getAll('tag'))r=r.filter(x=>x.tags.includes(t));return{status:200,body:r};}return{status:200,body:[]};}});return body;}

test('the project lists every mission in its folder, including one with no work yet',async()=>{const{cfg}=fixture();const b=await get(cfg,[row('w',['project:alpha','mission:M.1','slice:S.1'])],'project=alpha&missions=1');
  assert.equal(b.ok,true);assert.deepEqual(b.missions.map(m=>m.id),['iphone','photos']);
  const iphone=b.missions.find(m=>m.id==='iphone'),photos=b.missions.find(m=>m.id==='photos');
  assert.equal(iphone.noWork,true);assert.equal(iphone.slices.length,1);assert.equal(photos.noWork,false);});
test('a project is found only by its recorded id, never by a folder name',async()=>{const{cfg}=fixture();const b=await get(cfg,[],'project=other&missions=1');assert.equal(b.ok,false);assert.equal(b.notFound,true);});
test('a mission that cannot be read is listed with why, not dropped',async()=>{const{cfg}=fixture({'alpha/missions/broken/mission.yaml':manifest('M.3',['c'])+'    - wrong: x\n'});const b=await get(cfg,[],'project=alpha&missions=1');
  const m=b.missions.find(x=>x.id==='broken');assert.equal(m.ok,false);assert.match(m.why,/slice list can't be read/);});
test("the page shows the designed words",()=>{const src=fs.readFileSync(new URL('../web/places/work/index.mjs',import.meta.url),'utf8');
  for(const w of ['<h3 class="h3s">Missions</h3>','No work yet',"Can't be read (${m.why})",'slice${chosen.length === 1 ? "" : "s"}'])assert.ok(src.includes(w),w);});

// The sidebar's read (served=1) answers from its last good read without asking Core again; the project page's own read always reads.
test('served=1 answers the second sidebar read from its last good one; a page read (no served) always reads Core',async()=>{
  const{_forgetMissions}=await import('../server/places/work.mjs');_forgetMissions();const{cfg}=fixture();let reads=0;
  const ask=async(q)=>{let body;await handle({method:'GET',url:'http://x/api/places/work/plan?'+q},{},{path:'/plan',viewer:{owner:true,entityId:'maya'},cfg,json:(_r,_s,b)=>{body=b;return true;},
    daemon:async p=>{const u=new URL(p,'http://fake');if(u.pathname==='/api/queue/list'){reads++;return{status:200,body:[]};}return{status:200,body:[]};}});return body;};
  const a=await ask('project=alpha&missions=1&served=1');const afterFirst=reads;assert.equal(a.ok,true);assert.ok(afterFirst>0);
  const b=await ask('project=alpha&missions=1&served=1');assert.deepEqual(b.missions.map(m=>m.id),a.missions.map(m=>m.id));
  assert.equal(reads,afterFirst,'the second sidebar read asked Core nothing');
  await ask('project=alpha&missions=1');assert.ok(reads>afterFirst,'the page read asked Core again');
});

// A built slice whose work closed as done and whose proof isn't recorded read "Paused · No one on this". The overview
// carries it as awaiting its proof (the page then says "Awaiting proof"), never as the drift.
test('a slice whose work closed as done, nothing open and no proof recorded, is awaiting proof in the overview, not no one on it',async()=>{const{cfg}=fixture();
  const done={...row('d',['project:alpha','mission:M.1','slice:S.1']),state:'done',closureReason:'no-follow-on'};
  const b=await get(cfg,[done],'project=alpha&missions=1');
  assert.equal(b.ok,true,b.why);const a=b.missions.find(m=>m.id==='photos').slices.find(s=>s.key==='a');
  assert.equal(a.run?.awaitingProof,true,JSON.stringify(a.run));assert.equal(a.run?.noOne,false);
  const c=await get(cfg,[{...done,state:'canceled'}],'project=alpha&missions=1');
  const a2=c.missions.find(m=>m.id==='photos').slices.find(s=>s.key==='a');
  assert.equal(a2.run?.awaitingProof,undefined,'canceled work is not finished work');});
