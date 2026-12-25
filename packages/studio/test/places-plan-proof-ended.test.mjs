// A mission whose OWN record says it ended
// reads as history: a neutral banner, a dimmed map whose boxes read 'Not continued', and a collapsed 'Closed (n)' group on the project
// page. Exact fields only. Invented records, GET-only Core.
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {handle} from '../server/places/work.mjs';import {missionEnded} from '../server/places/lib/planproof.mjs';import {missionMap,endedBanner} from './browser/work-plan-static.mjs';
import workPlace from '../web/places/work/index.mjs';import {_closeStores,_resetAgents} from '../server/places/lib/context.mjs';
const dirs=[];test.afterEach(()=>{_closeStores();_resetAgents();for(const d of dirs.splice(0))fs.rmSync(d,{recursive:true,force:true});});
const ACME_SPEC='---\nid: Acme.9\nmission: acme-admin-surface\nstage: rejected\nverified: 2026-08-31\ncreated: 2026-08-31\nupdated: 2026-09-01\nintent: x\n---\n# Admin surface\nRejected in prose too.\n';
const ACME_YAML='format: x\nstatus: rejected\ndo_not_execute: true\nrejected_on: 2026-08-31\nreplacement: other\n';

test('the ended table: each recorded word, its date only from <word>_on, nothing from prose or other dates',()=>{
  assert.deepEqual(missionEnded(ACME_SPEC,ACME_YAML),{word:'rejected',at:'2026-08-31'});
  assert.deepEqual(missionEnded('---\nstage: superseded\n---\n# M\n',''),{word:'superseded'});
  assert.deepEqual(missionEnded('---\nstage: retired\n---\n# M\n',''),{word:'retired'});
  for(const st of ['done','closed'])assert.deepEqual(missionEnded(`---\nstatus: ${st}\n---\n# M\n`,''),{word:'closed'});
  assert.deepEqual(missionEnded('# M\n','schema: openrig.mission/v0alpha1\nmetadata:\n  id: M.1\n  status: complete\n'),{word:'closed'});
  assert.deepEqual(missionEnded('# M\n','status: complete\n'),{word:'closed'});
  for(const [spec,yaml] of [['---\nstage: wip\n---\n# M\n',''],['# M\nThis mission was rejected.\n',''],['---\nstage: rejected\nstage: wip\n---\n# M\n',''],['# M\n','status: rejected\nstatus: active\n'],['# M\n','metadata:\n  nested:\n    status: complete\n']])
    assert.equal(missionEnded(spec,yaml),null,JSON.stringify([spec,yaml]));
  assert.deepEqual(missionEnded('---\nstage: rejected\nverified: 2026-08-31\n---\n# M\n',''),{word:'rejected'},'another event\'s date is never the record\'s');
  assert.equal(missionEnded('# M\n','schema: openrig.mission/v0alpha1\nstatus: rejected\n'),null,'a top-level status beside a schema line is not the older layout');
  assert.deepEqual(missionEnded('# M\n','status: complete\ncomplete_on: 2026-09-02\nclosed_on: 2026-01-01\n'),{word:'closed',at:'2026-09-02'},'the date key follows the recorded value');
});

function fixture(extra={}){const root=fs.mkdtempSync(path.join(os.tmpdir(),'reader-ended-'));dirs.push(root);const files={'acme/project.yaml':'schema: openrig.project/v0alpha1\nmetadata:\n  id: acme\n',
  'acme/missions/old/mission.yaml':'schema: openrig.mission/v0alpha1\nmetadata:\n  id: Acme.9\ncomposition:\n  slices:\n    - ./slices/01-a/slice.yaml\n','acme/missions/old/SPEC.md':ACME_SPEC.replace('status','x'),
  'acme/missions/old/slices/01-a/slice.yaml':'kind: slice\n','acme/missions/live/mission.yaml':'schema: openrig.mission/v0alpha1\nmetadata:\n  id: Acme.1\ncomposition:\n  slices: []\n',...extra};
  for(const[p,s]of Object.entries(files)){fs.mkdirSync(path.dirname(path.join(root,p)),{recursive:true});fs.writeFileSync(path.join(root,p),s);}
  return{cfg:{daemon:'http://invented',dataDir:path.join(root,'.data'),daemonId:'invented-reader-ended',roots:{work:root}}};}
async function get(cfg,q,rows=[]){let body;await handle({method:'GET',url:'http://x/api/places/work/plan?'+q},{},{path:'/plan',viewer:{owner:true,entityId:'maya'},cfg,json:(_r,_s,b)=>{body=b;return true;},
  daemon:async p=>{const u=new URL(p,'http://fake');if(u.pathname==='/api/queue/list'){let r=rows;for(const t of u.searchParams.getAll('tag'))r=r.filter(x=>x.tags.includes(t));return{status:200,body:r};}return{status:200,body:[]};}});return body;}
const ctx={href:(t)=>JSON.stringify(t)};

test('an ended mission page: the banner with its recorded date, a dimmed map, boxes "Not continued", no live-work lines',async()=>{
  const{cfg}=fixture();const b=await get(cfg,'project=acme&mission=old');
  assert.equal(b.ok,true,b.why);assert.deepEqual(b.mission.ended,{word:'rejected',open:0});
  const html=missionMap(b,ctx);assert.match(html,/This mission was rejected\./);assert.match(html,/opacity:\.6/);assert.match(html,/Not continued/);
  for(const w of ['No plan yet','Not known','Needs you'])assert.ok(!html.includes(w),w);
});
test('the banner: "Recorded <date>" only with a date; open work under it shows both facts',()=>{
  assert.match(endedBanner({word:'rejected',at:'2026-08-31',open:0}),/This mission was rejected\.<\/b> Recorded /);
  assert.doesNotMatch(endedBanner({word:'closed',open:0}),/Recorded/);
  assert.match(endedBanner({word:'rejected',open:2}),/This mission is recorded as rejected, but 2 items are still open\./);
  assert.match(endedBanner({word:'rejected',open:1}),/but 1 item is still open\./);
  assert.equal(endedBanner(null),'');
});
test("the project page: current missions first, ended ones in a collapsed 'Closed (n)' group with the record's word",async()=>{
  const{cfg}=fixture({'acme/missions/old/mission.yaml':'schema: openrig.mission/v0alpha1\nmetadata:\n  id: Acme.9\ncomposition:\n  slices: []\n'});
  const b=await get(cfg,'project=acme&missions=1');assert.equal(b.ok,true);
  const old=b.missions.find(m=>m.id==='old');assert.equal(old.ended.word,'rejected');assert.equal(b.missions.find(m=>m.id==='live').ended,undefined);
  const src=fs.readFileSync(new URL('../web/places/work/index.mjs',import.meta.url),'utf8');
  for(const w of ['Closed (${ended.length})','<details class="wk-more">','endedWord(m.ended.word)'])assert.ok(src.includes(w),w);
});
