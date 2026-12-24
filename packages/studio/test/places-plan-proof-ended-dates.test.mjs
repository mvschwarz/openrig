import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {missionEnded} from '../server/places/lib/planproof.mjs';
import {missionMap,endedBanner} from './browser/work-plan-static.mjs';
import {handle} from '../server/places/work.mjs';
import {_closeStores,_resetAgents} from '../server/places/lib/context.mjs';

test('ended dates are calendar dates belonging to their exact source record',()=>{
  for(const date of ['2026-02-29','2026-02-30','2026-13-01','2026-00-15'])
    assert.deepEqual(missionEnded('# M\n',`status: complete\ncomplete_on: ${date}\n`),{word:'closed'});
  assert.deepEqual(missionEnded('# M\n','schema: openrig.mission/v0alpha1\nmetadata:\n  status: complete\n  complete_on: 2024-02-29\n'),{word:'closed',at:'2024-02-29'});
  assert.deepEqual(missionEnded('---\nstage: rejected\n---\n# M\n','rejected_on: 2026-08-31\n'),{word:'rejected'},'a date without a matching disposition in that source is not borrowed');
});

test('different end dispositions preserve every source fact without selecting a word or date',()=>{
  const e=missionEnded('---\nstage: rejected\nrejected_on: 2026-08-31\n---\n# M\n','metadata:\n  status: complete\n  complete_on: 2026-09-01\n');
  assert.equal(e.word,'closed');assert.equal(e.at,undefined);
  assert.deepEqual(e.conflicts,[{source:'SPEC.md',field:'stage',value:'rejected'},{source:'mission.yaml',field:'metadata.status',value:'complete'}]);
  const html=endedBanner(e);assert.match(html,/This mission is recorded as ended, but its records disagree on how:/);
  assert.match(html,/SPEC.md stage: rejected/);assert.match(html,/mission.yaml metadata.status: complete/);
  assert.doesNotMatch(html,/This mission was rejected|Recorded /);
});

test('an empty ended map keeps its banner and never asks for new planning',()=>{
  const html=missionMap({mission:{id:'closed',ended:{word:'closed'},listed:true},slices:[]},{lead:'lead@invented'});
  assert.match(html,/This mission was closed/);assert.doesNotMatch(html,/Ask .* to plan|No slices.*yet/);
});

test('a present unlisted ended manifest stays history without falling back to folders',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ended-unlisted-'));
  try{
    const files={'alpha/project.yaml':'schema: openrig.project/v0alpha1\nmetadata:\n  id: alpha\n',
      'alpha/missions/old/mission.yaml':'status: rejected\nrejected_on: 2026-08-31\n',
      'alpha/missions/old/SPEC.md':'---\nstage: rejected\n---\n# Old mission\n',
      'alpha/missions/old/slices/ignored/SPEC.md':'# A folder that is not listed\n'};
    for(const[p,s]of Object.entries(files)){fs.mkdirSync(path.dirname(path.join(root,p)),{recursive:true});fs.writeFileSync(path.join(root,p),s);}
    let body;await handle({method:'GET',url:'http://x/api/places/work/plan?project=alpha&mission=old'},{},{path:'/plan',viewer:{owner:true,entityId:'maya'},cfg:{daemon:'http://invented',dataDir:path.join(root,'.data'),daemonId:'ended-unlisted',roots:{work:root}},json:(_r,_s,b)=>{body=b;return true;},daemon:async()=>({status:200,body:[]})});
    assert.equal(body.ok,true,body.why);assert.equal(body.mission.ended.word,'rejected');assert.equal(body.mission.listed,false);assert.equal(body.slices.length,0);
    const html=missionMap(body,{lead:'lead@invented'});assert.match(html,/This mission was rejected/);assert.doesNotMatch(html,/Ask .* to plan/);
  }finally{_closeStores();_resetAgents();fs.rmSync(root,{recursive:true,force:true});}
});
