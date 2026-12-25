// A mission.yaml may list a slice as a bare path,
// '- ./slices/01-x/slice.yaml', the same ref as a plain string. Invented records, GET-only Core.
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {handle} from '../server/places/work.mjs';import {readMissionYaml} from '../server/places/lib/planproof.mjs';import {_closeStores,_resetAgents} from '../server/places/lib/context.mjs';
const dirs=[];test.afterEach(()=>{_closeStores();_resetAgents();for(const d of dirs.splice(0))fs.rmSync(d,{recursive:true,force:true});});
const head='schema: openrig.mission/v0alpha1\nmetadata:\n  id: M.1\ncomposition:\n  slices:\n';

test('a bare path item is the same ref as "- ref:", with a leading ./ dropped, in listed order',()=>{
  assert.deepEqual(readMissionYaml(head+'    - ./slices/01-staff-access/slice.yaml\n    - slices/02-reports/slice.yaml\n    - "./slices/03-q/slice.yaml"  # quoted\n').slices,
    [{ref:'slices/01-staff-access/slice.yaml',order:null,active:true},{ref:'slices/02-reports/slice.yaml',order:null,active:true},{ref:'slices/03-q/slice.yaml',order:null,active:true}]);
  assert.deepEqual(readMissionYaml(head+'    - ref: ./slices/a/slice.yaml\n      order: 2\n    - ./slices/b/slice.yaml\n').slices,
    [{ref:'slices/a/slice.yaml',order:2,active:true},{ref:'slices/b/slice.yaml',order:null,active:true}],'the two forms mix; ordered ones first, as before');
});
test('a bare item stays strict: no fields under it, no key-like or odd text',()=>{
  for(const m of [head+'    - ./slices/a/slice.yaml\n      order: 1\n',head+'    - wrong: slices/b/slice.yaml\n',head+'    - slices/a b/slice.yaml\n',head+'    - [slices/a/slice.yaml]\n',head+'    - c:/x/slice.yaml\n']){
    const r=readMissionYaml(m);assert.equal(r.slices,null,m);assert.match(r.anomaly,/^line \d+: /,m);}
});
test("Acme's shape reads its map through the plan route",async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'reader-acme-'));dirs.push(root);
  const files={'acme/project.yaml':'schema: openrig.project/v0alpha1\nmetadata:\n  id: acme\n',
    'acme/missions/acme-admin-surface/mission.yaml':head.replace('M.1','Acme.1')+'    - ./slices/01-staff-access/slice.yaml\n',
    'acme/missions/acme-admin-surface/slices/01-staff-access/slice.yaml':'kind: slice\n',
    'acme/missions/acme-admin-surface/slices/01-staff-access/SPEC.md':'---\nid: Acme.1.1\n---\n# Staff access\n## Requirements\n- R1 Sign in.\n'};
  for(const[p,s]of Object.entries(files)){fs.mkdirSync(path.dirname(path.join(root,p)),{recursive:true});fs.writeFileSync(path.join(root,p),s);}
  const cfg={daemon:'http://invented',dataDir:path.join(root,'.data'),daemonId:'invented-reader-acme',roots:{work:root}};
  let body;await handle({method:'GET',url:'http://x/api/places/work/plan?project=acme&mission=acme-admin-surface'},{},{path:'/plan',viewer:{owner:true,entityId:'maya'},cfg,json:(_r,_s,b)=>{body=b;return true;},
    daemon:async(p)=>({status:200,body:[]})});
  assert.equal(body.ok,true,body.why);assert.deepEqual(body.slices.map(s=>s.key),['01-staff-access']);assert.equal(body.slices[0].title,'Staff access');
});

// The explicit OLDER manifest layout, read-only.
const Harbor = 'id: launch\nintent: SPEC.md\nactive_slice: checklist\nslices:\n  checklist: checklist/slice.yaml\n';
test("the older layout reads its name → path mapping and its top-level id; active_slice and intent carry no claim",()=>{
  assert.deepEqual(readMissionYaml(Harbor),{slices:[{ref:'checklist/slice.yaml',order:null,active:true}],anomaly:null,olderId:'launch'});
  assert.deepEqual(readMissionYaml('id: launch\nslices: {}\n'),{slices:[],anomaly:null,olderId:'launch'},'a known empty map');
  assert.deepEqual(readMissionYaml('id: "launch"\nslices:\n  b: ./b/slice.yaml  # second\n  a: a/slice.yaml\n').slices.map(s=>s.ref),['b/slice.yaml','a/slice.yaml'],'mapping order kept; it is not dependency order');
});
test('the older layout stays strict: anything else is unknown with its line; a versioned manifest keeps its own rules',()=>{
  for(const m of ['slices:\n  a: a/slice.yaml\n','id: x\nid: y\nslices:\n  a: a/slice.yaml\n','id: x\nslices:\n  a: a/slice.yaml\n  a: b/slice.yaml\n',
    'id: x\nslices:\n  a: /etc/slice.yaml\n','id: x\nslices:\n  a: ../other/slice.yaml\n','id: x\nslices:\n  a: a b/slice.yaml\n','id: x\nslices: [a]\n','id: x\nslices:\n  a:\n    - x\n']){
    const r=readMissionYaml(m);assert.equal(r.slices,null,m);assert.match(r.anomaly,/^line \d+: /,m);}
  const v=readMissionYaml('schema: openrig.mission/v0alpha1\nmetadata:\n  id: M.1\nslices:\n  a: a/slice.yaml\n');
  assert.equal(v.slices,null);assert.equal(v.anomaly,null);assert.equal(v.olderId,undefined,'never mixed with a versioned manifest');
});
test("The older shape reads its map through the plan route, with the older id as the mission's id",async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'reader-harbor-'));dirs.push(root);
  const files={'project/project.yaml':'schema: openrig.project/v0alpha1\nmetadata:\n  id: harbor\n','project/missions/launch/mission.yaml':Harbor,
    'project/missions/launch/checklist/slice.yaml':'kind: slice\n','project/missions/launch/checklist/SPEC.md':'---\nid: Harbor.1.1\n---\n# Launch checklist\n## Requirements\n- R1 Ship it.\n'};
  for(const[p,s]of Object.entries(files)){fs.mkdirSync(path.dirname(path.join(root,p)),{recursive:true});fs.writeFileSync(path.join(root,p),s);}
  const cfg={daemon:'http://invented',dataDir:path.join(root,'.data'),daemonId:'invented-reader-harbor',roots:{work:root}};
  let body;await handle({method:'GET',url:'http://x/api/places/work/plan?project=harbor&mission=launch'},{},{path:'/plan',viewer:{owner:true,entityId:'maya'},cfg,json:(_r,_s,b)=>{body=b;return true;},daemon:async()=>({status:200,body:[]})});
  assert.equal(body.ok,true,body.why);assert.deepEqual(body.slices.map(s=>s.key),['checklist']);assert.equal(body.mission.recordedId,'launch');
});
