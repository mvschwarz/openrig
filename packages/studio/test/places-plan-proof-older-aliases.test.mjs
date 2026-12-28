import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {handle} from '../server/places/work.mjs';import {_closeStores,_resetAgents} from '../server/places/lib/context.mjs';
import workPlace from '../web/places/work/index.mjs';
import { fakeEl, toHtml as htmlString } from './browser/tpl-string.mjs';   // Work draws with lit-html; this keeps its HTML as text
async function fixture(run,ambiguous=false){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'older-aliases-'));
 try{
  const files={'alpha/project.yaml':'schema: openrig.project/v0alpha1\nmetadata:\n  id: alpha\n',
   'alpha/missions/folder/mission.yaml':'id: REC.1\nslices:\n'+(ambiguous?'  second: first/slice.yaml\n  alias: second/slice.yaml\n':'  alias: first/slice.yaml\n')};
  for(const dir of ['first',...(ambiguous?['second']:[])]){files[`alpha/missions/folder/${dir}/SPEC.md`]=`---\nid: R.${dir}\n---\n# ${dir}\n## Requirements\n- R1 Open the result.\n`;files[`alpha/missions/folder/${dir}/slice.yaml`]='kind: slice\n';}
  for(const[p,s]of Object.entries(files)){fs.mkdirSync(path.dirname(path.join(root,p)),{recursive:true});fs.writeFileSync(path.join(root,p),s);}
  const row={qitemId:'qitem-invented-alias-task',summary:'Build the result',state:'in-progress',sourceSession:'lead@invented',destinationSession:'build@invented',tags:['project:alpha','mission:REC.1','slice:alias']};
  const get=async q=>{let body;await handle({method:'GET',url:'http://x/api/places/work/plan?'+q},{},{path:'/plan',viewer:{owner:true,entityId:'maya'},cfg:{daemon:'http://invented',dataDir:path.join(root,'.data'),daemonId:'older-aliases',roots:{work:root}},json:(_r,_s,b)=>{body=b;return true;},daemon:async p=>{const u=new URL(p,'http://x');return{status:200,body:u.pathname==='/api/queue/list'&&u.searchParams.getAll('tag').every(t=>row.tags.includes(t))?[row]:[]};}});return body;};
  await run(get);
 }finally{_closeStores();_resetAgents();fs.rmSync(root,{recursive:true,force:true});}
}
test('older recorded mission id and mapping key resolve exact scoped aliases and join work',()=>fixture(async get=>{
 const b=await get('project=alpha&mission=REC.1&slice=alias');assert.equal(b.ok,true,b.why);assert.equal(b.mission.recordedId,'REC.1');assert.equal(b.slice.key,'first');assert.equal(b.slice.itemCount,1);assert.equal(b.slice.stage.key,'build');
 const bare=await get('project=alpha&slice=alias');assert.equal(bare.ok,true,bare.why);assert.equal(bare.slice.key,'first');
 const foreign=await get('project=beta&mission=REC.1&slice=alias');assert.equal(foreign.ok,false);
}));
test('an address shared by an older mapping key and another folder lists both candidates; each choice opens its own folder',()=>fixture(async get=>{
 const b=await get('project=alpha&mission=REC.1&slice=second');assert.equal(b.ok,false);assert.match(b.why,/Two slices in this mission use the address second/);assert.deepEqual(b.candidates.map(c=>c.path),['first','second']);
 for(const c of b.candidates){const href=workPlace.href(c);assert.match(href,/folder=1/);const u=new URL(href,'http://x');const parsed=workPlace.parse(u.pathname.slice(1).split('/'),Object.fromEntries(u.searchParams));assert.equal(parsed.folder,true);const chosen=await get(new URLSearchParams({project:'alpha',mission:'REC.1',slice:c.slice,folder:'1'}));assert.equal(chosen.ok,true,chosen.why);assert.equal(chosen.slice.key,c.slice);assert.equal(chosen.slice.stage.key,'unknown');}
},true));

// The sidebar joins work by every recorded address of a slice (folder, SPEC id, the manifest's alias) into ONE
// canonical entry with the combined count; an address two slices share joins neither.
const sideWith=async(listed,slices)=>{globalThis.document={querySelector:()=>({}),createElement:()=>({}),head:{appendChild(){}}};
  const side=fakeEl({innerHTML:''});
  await workPlace.sidebar(side,{view:'in-flight'},{href:(t)=>JSON.stringify(t),api:async(p)=>p.endsWith('/tree')?{ok:true,tree:{views:{},workstreams:[],agents:[],projects:[{id:'alpha',count:slices.reduce((n,s)=>n+s.count,0),missions:[{id:'REC.1',count:slices.reduce((n,s)=>n+s.count,0),slices}]}]}}:p.includes('missions=1')?listed:{sent:[]}},new AbortController().signal);
  delete globalThis.document;return side.innerHTML;};
test('the project read carries recorded aliases; the sidebar joins alias, folder and id work into one slice',()=>fixture(async get=>{
 const listed=await get('project=alpha&missions=1');assert.equal(listed.ok,true,listed.why);
 const sl=listed.missions[0].slices.find((s)=>s.key==='first');assert.ok(sl.aliases.includes('alias'),'the manifest alias is carried');
 const alias=await sideWith(listed,[{id:'alias',count:1}]);
 assert.equal((alias.match(/<div class="or-tree-row" data-level="2">.*?<\/div>/g)||[]).length,1,'alias-tagged work shows its one slice');assert.ok(alias.includes('R.first'),'linked by its recorded id');
 const pair=await sideWith(listed,[{id:'first',count:1},{id:'R.first',count:1},{id:'alias',count:1}]);
 const links=(pair.match(/<div class="or-tree-row" data-level="2">.*?<\/div>/g)||[]);
 assert.equal(links.length,1,'one canonical entry, not one per address');assert.match(links[0],/<span class="or-tree-count">3<\/span>/,'the combined count');
}));
test('an address two slices share joins neither (existing ambiguity rule)',()=>fixture(async get=>{
 const listed=await get('project=alpha&missions=1');assert.equal(listed.ok,true,listed.why);
 const html=await sideWith(listed,[{id:'second',count:2}]);
 // Every recorded slice is listed, but work tagged with the shared address joins neither: no slice row carries its count.
 const rows=html.match(/<div class="or-tree-row" data-level="2">.*?<\/div>/g)||[];
 assert.ok(rows.length>=2,'the recorded slices are listed');
 assert.ok(rows.every((r)=>!/<span class="or-tree-count">2<\/span>/.test(r)),'no guessed slice for a shared address');
},true));
