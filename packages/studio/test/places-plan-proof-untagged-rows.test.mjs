// Invented records, GET-only Core.
// A row without a project tag makes doubtful ONLY the slices it's tagged with, plus the mission's own item list; it's marked 'No project
// label' in May be related, with one line asking the lead to add it. For a slice the row is
// tagged with, a known proof count is no longer blanked: the count shows, the gap is said, and the slice isn't marked Done (nor Not known).
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {handle} from '../server/places/work.mjs';import {_closeStores,_resetAgents} from '../server/places/lib/context.mjs';
const dirs=[];test.afterEach(()=>{_closeStores();_resetAgents();for(const d of dirs.splice(0))fs.rmSync(d,{recursive:true,force:true});});
const proven='## R1\nVerdict: Proven\nEvidence: proof.txt\nHow: observed in the invented fixture.\n';
const spec=(id)=>`---\nid: ${id}\n---\n# Slice ${id}\n## Requirements\n- R1 Keep the photo.\n`;
const manifest='schema: openrig.mission/v0alpha1\nmetadata:\n  id: M.1\ncomposition:\n  slices:\n    - ref: slices/a/slice.yaml\n    - ref: slices/b/slice.yaml\n';
function fixture(){const root=fs.mkdtempSync(path.join(os.tmpdir(),'reader-untagged-'));dirs.push(root);const files={'alpha/project.yaml':'schema: openrig.project/v0alpha1\nmetadata:\n  id: alpha\n','alpha/missions/photos/mission.yaml':manifest};
  for(const[k,id]of[['a','S.1'],['b','S.2']])Object.assign(files,{[`alpha/missions/photos/slices/${k}/SPEC.md`]:spec(id),[`alpha/missions/photos/slices/${k}/PROOF.md`]:proven,[`alpha/missions/photos/slices/${k}/proof.txt`]:'x',[`alpha/missions/photos/slices/${k}/slice.yaml`]:'execution:\n  depends_on: []\n'});
  for(const[p,s]of Object.entries(files)){fs.mkdirSync(path.dirname(path.join(root,p)),{recursive:true});fs.writeFileSync(path.join(root,p),s);}return{cfg:{daemon:'http://invented',dataDir:path.join(root,'.data'),daemonId:'invented-reader-untagged',roots:{work:root}}};}
const row=(id,state,tags)=>({qitemId:'qitem-untag-'+id,summary:'Invented work '+id,state,tags,destinationSession:'impl@invented',tsUpdated:'2026-11-16T00:00:00Z'});
async function get(cfg,rows,q){let body;await handle({method:'GET',url:'http://x/api/places/work/plan?'+q},{},{path:'/plan',viewer:{owner:true,entityId:'maya'},cfg,json:(_r,_s,b)=>{body=b;return true;},daemon:async p=>{const u=new URL(p,'http://fake');if(u.pathname==='/api/queue/list'){let r=rows;for(const t of u.searchParams.getAll('tag'))r=r.filter(x=>x.tags.includes(t));return{status:200,body:r};}return{status:200,body:[]};}});return body;}
// S.1's old work has no project tag; S.2's work is labelled.
const rows=[row('old','done',['mission:M.1','slice:S.1']),row('new','done',['project:alpha','mission:M.1','slice:S.2'])];

test('an untagged row is a stated gap on its own slice (count known, not Done); a labelled slice stays judgeable',async()=>{const{cfg}=fixture();const b=await get(cfg,rows,'mission=photos');
  const a=b.slices.find(s=>s.key==='a'),bb=b.slices.find(s=>s.key==='b');
  assert.equal(a.stage.key,'prove');assert.equal(a.stage.labelGap,1);assert.equal(a.unlabelled,1);assert.equal(a.counts.notKnown,false);assert.equal(a.possibleOnly,undefined);assert.equal(a.itemCount,0,'the untagged row never binds');
  assert.equal(bb.stage.key,'done');assert.equal(bb.itemsKnown,true);assert.equal(bb.itemCount,1);
  assert.deepEqual(b.items,[],"the mission's own item list stays possible");assert.equal(b.itemsKnown,false);
  assert.ok(b.mayBeRelated.find(x=>x.id==='qitem-untag-old').noProject);assert.ok(!b.mayBeRelated.find(x=>x.id==='qitem-untag-new')?.noProject);});
test('the labelled slice page assigns its work; the untagged one lists it as possible, marked',async()=>{const{cfg}=fixture();
  const good=await get(cfg,rows,'mission=photos&slice=b');assert.equal(good.slice.stage.key,'done');assert.deepEqual(good.slice.items.map(x=>x.id),['qitem-untag-new']);assert.deepEqual(good.mayBeRelated,[]);
  const bad=await get(cfg,rows,'mission=photos&slice=a');assert.equal(bad.slice.stage.key,'prove');assert.deepEqual(bad.slice.items,[]);assert.deepEqual(bad.mayBeRelated.map(x=>[x.id,x.noProject]),[['qitem-untag-old',true]]);});
test('hard edge: an untagged row tagged with the labelled slice keeps it from Done, its count still known',async()=>{const{cfg}=fixture();
  const b=await get(cfg,[...rows,row('stray','pending',['mission:M.1','slice:S.2'])],'mission=photos');const bb=b.slices.find(s=>s.key==='b');
  assert.equal(bb.stage.key,'prove');assert.equal(bb.unlabelled,1);assert.equal(bb.proven,1);assert.equal(bb.itemCount,1,'only the labelled row binds');});
test("the page marks projectless history with its optional labelling words",()=>{
  const src=fs.readFileSync(new URL('../web/places/work/index.mjs',import.meta.url),'utf8');
  assert.ok(src.includes('<span class="sub" style="display:inline">· no project label</span>'));assert.ok(src.includes('Adding a project label lets Studio count these; earlier work can stay as it is.'));});
